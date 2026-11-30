import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Connection } from '@prisma/client';
import { ConnectionsService } from '../../../modules/connections/connections.service';
import {
  GITHUB_SOURCE_CLIENT,
  GithubSourceClient,
} from './github-source-client';
import { repoInOrg } from './github-orgs';
import { GithubRepoLifecycleService } from './github-repo-lifecycle.service';

export interface OrgSyncResult {
  reposFound: number;
  created: number;
  updated: number;
  skipped: number;
  rateLimited: boolean;
  /**
   * Daily reconciliation (ADR-0016) of the organisation's active connections
   * against the listing. Absent when the listing was incomplete (rate limit or
   * page budget), since a missing repo then proves nothing.
   */
  reconciled?: RepoReconcileResult;
}

export interface RepoReconcileResult {
  /** Active connections whose repo was in the listing. */
  present: number;
  /** Missing from the listing and 404 on lookup: confirmed destroyed. */
  deleted: number;
  /** Renamed or transferred: moved to the new name, or retired as an alias. */
  moved: number;
  /** Missing and unexplained: left failing (still blocks the digest). */
  unexplained: number;
  /** Missing from the listing but the lookup found it (no access to list it, or archived). */
  stillReachable: number;
  /** Deleted connections whose name is listed again: reactivated. */
  reactivated: number;
}

/** Safety cap — up to 2000 repos per invocation; a bigger org needs a re-run. */
const PAGE_BUDGET = 20;

/**
 * One-time (admin-triggered) discovery: lists every repo in a GitHub org the
 * configured token can see, and registers a Connection per repo so the
 * regular scheduled sync (GithubCollector.poll) picks each one up from then
 * on. Complements the single-default-repo admin/configuration bridge, which
 * only ever manages one repo — this is for "sync the whole org."
 *
 * The token never leaves the backend: the caller resolves it via
 * SecretsService and passes the value in-process; this service never returns
 * it or logs it.
 */
@Injectable()
export class GithubOrgSyncService {
  private readonly logger = new Logger(GithubOrgSyncService.name);

  constructor(
    @Inject(GITHUB_SOURCE_CLIENT)
    private readonly client: GithubSourceClient,
    private readonly connections: ConnectionsService,
    @Optional() private readonly lifecycle?: GithubRepoLifecycleService,
  ) {}

