import { writeFileSync } from 'fs';
import { resolve as resolvePath } from 'path';
import type { PrismaClient } from '@prisma/client';
import { newId } from '../../src/common/id';
import type { SecretsService } from '../../src/common/secrets/secrets.service';
import {
  loadGithubOrgs,
  orgOfRepo,
} from '../../src/collectors/sources/github/github-orgs';
import {
  AliasRow,
  findRelabelCollisions,
  planAliasMerge,
} from '../../src/collectors/sources/github/repo-alias-merge';
import { lookupCurrent } from './github-api';

/**
 * `github-repo-identity.ts --merge-aliases` (ADR-0015): merges renamed-repo
 * alias rows (prr → pas) onto GitHub's current `full_name` so the repoId
 * unique keys can be created. Report-first; `--apply` writes. Only domain
 * projections are touched — raw events and connections are not.
 */

const AUDIT_ACTION = 'collectors.github_repo_identity.merge_aliases';
const ACTOR_ID = 'script:github-repo-identity';

type AliasTable =
  | 'code_pull_request'
  | 'code_pr_review'
  | 'code_commit'
  | 'code_commit_branch'
  | 'collectors_github_ref_tip'
  | 'collectors_github_push_range';

interface TableSpec {
  table: AliasTable;
  /** Columns that make up the natural key (read as text). */
  keyColumns: string[];
  /** Push ranges are never deleted: their key is their own id. */
  neverDelete?: boolean;
  /** Columns copied onto the canonical row only where it is NULL. */
  copyFields: string[];
}

// Fixed list: the only identifiers ever interpolated into SQL.
const TABLES: TableSpec[] = [
  {
    table: 'code_pull_request',
    keyColumns: ['externalNumber'],
    copyFields: [
      'headSha',
      'mergedBy',
      'firstReviewAt',
      'approvedAt',
      'reviewsFetchedAt',
      'detailFetchedAt',
      'commitsFetchedAt',
      'commitShasFetchedAt',
    ],
  },
  { table: 'code_pr_review', keyColumns: ['externalId'], copyFields: [] },
  {
    table: 'code_commit',
    keyColumns: ['sha'],
    copyFields: ['committedAt', 'parentCount'],
  },
  {
    table: 'code_commit_branch',
    keyColumns: ['branch', 'sha'],
    copyFields: [],
  },
  { table: 'collectors_github_ref_tip', keyColumns: ['ref'], copyFields: [] },
  {
    table: 'collectors_github_push_range',
    keyColumns: ['id'],
    neverDelete: true,
    copyFields: [],
  },
];

type TableCounts = {
  duplicatesDeleted: number;
  relabelled: number;
  fieldsCopied: number;
};

interface TablePlanned {
  spec: TableSpec;
  deleteIds: string[];
  relabelIds: string[];
  pairs: { aliasId: string; canonicalId: string }[];
  counts: TableCounts;
}

interface RepoIdPlan {
  repoId: string;
  canonicalName: string | null;
  aliasNames: string[];
  blockedReason: string | null;
  connections: { name: string; status: string }[];
  tables: TablePlanned[];
}

export interface MergeAliasesOptions {
  prisma: PrismaClient;
  secrets: SecretsService;
  tenantId: string;
  apply: boolean;
  allowPartial: boolean;
  out: string;
}

const q = (c: string) => `"${c}"`;

