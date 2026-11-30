import { writeFileSync } from 'fs';
import { resolve as resolvePath } from 'path';
import type { PrismaClient } from '@prisma/client';
import { parsePrRef } from '../../src/common/github-repo-ref';
import { newId } from '../../src/common/id';
import type { SecretsService } from '../../src/common/secrets/secrets.service';
import {
  RepoTimeline,
  rerefFor,
} from '../../src/collectors/sources/github/repo-timeline';
import { loadConnections, loadNameEvidence } from './timelines';

/**
 * `github-repo-identity.ts --rekey-refs` (ADR-0015): rewrites the stored
 * correlation refs that still name a repo — `correlation_link."fromId"` where
 * `"fromType" = 'pull_request'` and `correlation_orphan."nodeRef"` where
 * `"nodeType" = 'pull_request'` — from `{owner/repo}#{n}` to `{repoId}#{n}`,
 * using the generation the name pointed at:
 *  - a link: when its source raw event (`"sourceEventId"`) was collected; a
 *    link with no (or no longer stored) source event: its own `createdAt`;
 *  - an orphan: its own `detectedAt`.
 * Both names of a renamed repo resolve to its one id (prr#5 and pas#5 both
 * become 1271020243#5). A name neither GitHub nor the audit log knows becomes
 * `legacy:{name}#{n}` — reported, never guessed.
 *
 * Rewriting can make two rows identical. Those are COLLAPSED (the only
 * deletion this mode makes, and only of derived graph rows that correlation
 * rebuilds anyway; raw events are never touched):
 *  - links identical in (tenantId, edgeType, fromId, toId): the oldest
 *    (createdAt, then id) is kept;
 *  - orphans identical in (tenantId, nodeType, nodeRef): the oldest
 *    unresolved is kept, or the oldest when all are resolved.
 *
 * Same contract as the other modes: report-first (the default run writes
 * nothing), `--apply` writes in ONE transaction (compare-and-set per row) and
 * records one `audit_log` row whatever the outcome, an unread audit log or a
 * failed lookup blocks a name, `--apply` refuses while any name is blocked,
 * and `--allow-partial` skips those names (their refs stay name-based and are
 * listed).
 */

const AUDIT_ACTION = 'collectors.github_repo_identity.rekey_refs';
const ACTOR_ID = 'script:github-repo-identity';

export interface RekeyRefsOptions {
  prisma: PrismaClient;
  secrets: SecretsService;
  tenantId: string;
  apply: boolean;
  allowPartial: boolean;
  out: string;
}

interface LinkRow {
  id: string;
  edgeType: string;
  fromId: string;
  toId: string;
  createdAt: Date;
  /** The source raw event's collectedAt; null = no source event stored. */
  collectedAt: Date | null;
}

interface OrphanRow {
  id: string;
  nodeRef: string;
  detectedAt: Date;
  resolvedAt: Date | null;
}

interface Move {
  table: 'correlation_link' | 'correlation_orphan';
  id: string;
  oldRef: string;
  newRef: string;
  name: string;
  basis: 'source_event' | 'own_timestamp';
}

const nameOf = (ref: string): string => parsePrRef(ref)!.repoId;

/** Ids of the rows a collapse would delete: all but the first of each group. */
function collapse<T extends { id: string }>(
  rows: T[],
  groupKey: (r: T) => string,
  order: (a: T, b: T) => number,
): string[] {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const k = groupKey(r);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const doomed: string[] = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    doomed.push(
      ...[...g]
        .sort(order)
        .slice(1)
        .map((r) => r.id),
    );
  }
  return doomed;
}

const byTimeThenId =
  <T extends { id: string }>(at: (r: T) => Date) =>
  (a: T, b: T): number =>
    at(a).getTime() - at(b).getTime() || a.id.localeCompare(b.id);

const orphanOrder = (a: OrphanRow, b: OrphanRow): number =>
  Number(a.resolvedAt !== null) - Number(b.resolvedAt !== null) ||
  byTimeThenId<OrphanRow>((r) => r.detectedAt)(a, b);