  async syncOrgRepos(
    tenantId: string,
    organization: string,
    secretRef: string,
    token: string,
    backfillDays: number,
  ): Promise<OrgSyncResult> {
    const result: OrgSyncResult = {
      reposFound: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      rateLimited: false,
    };
    const backfillSince = new Date(
      Date.now() - backfillDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    // Everything the listing showed, archived included: a listed repo exists.
    const listedNames = new Set<string>();
    const listedIds = new Map<string, string>(); // repo id → current full name
    let listingComplete = false;
    const deletedBack = new Set<string>();
    let page = 1;
    let cursor: string | undefined;
    for (let fetched = 0; fetched < PAGE_BUDGET; fetched++) {
      const pageResult = await this.client.listOrgReposPage(
        organization,
        token,
        {
          page,
          cursor,
        },
      );
      if (pageResult.rateLimitedUntil) {
        result.rateLimited = true;
        this.logger.warn(
          `Org sync for "${organization}" stopped early — rate-limited until ${pageResult.rateLimitedUntil.toISOString()}`,
        );
        break;
      }

      for (const repo of pageResult.items) {
        result.reposFound++;
        listedNames.add(repo.full_name.toLowerCase());
        if (repo.id) listedIds.set(String(repo.id), repo.full_name);
        if (repo.archived || repo.disabled) {
          result.skipped++;
          continue;
        }

        const repoId = repo.id ? String(repo.id) : undefined;
        const existing = await this.connections.findByTenantSourceAndName(
          tenantId,
          'github',
          repo.full_name,
        );
        if (existing) {
          if (existing.status === 'deleted' && this.lifecycle) {
            // The name exists on GitHub again: a recreation or a restore.
            await this.lifecycle.reactivate(existing, {
              source: 'org_sync',
              repoId: repoId ?? null,
            });
            deletedBack.add(existing.id);
          }
          // Already registered (e.g. a previous sync-org run) — never reset
          // its progress; just keep the secret ref/status current.
          await this.connections.updateConfig(existing.id, {
            config: (existing.config ?? {}) as Record<string, unknown>,
            secretRef,
            webhookSecretRef: existing.webhookSecretRef ?? undefined,
            status: 'active',
            ...(repoId ? { repoId } : {}),
          });
          result.updated++;
        } else {
          await this.connections.create(tenantId, {
            sourceSystem: 'github',
            name: repo.full_name,
            config: { repoFullName: repo.full_name, backfillSince },
            secretRef,
            ...(repoId ? { repoId } : {}),
          });
          result.created++;
        }
      }

      if (!pageResult.hasNextPage) {
        listingComplete = true;
        break;
      }
      page++;
      cursor = pageResult.endCursor; // undefined under REST, which pages by number
    }

    if (listingComplete && this.lifecycle) {
      result.reconciled = await this.reconcile(
        tenantId,
        organization,
        token,
        listedNames,
        listedIds,
        deletedBack.size,
      );
    }
    return result;
  }

  /**
   * Daily reconciliation (ADR-0016), the backstop for the poller's 404
   * handling: every active connection of the organisation is checked against
   * a COMPLETE listing.
   *
   *  - Its repo id is listed under another name: it is an alias of a renamed
   *    repository (`prr` → `pas`; GitHub redirects the old name, so it never
   *    404s). It is moved to the current name, or retired if another
   *    connection already collects it.
   *  - Neither its name nor its id is listed: one lookup confirms the 404,
   *    and the lifecycle decides (deleted / moved / unexplained), exactly as
   *    a poll would.
   */
  private async reconcile(
    tenantId: string,
    organization: string,
    token: string,
    listedNames: Set<string>,
    listedIds: Map<string, string>,
    reactivated: number,
  ): Promise<RepoReconcileResult> {
    const out: RepoReconcileResult = {
      present: 0,
      deleted: 0,
      moved: 0,
      unexplained: 0,
      stillReachable: 0,
      reactivated,
    };
    const repoOf = (c: Connection) =>
      (c.config as { repoFullName?: string } | null)?.repoFullName ?? c.name;
    const active = (
      await this.connections.listForTenant(tenantId, 'github')
    ).filter(
      (c) => c.status === 'active' && repoInOrg(repoOf(c), organization),
    );
    for (const c of active) {
      const name = repoOf(c);
      const current = c.repoId ? listedIds.get(c.repoId) : undefined;
      if (current && current.toLowerCase() !== name.toLowerCase()) {
        await this.lifecycle!.moveConnection(c, name, current, {
          repoId: c.repoId,
          reason: 'alias',
        });
        out.moved++;
        continue;
      }
      if (current || listedNames.has(name.toLowerCase())) {
        out.present++;
        continue;
      }
      const identity = await this.client.getRepoIdentity(name, token);
      if (identity.failure !== 'not_found') {
        // Found (not listable by this token, or a redirect), or the lookup
        // itself failed: nothing is proven, so nothing changes.
        out.stillReachable++;
        continue;
      }
      const verdict = await this.lifecycle!.resolveMissing(c, name);
      out[
        verdict.kind === 'deleted'
          ? 'deleted'
          : verdict.kind === 'moved'
            ? 'moved'
            : 'unexplained'
      ]++;
    }
    if (out.deleted || out.moved || out.unexplained || out.reactivated) {
      this.logger.log(
        `[tenant ${tenantId}] [org ${organization}] repo reconciliation: ${out.present} present, ${out.deleted} deleted, ${out.moved} moved, ${out.unexplained} unexplained, ${out.reactivated} reactivated, ${out.stillReachable} reachable but unlisted`,
      );
    }
    return out;
  }
}
