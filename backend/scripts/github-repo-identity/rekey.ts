import { writeFileSync } from 'fs';
import { resolve as resolvePath } from 'path';
import type { PrismaClient } from '@prisma/client';
import { newId } from '../../src/common/id';
import type { SecretsService } from '../../src/common/secrets/secrets.service';
import {
  RepoTimeline,
  aliasKey,
  rekeyFor,
} from '../../src/collectors/sources/github/repo-timeline';
import { loadConnections, loadNameEvidence } from './timelines';

/**
 * `github-repo-identity.ts --rekey` (ADR-0015): re-keys the stored name-based
 * raw-event idempotency keys (`github:{owner/repo}:{pr|commit|branch}:…`) onto
 * `github:{repoId}:…`, using the generation each name pointed at when the
 * event was collected. Only the `idempotencyKey` column changes — payloads are
 * never edited and raw events are NEVER deleted.
 *
 * A renamed repo's two names map to one id (prr / pas), so a re-keyed key can
 * land on a key another row holds. When that row carries a different NAME of
 * the same repo (an alias), the row being re-keyed gets
 * `<newKey>#alias:<oldRepoFullName>` — lineage kept, the canonical key left to
 * the other row. Any other collision (same name, or unknown) writes nothing for
 * that row and is reported as `unresolvedCollisions`; `--apply` then exits
 * non-zero after its audit row.
 *
 * Same evidence rules as the backfill: an unread audit log, a failed lookup, a
 * missing token or a rate limit block the name, `--apply` refuses while any
 * name is blocked, and `--allow-partial` skips those names (their keys stay
 * name-based and are listed).
 */

const AUDIT_ACTION = 'collectors.github_repo_identity.rekey';
const ACTOR_ID = 'script:github-repo-identity';
const BATCH = 1000;

/** Same shape as `rekeyFor`'s matcher; the name is read from the key itself. */
const NAME_KEY_SQL = '^github:[^/:]+/[^:]+:(pr|commit|branch):';
const NAME_KEY = /^github:([^/:]+\/[^:]+):(pr|commit|branch):/;
/** Keys already on a repo id (no `/` before the first colon). */
const ID_KEY_SQL = '^github:[^/:]+:(pr|commit|branch):';

export interface RekeyOptions {
  prisma: PrismaClient;
  secrets: SecretsService;
  tenantId: string;
  apply: boolean;
  allowPartial: boolean;
  out: string;
}

interface OldRow {
  id: string;
  key: string;
  collectedAt: Date;
}

interface Move {
  id: string;
  oldKey: string;
  newKey: string;
  name: string;
  alias: boolean;
}

interface Unresolved {
  id: string;
  oldKey: string;
  wantedKey: string;
  name: string;
  heldBy: string;
  heldByName: string | null;
  reason: string;
}

const same = (a: string | null, b: string): boolean =>
  a !== null && a.toLowerCase() === b.toLowerCase();