export async function runRekeyRefs(opts: RekeyRefsOptions): Promise<void> {
  const { prisma, secrets, tenantId, apply, allowPartial } = opts;
  /* eslint-disable no-console */

  // 1. Every pull_request edge and orphan of this tenant (the collapse needs
  //    the id-ref rows too); the name refs among them are the ones to rewrite.
  const links = await prisma.$queryRawUnsafe<LinkRow[]>(
    `SELECT l.id, l."edgeType", l."fromId", l."toId", l."createdAt", r."collectedAt"
       FROM correlation_link l
       LEFT JOIN collectors_raw_event r
         ON r.id = l."sourceEventId" AND r."tenantId" = l."tenantId"
      WHERE l."tenantId" = $1 AND l."fromType" = 'pull_request'`,
    tenantId,
  );
  const orphans = await prisma.$queryRawUnsafe<OrphanRow[]>(
    `SELECT id, "nodeRef", "detectedAt", "resolvedAt" FROM correlation_orphan
      WHERE "tenantId" = $1 AND "nodeType" = 'pull_request'`,
    tenantId,
  );
  const isNameRef = (ref: string): boolean => {
    const p = parsePrRef(ref);
    return !!p && p.repoId.includes('/') && !p.repoId.startsWith('legacy:');
  };
  const nameLinks = links.filter((l) => isNameRef(l.fromId));
  const nameOrphans = orphans.filter((o) => isNameRef(o.nodeRef));
  const sortedNames = [
    ...new Set([
      ...nameLinks.map((l) => nameOf(l.fromId)),
      ...nameOrphans.map((o) => nameOf(o.nodeRef)),
    ]),
  ].sort((a, b) => a.localeCompare(b));
  console.log(
    `  ${nameLinks.length} of ${links.length} pull_request links and ${nameOrphans.length} of ${orphans.length} pull_request orphans carry a name ref, across ${sortedNames.length} repo names`,
  );

  // 2. Timelines (shared with the backfill and --rekey).
  const connections = await loadConnections(prisma, tenantId);
  const { orgReport, unreachableOrgs, names } =
    sortedNames.length > 0
      ? await loadNameEvidence({
          prisma,
          secrets,
          tenantId,
          sortedNames,
          connections,
        })
      : { orgReport: [], unreachableOrgs: [], names: [] };
  const timelines = new Map<string, RepoTimeline>();
  const blockedNames = new Map<string, string>();
  for (const n of names) {
    if (n.decision.path === 'blocked')
      blockedNames.set(n.repoFullName, n.decision.reason);
    else timelines.set(n.repoFullName, n.timeline);
  }

  // 3. Plan the rewrites.
  const moves: Move[] = [];
  let skippedBlocked = 0;
  for (const l of nameLinks) {
    const name = nameOf(l.fromId);
    if (blockedNames.has(name)) {
      skippedBlocked++;
      continue;
    }
    const at = l.collectedAt ?? l.createdAt;
    const newRef = rerefFor(l.fromId, at, timelines);
    if (!newRef) continue;
    moves.push({
      table: 'correlation_link',
      id: l.id,
      oldRef: l.fromId,
      newRef,
      name,
      basis: l.collectedAt ? 'source_event' : 'own_timestamp',
    });
  }
  for (const o of nameOrphans) {
    const name = nameOf(o.nodeRef);
    if (blockedNames.has(name)) {
      skippedBlocked++;
      continue;
    }
    const newRef = rerefFor(o.nodeRef, o.detectedAt, timelines);
    if (!newRef) continue;
    moves.push({
      table: 'correlation_orphan',
      id: o.id,
      oldRef: o.nodeRef,
      newRef,
      name,
      basis: 'own_timestamp',
    });
  }
  const linkMoves = moves.filter((m) => m.table === 'correlation_link');
  const orphanMoves = moves.filter((m) => m.table === 'correlation_orphan');

  // 4. The collapse the rewrite leads to (same rule the apply runs in SQL).
  const newRef = new Map(moves.map((m) => [`${m.table}:${m.id}`, m.newRef]));
  const linkRef = (l: LinkRow) =>
    newRef.get(`correlation_link:${l.id}`) ?? l.fromId;
  const orphanRef = (o: OrphanRow) =>
    newRef.get(`correlation_orphan:${o.id}`) ?? o.nodeRef;
  const linksToDelete = collapse(
    links,
    (l) => `${l.edgeType}\u0000${linkRef(l)}\u0000${l.toId}`,
    byTimeThenId<LinkRow>((l) => l.createdAt),
  );
  const orphansToDelete = collapse(orphans, orphanRef, orphanOrder);

  // 5. Report.
  const perRepo = new Map<
    string,
    { links: number; orphans: number; byRepoId: Record<string, number> }
  >();
  for (const m of moves) {
    const b = perRepo.get(m.name) ?? { links: 0, orphans: 0, byRepoId: {} };
    if (m.table === 'correlation_link') b.links++;
    else b.orphans++;
    const id = parsePrRef(m.newRef)!.repoId;
    b.byRepoId[id] = (b.byRepoId[id] ?? 0) + 1;
    perRepo.set(m.name, b);
  }
  const totals = {
    linksNameRefs: nameLinks.length,
    linksToRewrite: linkMoves.length,
    linksBySourceEvent: linkMoves.filter((m) => m.basis === 'source_event')
      .length,
    linksByOwnTimestamp: linkMoves.filter((m) => m.basis === 'own_timestamp')
      .length,
    orphansNameRefs: nameOrphans.length,
    orphansToRewrite: orphanMoves.length,
    legacyRefs: moves.filter((m) => m.newRef.startsWith('legacy:')).length,
    linksToCollapse: linksToDelete.length,
    orphansToCollapse: orphansToDelete.length,
    skippedBlockedRows: skippedBlocked,
  };
  const blocked = [...blockedNames].map(([repoFullName, reason]) => ({
    repoFullName,
    reason,
  }));
  const outPath = resolvePath(process.cwd(), opts.out);
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        tenantId,
        generatedAt: new Date().toISOString(),
        mode: apply ? 'apply' : 'dry-run',
        allowPartial,
        orgs: orgReport,
        unreachableOrgs,
        blocked,
        totals,
        repos: [...perRepo].map(([repoFullName, b]) => ({
          repoFullName,
          ...b,
        })),
        legacyRefs: moves
          .filter((m) => m.newRef.startsWith('legacy:'))
          .map((m) => ({ table: m.table, id: m.id, oldRef: m.oldRef })),
        collapse: { links: linksToDelete, orphans: orphansToDelete },
      },
      null,
      2,
    ),
  );
  console.log('\n  Orgs:');
  for (const o of orgReport)
    console.log(
      `    ${o.org}: ${o.auditRead ? `audit log read, ${o.lifecycleEntries} repo.create/destroy entries` : `NOT READ — ${o.reason}`}`,
    );
  console.log('\n  Plan:');
  for (const [k, v] of Object.entries(totals))
    console.log(`    ${k.padEnd(24)} ${v}`);
  console.log('\n  Per repo name (links / orphans → repo ids):');
  for (const [name, b] of perRepo)
    console.log(
      `    ${name.padEnd(48)} ${b.links} / ${b.orphans}  ${JSON.stringify(b.byRepoId)}`,
    );
  console.log(
    `\n  Blocked (incomplete evidence, refs left name-based): ${blocked.length}${blocked.length ? ` — ${blocked.map((b) => `${b.repoFullName} [${b.reason}]`).join(', ')}` : ''}`,
  );
  console.log(`\n  Report written to ${outPath}`);

  if (!apply) {
    console.log(
      '  Dry run — nothing written. Re-run with --apply to rewrite and collapse.',
    );
    return;
  }
  if ((unreachableOrgs.length > 0 || blocked.length > 0) && !allowPartial) {
    console.error(
      `\n  REFUSING --apply: ${unreachableOrgs.length} org(s) with an unread audit log, ${blocked.length} blocked name(s). Nothing written. Fix the cause and re-run, or pass --allow-partial to rewrite everything else and leave those names name-based.`,
    );
    process.exitCode = 1;
    return;
  }

  // 6. Apply: one transaction — compare-and-set rewrites, then the collapse,
  //    recomputed in SQL from what the rewrite actually left.
  const done = {
    linksRewritten: 0,
    orphansRewritten: 0,
    linksCollapsed: 0,
    orphansCollapsed: 0,
  };
  let applyError: Error | null = null;
  try {
    await prisma.$transaction(
      async (tx) => {
        const rewrite = (table: Move['table'], col: string, ms: Move[]) =>
          ms.length === 0
            ? Promise.resolve(0)
            : tx.$executeRawUnsafe(
                `UPDATE ${table} t SET "${col}" = v.new_ref
                   FROM unnest($1::text[], $2::text[], $3::text[]) AS v(id, old_ref, new_ref)
                  WHERE t.id = v.id AND t."tenantId" = $4 AND t."${col}" = v.old_ref`,
                ms.map((m) => m.id),
                ms.map((m) => m.oldRef),
                ms.map((m) => m.newRef),
                tenantId,
              );
        done.linksRewritten = await rewrite(
          'correlation_link',
          'fromId',
          linkMoves,
        );
        done.orphansRewritten = await rewrite(
          'correlation_orphan',
          'nodeRef',
          orphanMoves,
        );
        done.linksCollapsed = await tx.$executeRawUnsafe(
          `DELETE FROM correlation_link WHERE id IN (
             SELECT id FROM (
               SELECT id, row_number() OVER (
                 PARTITION BY "edgeType", "fromId", "toId"
                 ORDER BY "createdAt", id) AS rn
                 FROM correlation_link
                WHERE "tenantId" = $1 AND "fromType" = 'pull_request') d
              WHERE d.rn > 1)`,
          tenantId,
        );
        done.orphansCollapsed = await tx.$executeRawUnsafe(
          `DELETE FROM correlation_orphan WHERE id IN (
             SELECT id FROM (
               SELECT id, row_number() OVER (
                 PARTITION BY "nodeRef"
                 ORDER BY ("resolvedAt" IS NOT NULL), "detectedAt", id) AS rn
                 FROM correlation_orphan
                WHERE "tenantId" = $1 AND "nodeType" = 'pull_request') d
              WHERE d.rn > 1)`,
          tenantId,
        );
      },
      { timeout: 600_000, maxWait: 30_000 },
    );
  } catch (err) {
    applyError = err as Error;
    throw err;
  } finally {
    await prisma.auditLog.create({
      data: {
        id: newId(),
        tenantId,
        actorType: 'system',
        actorId: ACTOR_ID,
        action: AUDIT_ACTION,
        targetType: 'tenant',
        targetId: tenantId,
        metadata: {
          outcome: applyError ? 'failed' : 'completed',
          ...(applyError ? { error: applyError.message } : {}),
          // A failed transaction rolled back: nothing it counted was kept.
          ...(applyError ? {} : done),
          planned: totals,
          allowPartial,
          skippedNames: blocked.map((b) => b.repoFullName),
          unreachableOrgs: unreachableOrgs.map((o) => o.org),
          report: outPath,
        },
      },
    });
  }
  console.log(
    `\n  Applied — links rewritten ${done.linksRewritten}, orphans rewritten ${done.orphansRewritten}, links collapsed ${done.linksCollapsed}, orphans collapsed ${done.orphansCollapsed}`,
  );
  console.log(`  Audit log: ${AUDIT_ACTION}`);
  if (
    done.linksRewritten !== linkMoves.length ||
    done.orphansRewritten !== orphanMoves.length
  ) {
    console.error(
      `\n  ${linkMoves.length - done.linksRewritten} link(s) and ${orphanMoves.length - done.orphansRewritten} orphan(s) changed since they were read and were NOT rewritten; re-run to pick them up. Exiting non-zero.`,
    );
    process.exitCode = 1;
  }
  /* eslint-enable no-console */
}