export async function runMergeAliases(
  opts: MergeAliasesOptions,
): Promise<void> {
  const { prisma, secrets, tenantId, apply, allowPartial } = opts;
  /* eslint-disable no-console */

  // 1. Every repoId held under more than one name, with every name it holds.
  const namesByRepoId = new Map<string, Set<string>>();
  for (const { table } of TABLES) {
    const rows = await prisma.$queryRawUnsafe<
      { repoId: string; repoFullName: string }[]
    >(
      `SELECT DISTINCT "repoId", "repoFullName" FROM ${table}
        WHERE "tenantId" = $1 AND "repoId" IS NOT NULL`,
      tenantId,
    );
    for (const r of rows) {
      const set = namesByRepoId.get(r.repoId) ?? new Set<string>();
      set.add(r.repoFullName);
      namesByRepoId.set(r.repoId, set);
    }
  }
  const multiNamed = [...namesByRepoId]
    .filter(([, names]) => names.size > 1)
    .sort(([a], [b]) => a.localeCompare(b));
  console.log(`  ${multiNamed.length} repoId(s) held under more than one name`);

  // 2. Tokens per org (same resolution as the backfill's collector token).
  const connections = await prisma.$queryRawUnsafe<
    {
      id: string;
      repoFullName: string;
      secretRef: string | null;
      status: string;
      repoId: string | null;
    }[]
  >(
    `SELECT id, COALESCE(config->>'repoFullName', name) AS "repoFullName",
            "secretRef", status::text AS status, "repoId"
       FROM connections_connection
      WHERE "tenantId" = $1 AND "sourceSystem" = 'github'`,
    tenantId,
  );
  const orgs = await loadGithubOrgs(prisma as never, { tenantId });
  const collectorRef = new Map<string, string>();
  for (const o of orgs) {
    if (o.secretRefs.tokenRef)
      collectorRef.set(o.organization.toLowerCase(), o.secretRefs.tokenRef);
  }
  for (const c of connections) {
    const k = orgOfRepo(c.repoFullName);
    if (!collectorRef.has(k) && c.secretRef) collectorRef.set(k, c.secretRef);
  }
  const tokenCache = new Map<string, string>();
  const tokenFor = async (name: string): Promise<string> => {
    const org = orgOfRepo(name);
    if (!tokenCache.has(org)) {
      const ref = collectorRef.get(org);
      tokenCache.set(org, ref ? await secrets.resolve(tenantId, ref) : '');
    }
    return tokenCache.get(org)!;
  };

  // 3. Plan each repoId.
  const plans: RepoIdPlan[] = [];
  for (const [repoId, nameSet] of multiNamed) {
    const names = [...nameSet].sort((a, b) => a.localeCompare(b));
    const plan: RepoIdPlan = {
      repoId,
      canonicalName: null,
      aliasNames: [],
      blockedReason: null,
      connections: connections
        .filter((c) => c.repoId === repoId)
        .map((c) => ({ name: c.repoFullName, status: c.status })),
      tables: [],
    };
    plans.push(plan);

    // Canonical = GitHub's current full_name; the redirect makes any alias work.
    let lastLookup = 'no names';
    for (const name of names) {
      const lk = await lookupCurrent(name, await tokenFor(name));
      lastLookup = lk.lookup;
      if (lk.lookup !== 'ok') continue;
      if (lk.currentId !== repoId) {
        // The name now belongs to a different repository: not this id's name.
        lastLookup = `id mismatch (${name} is ${lk.currentId})`;
        continue;
      }
      plan.canonicalName = lk.fullName ?? name;
      break;
    }
    if (!plan.canonicalName) {
      plan.blockedReason = `GET /repos ${lastLookup}`;
      plan.aliasNames = names;
      continue;
    }
    const canon = plan.canonicalName.toLowerCase();
    plan.aliasNames = names.filter((n) => n.toLowerCase() !== canon);

    for (const spec of TABLES) {
      const rows = await prisma.$queryRawUnsafe<Record<string, string>[]>(
        `SELECT id, "repoFullName", ${spec.keyColumns.map(q).join(', ')}
           FROM ${spec.table}
          WHERE "tenantId" = $1 AND "repoId" = $2`,
        tenantId,
        repoId,
      );
      const aliasRows: AliasRow[] = rows.map((r) => ({
        id: r.id,
        repoFullName: r.repoFullName,
        key: spec.keyColumns.map((c) => r[c]).join('\u0000'),
      }));
      const ap = planAliasMerge(aliasRows, plan.canonicalName);
      const deleteIds = spec.neverDelete ? [] : ap.deleteIds;
      const relabelIds = spec.neverDelete
        ? [...ap.relabelIds, ...ap.deleteIds]
        : ap.relabelIds;
      const pairs = spec.neverDelete ? [] : ap.duplicatePairs;
      let fieldsCopied = 0;
      if (pairs.length && spec.copyFields.length) {
        const [r] = await prisma.$queryRawUnsafe<{ n: number }[]>(
          `SELECT COALESCE(SUM(${spec.copyFields
            .map((f) => `(c.${q(f)} IS NULL AND a.${q(f)} IS NOT NULL)::int`)
            .join(' + ')}), 0)::int AS n
             FROM unnest($2::text[], $3::text[]) AS p(aid, cid)
             JOIN ${spec.table} a ON a.id = p.aid AND a."tenantId" = $1
             JOIN ${spec.table} c ON c.id = p.cid AND c."tenantId" = $1`,
          tenantId,
          pairs.map((p) => p.aliasId),
          pairs.map((p) => p.canonicalId),
        );
        fieldsCopied = r.n;
      }
      // A relabel lands under the canonical name, whose unique key ignores
      // repoId: canonical-name rows of another (or NULL) repoId with the same
      // natural key would make it fail, so the repoId is blocked, not guessed.
      if (relabelIds.length && !spec.neverDelete) {
        const relabelSet = new Set(relabelIds);
        const relabelKeys = aliasRows
          .filter((r) => relabelSet.has(r.id))
          .map((r) => r.key);
        const others = await prisma.$queryRawUnsafe<Record<string, string>[]>(
          `SELECT id, ${spec.keyColumns.map(q).join(', ')}
             FROM ${spec.table}
            WHERE "tenantId" = $1 AND lower("repoFullName") = lower($2)
              AND "repoId" IS DISTINCT FROM $3`,
          tenantId,
          plan.canonicalName,
          repoId,
        );
        const colliding = findRelabelCollisions(
          relabelKeys,
          others.map((r) => ({
            id: r.id,
            key: spec.keyColumns.map((c) => r[c]).join('\u0000'),
          })),
        );
        if (colliding.length) {
          const reason = `relabel would collide with ${colliding.length} canonical-name rows of other repo ids in ${spec.table}`;
          plan.blockedReason = plan.blockedReason
            ? `${plan.blockedReason}; ${reason}`
            : reason;
        }
      }
      plan.tables.push({
        spec,
        deleteIds,
        relabelIds,
        pairs,
        counts: {
          duplicatesDeleted: deleteIds.length,
          relabelled: relabelIds.length,
          fieldsCopied,
        },
      });
    }
  }

  // 4. Report.
  const blocked = plans
    .filter((p) => p.blockedReason)
    .map((p) => ({
      repoId: p.repoId,
      names: p.aliasNames,
      reason: p.blockedReason,
    }));
  const report = {
    tenantId,
    generatedAt: new Date().toISOString(),
    mode: apply ? 'apply' : 'dry-run',
    allowPartial,
    aliasMerge: {
      repoIds: plans.map((p) => ({
        repoId: p.repoId,
        canonicalName: p.canonicalName,
        aliasNames: p.aliasNames,
        ...(p.blockedReason ? { blockedReason: p.blockedReason } : {}),
        tables: Object.fromEntries(
          p.tables.map((t) => [t.spec.table, t.counts]),
        ),
        aliasConnections: p.connections.filter(
          (c) => c.name.toLowerCase() !== p.canonicalName?.toLowerCase(),
        ),
        connections: p.connections,
      })),
      blocked,
    },
  };
  for (const p of plans) {
    console.log(
      `\n  repoId ${p.repoId}: canonical ${p.canonicalName ?? 'UNKNOWN'}, aliases ${p.aliasNames.join(', ') || '-'}`,
    );
    if (p.blockedReason) console.log(`    BLOCKED — ${p.blockedReason}`);
    for (const t of p.tables)
      console.log(
        `    ${t.spec.table.padEnd(30)} duplicatesDeleted ${t.counts.duplicatesDeleted}, relabelled ${t.counts.relabelled}, fieldsCopied ${t.counts.fieldsCopied}`,
      );
    console.log(
      `    connections (left untouched): ${p.connections.map((c) => `${c.name} [${c.status}]`).join(', ') || '-'}`,
    );
  }
  console.log(`\n  Blocked repoIds: ${blocked.length}`);
  const outPath = resolvePath(process.cwd(), opts.out);
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`  Report written to ${outPath}`);

  if (!apply) {
    console.log('  Dry run — nothing written. Re-run with --apply to merge.');
    return;
  }
  if (blocked.length > 0 && !allowPartial) {
    console.error(
      `\n  REFUSING --apply: ${blocked.length} repoId(s) blocked (no canonical name). Nothing written. Fix the cause and re-run, or pass --allow-partial to merge the rest.`,
    );
    process.exitCode = 1;
    return;
  }

  // 5. Apply: one transaction per repoId; one audit row per run.
  const totals: Record<string, TableCounts> = {};
  const completed: string[] = [];
  const leftoverAliasRows: Record<string, Record<string, number>> = {};
  let failedRepoId: string | null = null;
  let applyError: Error | null = null;
  try {
    for (const p of plans) {
      if (p.blockedReason || !p.canonicalName) continue;
      const canonicalName = p.canonicalName;
      failedRepoId = p.repoId;
      await prisma.$transaction(
        async (tx) => {
          for (const t of p.tables) {
            const { table, copyFields } = t.spec;
            if (t.pairs.length && copyFields.length) {
              await tx.$executeRawUnsafe(
                `UPDATE ${table} c SET ${copyFields
                  .map((f) => `${q(f)} = COALESCE(c.${q(f)}, a.${q(f)})`)
                  .join(', ')}
                   FROM unnest($2::text[], $3::text[]) AS p(aid, cid), ${table} a
                  WHERE c.id = p.cid AND a.id = p.aid
                    AND c."tenantId" = $1 AND a."tenantId" = $1`,
                tenantId,
                t.pairs.map((x) => x.aliasId),
                t.pairs.map((x) => x.canonicalId),
              );
            }
            // Re-asserted at write time: collectors keep polling both names.
            if (t.deleteIds.length) {
              await tx.$executeRawUnsafe(
                `DELETE FROM ${table}
                  WHERE "tenantId" = $1 AND id = ANY($2::text[])
                    AND "repoId" = $3 AND lower("repoFullName") <> lower($4)`,
                tenantId,
                t.deleteIds,
                p.repoId,
                canonicalName,
              );
            }
            if (t.relabelIds.length) {
              await tx.$executeRawUnsafe(
                `UPDATE ${table} SET "repoFullName" = $4
                  WHERE "tenantId" = $1 AND id = ANY($2::text[])
                    AND "repoId" = $3 AND lower("repoFullName") <> lower($4)`,
                tenantId,
                t.relabelIds,
                p.repoId,
                canonicalName,
              );
            }
            const [left] = await tx.$queryRawUnsafe<{ n: number }[]>(
              `SELECT count(*)::int AS n FROM ${table}
                WHERE "tenantId" = $1 AND "repoId" = $2
                  AND lower("repoFullName") <> lower($3)`,
              tenantId,
              p.repoId,
              canonicalName,
            );
            (leftoverAliasRows[p.repoId] ??= {})[table] = left.n;
          }
        },
        { timeout: 300_000, maxWait: 30_000 },
      );
      for (const t of p.tables) {
        const acc = (totals[t.spec.table] ??= {
          duplicatesDeleted: 0,
          relabelled: 0,
          fieldsCopied: 0,
        });
        acc.duplicatesDeleted += t.counts.duplicatesDeleted;
        acc.relabelled += t.counts.relabelled;
        acc.fieldsCopied += t.counts.fieldsCopied;
      }
      completed.push(p.repoId);
      failedRepoId = null;
    }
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
          ...(applyError ? { error: applyError.message, failedRepoId } : {}),
          counts: totals,
          leftoverAliasRows,
          completedRepoIds: completed,
          skippedRepoIds: blocked.map((b) => b.repoId),
          allowPartial,
          report: outPath,
        },
      },
    });
  }
  console.log('\n  Applied:');
  for (const [table, c] of Object.entries(totals))
    console.log(
      `    ${table.padEnd(30)} duplicatesDeleted ${c.duplicatesDeleted}, relabelled ${c.relabelled}, fieldsCopied ${c.fieldsCopied}`,
    );
  const leftover = Object.entries(leftoverAliasRows).flatMap(([id, byTable]) =>
    Object.entries(byTable)
      .filter(([, n]) => n > 0)
      .map(([table, n]) => `${id}/${table}=${n}`),
  );
  console.log(
    `  Leftover alias rows (arrived after planning; re-run to pick up): ${leftover.length ? leftover.join(', ') : 'none'}`,
  );
  writeFileSync(
    outPath,
    JSON.stringify({ ...report, applied: totals, leftoverAliasRows }, null, 2),
  );
  console.log(`  Audit log: ${AUDIT_ACTION}`);
  /* eslint-enable no-console */
}