export async function runRekey(opts: RekeyOptions): Promise<void> {
  const { prisma, secrets, tenantId, apply, allowPartial } = opts;
  /* eslint-disable no-console */

  // 1. Every stored name-based code-event key of this tenant.
  const rows = await prisma.$queryRawUnsafe<OldRow[]>(
    `SELECT id, "idempotencyKey" AS key, "collectedAt" FROM collectors_raw_event
      WHERE "tenantId" = $1 AND "sourceSystem" = 'github'
        AND "idempotencyKey" ~ $2
      ORDER BY "collectedAt", id`,
    tenantId,
    NAME_KEY_SQL,
  );
  const nameOf = (key: string): string => NAME_KEY.exec(key)![1];
  const sortedNames = [...new Set(rows.map((r) => nameOf(r.key)))].sort(
    (a, b) => a.localeCompare(b),
  );
  console.log(
    `  ${rows.length} name-based raw-event keys across ${sortedNames.length} repo names`,
  );

  // 2. Timelines (shared with the backfill: audit log + GET /repos).
  const connections = await loadConnections(prisma, tenantId);
  const { orgReport, unreachableOrgs, names } = await loadNameEvidence({
    prisma,
    secrets,
    tenantId,
    sortedNames,
    connections,
  });
  const timelines = new Map<string, RepoTimeline>();
  const blocked: { repoFullName: string; reason: string; rows: number }[] = [];
  const blockedNames = new Set<string>();
  for (const n of names) {
    if (n.decision.path === 'blocked') {
      blockedNames.add(n.repoFullName);
      blocked.push({
        repoFullName: n.repoFullName,
        reason: n.decision.reason,
        rows: rows.filter((r) => nameOf(r.key) === n.repoFullName).length,
      });
    } else {
      timelines.set(n.repoFullName, n.timeline);
    }
  }

  // 3. Keys already on a repo id (the new code ingested them after deploy) —
  //    who holds each, and under which name.
  const held = new Map<string, { id: string; name: string | null }>();
  const idKeyed = await prisma.$queryRawUnsafe<
    { id: string; key: string; repo: string | null }[]
  >(
    `SELECT id, "idempotencyKey" AS key, envelope->'externalRefs'->>'repo' AS repo
       FROM collectors_raw_event
      WHERE "tenantId" = $1 AND "sourceSystem" = 'github' AND "idempotencyKey" ~ $2`,
    tenantId,
    ID_KEY_SQL,
  );
  for (const r of idKeyed) held.set(r.key, { id: r.id, name: r.repo });

  // 4. Plan, oldest event first: the older row keeps the canonical key.
  const moves: Move[] = [];
  const unresolved: Unresolved[] = [];
  for (const r of rows) {
    const name = nameOf(r.key);
    if (blockedNames.has(name)) continue;
    const target = rekeyFor(r.key, r.collectedAt, timelines);
    if (!target) continue;
    const holder = held.get(target);
    if (!holder) {
      held.set(target, { id: r.id, name });
      moves.push({
        id: r.id,
        oldKey: r.key,
        newKey: target,
        name,
        alias: false,
      });
      continue;
    }
    if (holder.name !== null && !same(holder.name, name)) {
      const alias = aliasKey(target, name);
      const aliasHolder = held.get(alias);
      if (!aliasHolder) {
        held.set(alias, { id: r.id, name });
        moves.push({
          id: r.id,
          oldKey: r.key,
          newKey: alias,
          name,
          alias: true,
        });
        continue;
      }
      unresolved.push({
        id: r.id,
        oldKey: r.key,
        wantedKey: alias,
        name,
        heldBy: aliasHolder.id,
        heldByName: aliasHolder.name,
        reason: 'alias key already held',
      });
      continue;
    }
    unresolved.push({
      id: r.id,
      oldKey: r.key,
      wantedKey: target,
      name,
      heldBy: holder.id,
      heldByName: holder.name,
      reason:
        holder.name === null
          ? 'holder has no repo name'
          : 'same name already holds the key',
    });
  }

  // 5. Report.
  const perRepo = new Map<
    string,
    {
      rekeyed: number;
      alias: number;
      unresolved: number;
      byRepoId: Record<string, number>;
    }
  >();
  const bucket = (name: string) => {
    let b = perRepo.get(name);
    if (!b) {
      b = { rekeyed: 0, alias: 0, unresolved: 0, byRepoId: {} };
      perRepo.set(name, b);
    }
    return b;
  };
  for (const m of moves) {
    const b = bucket(m.name);
    if (m.alias) b.alias++;
    else b.rekeyed++;
    const id = /^github:([^:]+):/.exec(m.newKey)![1];
    b.byRepoId[id] = (b.byRepoId[id] ?? 0) + 1;
  }
  for (const u of unresolved) bucket(u.name).unresolved++;
  const legacyRows = moves.filter((m) => m.newKey.startsWith('github:legacy:'));
  const aliasRows = moves.filter((m) => m.alias).length;
  const skippedRows = blocked.reduce((s, b) => s + b.rows, 0);
  const totals = {
    nameBasedKeys: rows.length,
    toRekey: moves.length - aliasRows,
    toRekeyAsAlias: aliasRows,
    legacyKeyed: legacyRows.length,
    unresolvedCollisions: unresolved.length,
    skippedBlockedRows: skippedRows,
  };
  const report = {
    tenantId,
    generatedAt: new Date().toISOString(),
    mode: apply ? 'apply' : 'dry-run',
    allowPartial,
    orgs: orgReport,
    unreachableOrgs,
    blocked,
    totals,
    repos: [...perRepo].map(([repoFullName, b]) => ({ repoFullName, ...b })),
    unresolvedCollisions: unresolved,
  };
  console.log('\n  Orgs:');
  for (const o of orgReport)
    console.log(
      `    ${o.org}: ${o.auditRead ? `audit log read, ${o.lifecycleEntries} repo.create/destroy entries` : `NOT READ — ${o.reason}`}`,
    );
  console.log('\n  Plan:');
  for (const [k, v] of Object.entries(totals))
    console.log(`    ${k.padEnd(24)} ${v}`);
  console.log('\n  Per repo (rekeyed / alias / unresolved):');
  for (const [name, b] of perRepo)
    console.log(
      `    ${name.padEnd(48)} ${b.rekeyed} / ${b.alias} / ${b.unresolved}  ${JSON.stringify(b.byRepoId)}`,
    );
  console.log(
    `\n  Blocked (incomplete evidence, keys left name-based): ${blocked.length}${blocked.length ? ` — ${blocked.map((b) => `${b.repoFullName} [${b.reason}, ${b.rows} rows]`).join(', ')}` : ''}`,
  );
  console.log(`  Unresolved collisions: ${unresolved.length}`);
  for (const u of unresolved.slice(0, 20))
    console.log(
      `    ${u.oldKey} → ${u.wantedKey} held by ${u.heldBy} (${u.heldByName ?? '?'}): ${u.reason}`,
    );
  const outPath = resolvePath(process.cwd(), opts.out);
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`\n  Report written to ${outPath}`);

  if (!apply) {
    console.log('  Dry run — nothing written. Re-run with --apply to re-key.');
    return;
  }
  const incomplete = unreachableOrgs.length > 0 || blocked.length > 0;
  if (incomplete && !allowPartial) {
    console.error(
      `\n  REFUSING --apply: ${unreachableOrgs.length} org(s) with an unread audit log, ${blocked.length} blocked name(s). Nothing written. Fix the cause and re-run, or pass --allow-partial to re-key everything else and leave those names name-based.`,
    );
    process.exitCode = 1;
    return;
  }

  // 6. Apply: compare-and-set per row, batches of 1,000 in one transaction each.
  let updated = 0;
  let applyError: Error | null = null;
  try {
    for (let i = 0; i < moves.length; i += BATCH) {
      const batch = moves.slice(i, i + BATCH);
      updated += await prisma.$transaction(
        (tx) =>
          tx.$executeRawUnsafe(
            `UPDATE collectors_raw_event r SET "idempotencyKey" = v.new_key
               FROM unnest($1::text[], $2::text[], $3::text[]) AS v(id, old_key, new_key)
              WHERE r.id = v.id AND r."tenantId" = $4
                AND r."idempotencyKey" = v.old_key`,
            batch.map((m) => m.id),
            batch.map((m) => m.oldKey),
            batch.map((m) => m.newKey),
            tenantId,
          ),
        { timeout: 120_000, maxWait: 30_000 },
      );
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
          ...(applyError ? { error: applyError.message } : {}),
          updated,
          planned: totals,
          allowPartial,
          skippedNames: blocked.map((b) => b.repoFullName),
          unreachableOrgs: unreachableOrgs.map((o) => o.org),
          unresolvedCollisions: unresolved.length,
          report: outPath,
        },
      },
    });
  }
  console.log(`\n  Applied — raw-event keys updated: ${updated}`);
  console.log(`  Audit log: ${AUDIT_ACTION}`);
  if (unresolved.length > 0) {
    console.error(
      `\n  ${unresolved.length} unresolved collision(s) were NOT re-keyed (see the report). Exiting non-zero.`,
    );
    process.exitCode = 1;
  }
  /* eslint-enable no-console */
}
