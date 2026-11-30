import type { PrismaClient } from '@prisma/client';
import type { SecretsService } from '../../src/common/secrets/secrets.service';
import {
  loadGithubOrgs,
  orgOfRepo,
} from '../../src/collectors/sources/github/github-orgs';
import {
  RepoLifecycleEvent,
  RepoTimeline,
  buildTimeline,
} from '../../src/collectors/sources/github/repo-timeline';
import {
  RepoPath,
  decideRepoPath,
} from '../../src/collectors/sources/github/repo-identity-decision';
import { API, CurrentLookup, githubGet, lookupCurrent } from './github-api';

/**
 * The GitHub evidence the github-repo-identity script's modes share: each
 * org's audit-log lifecycle (`repo.create` / `repo.destroy`) plus a live
 * `GET /repos/{name}` per name, folded into one timeline per repo NAME
 * (ADR-0015). The backfill and `--rekey` both decide from this, with the same
 * refusal rules (an unreadable audit log or a failed lookup blocks the name).
 */

interface AuditEntry {
  action: 'repo.create' | 'repo.destroy';
  repo: string;
  repoId: string;
  at: Date;
}

export async function readOrgLifecycle(
  org: string,
  token: string,
): Promise<AuditEntry[]> {
  const phrase = encodeURIComponent('action:repo.create action:repo.destroy');
  let url: string | null =
    `${API}/orgs/${encodeURIComponent(org)}/audit-log?phrase=${phrase}&per_page=100`;
  const out: AuditEntry[] = [];
  while (url) {
    const res: Awaited<ReturnType<typeof githubGet>> = await githubGet(
      url,
      token,
    );
    if (res.rateLimited) throw new Error('audit log rate limited');
    if (res.status !== 200) {
      throw new Error(`audit log HTTP ${res.status}`);
    }
    for (const e of (res.body as Array<Record<string, unknown>>) ?? []) {
      const action = e.action;
      if (action !== 'repo.create' && action !== 'repo.destroy') continue;
      if (typeof e.repo !== 'string' || e.repo_id === undefined) continue;
      const ts = Number(e['@timestamp']);
      if (!Number.isFinite(ts)) continue;
      out.push({
        action,
        repo: e.repo,
        repoId: String(e.repo_id),
        at: new Date(ts),
      });
    }
    url = res.next; // followed verbatim
  }
  return out;
}

export interface OrgReportEntry {
  org: string;
  auditRead: boolean;
  lifecycleEntries?: number;
  reason?: string;
}

export interface NameEvidence {
  repoFullName: string;
  current: CurrentLookup;
  timeline: RepoTimeline;
  /** single | multi | legacy | blocked (incomplete evidence: never written). */
  decision: RepoPath;
}

export interface TenantConnection {
  id: string;
  repoFullName: string;
  secretRef: string | null;
}

export async function loadConnections(
  prisma: PrismaClient,
  tenantId: string,
): Promise<TenantConnection[]> {
  return prisma.$queryRawUnsafe<TenantConnection[]>(
    `SELECT id, COALESCE(config->>'repoFullName', name) AS "repoFullName", "secretRef"
       FROM connections_connection
      WHERE "tenantId" = $1 AND "sourceSystem" = 'github'`,
    tenantId,
  );
}

/** Audit logs once per org, then a live lookup + timeline per name. */
export async function loadNameEvidence(args: {
  prisma: PrismaClient;
  secrets: SecretsService;
  tenantId: string;
  sortedNames: string[];
  connections: TenantConnection[];
}): Promise<{
  orgReport: OrgReportEntry[];
  unreachableOrgs: OrgReportEntry[];
  names: NameEvidence[];
}> {
  const { prisma, secrets, tenantId, sortedNames, connections } = args;

  // Tokens per org: the org configuration's refs (ADR-0013), else a
  // connection's own ref for an org with no configuration row.
  const orgs = await loadGithubOrgs(prisma as never, { tenantId });
  const orgKeys = [...new Set(sortedNames.map(orgOfRepo))].sort();
  const collectorRef = new Map<string, string>();
  const auditRef = new Map<string, string>();
  for (const o of orgs) {
    const k = o.organization.toLowerCase();
    if (o.secretRefs.tokenRef) collectorRef.set(k, o.secretRefs.tokenRef);
    if (o.secretRefs.auditLogTokenRef)
      auditRef.set(k, o.secretRefs.auditLogTokenRef);
  }
  for (const c of connections) {
    const k = orgOfRepo(c.repoFullName);
    if (!collectorRef.has(k) && c.secretRef) collectorRef.set(k, c.secretRef);
  }

  // Audit log, once per org.
  const lifecycle = new Map<string, RepoLifecycleEvent[]>(); // lowercased name
  const orgReport: OrgReportEntry[] = [];
  for (const org of orgKeys) {
    const ref = auditRef.get(org);
    const token = ref ? await secrets.resolve(tenantId, ref) : '';
    if (!token) {
      orgReport.push({
        org,
        auditRead: false,
        reason: ref
          ? `audit token ref "${ref}" has no value`
          : 'no auditLogTokenRef configured',
      });
      continue;
    }
    const display =
      orgs.find((o) => o.organization.toLowerCase() === org)?.organization ??
      org;
    try {
      const entries = await readOrgLifecycle(display, token);
      for (const e of entries) {
        const k = e.repo.toLowerCase();
        lifecycle.set(k, [
          ...(lifecycle.get(k) ?? []),
          { action: e.action, repoId: e.repoId, at: e.at },
        ]);
      }
      orgReport.push({
        org: display,
        auditRead: true,
        lifecycleEntries: entries.length,
      });
    } catch (err) {
      orgReport.push({
        org: display,
        auditRead: false,
        reason: (err as Error).message,
      });
    }
  }
  const unreachableOrgs = orgReport.filter((o) => !o.auditRead);
  const auditReadOrgs = new Set(
    orgReport.filter((o) => o.auditRead).map((o) => o.org.toLowerCase()),
  );

  // Current id per name, and the timeline.
  const tokenCache = new Map<string, string>();
  const lookupCache = new Map<string, CurrentLookup>();
  const names: NameEvidence[] = [];
  for (const name of sortedNames) {
    const org = orgOfRepo(name);
    if (!tokenCache.has(org)) {
      const ref = collectorRef.get(org);
      tokenCache.set(org, ref ? await secrets.resolve(tenantId, ref) : '');
    }
    const lk = name.toLowerCase();
    const current =
      lookupCache.get(lk) ?? (await lookupCurrent(name, tokenCache.get(org)!));
    lookupCache.set(lk, current);
    const timeline = buildTimeline(
      name,
      current.currentId,
      lifecycle.get(lk) ?? [],
    );
    const decision = decideRepoPath({
      timeline,
      lookup: current.lookup,
      auditRead: auditReadOrgs.has(org),
    });
    names.push({ repoFullName: name, current, timeline, decision });
  }
  return { orgReport, unreachableOrgs, names };
}
