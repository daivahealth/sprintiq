import { writeFileSync } from 'fs';
import { resolve as resolvePath } from 'path';
import type { PrismaClient } from '@prisma/client';
import { EventBus } from '../../src/common/events/event-bus';
import { newId } from '../../src/common/id';
import type { SecretsService } from '../../src/common/secrets/secrets.service';
import type { PrismaService } from '../../src/database/prisma.service';
import { IngestionService } from '../../src/collectors/ingestion/ingestion.service';
import {
  RepairRawEvent,
  RepoTimeline,
  planRepair,
  repairRowId,
} from '../../src/collectors/sources/github/repo-timeline';
import { CorrelationService } from '../../src/correlation/correlation.service';
import { CodeService } from '../../src/modules/code/code.service';
import { PlanningService } from '../../src/modules/planning/planning.service';
import { loadConnections, loadNameEvidence } from './timelines';

/**
 * `github-repo-identity.ts --repair` (ADR-0015): restores the rows a
 * recreated repository overwrote before repo ids existed.
 *
 * For every repo name with more than one generation (deleted and recreated),
 * each stored raw event is placed on the generation that held the name when
 * it was collected. Where that generation has no PR / commit / branch-link row
 * for the event's key, the event is re-published through
 * `IngestionService.replay` with that generation's `repoId`, oldest first, so
 * the code projector writes the older repo's own row and correlation links it
 * (`planRepair`). Review rows those PR events carried are re-pointed to the
 * restored generation (reviews are written with `skipDuplicates`, so a replay
 * cannot move them). Finally the tenant's PR orphans are reconciled.
 *
 * Derived from the data, so it needs no earlier report and is safe to re-run:
 * a second run finds the rows present and plans nothing. Same GitHub evidence
 * and refusal rules as `--rekey` (an unread audit log or failed lookup blocks
 * the name; `--allow-partial` skips blocked names).
 *
 * Wiring is deliberately minimal — the event bus, the code projector, planning
 * and correlation, constructed by hand. Booting `AppModule` would start the
 * pollers, sweeps and the digest (their crons are not role-gated outside
 * production) in the middle of a repair.
 *
 * Report-first: without `--apply` it prints and writes the plan, nothing else.
 * Raw events are never written or edited. `--apply` records one `audit_log`
 * row (`collectors.github_repo_identity.repair`), also when it fails.
 */

const AUDIT_ACTION = 'collectors.github_repo_identity.repair';
const ACTOR_ID = 'script:github-repo-identity';

export interface RepairOptions {
  prisma: PrismaClient;
  secrets: SecretsService;
  tenantId: string;
  apply: boolean;
  allowPartial: boolean;
  out: string;
}

export async function runRepair(opts: RepairOptions): Promise<void> {
  const { prisma, secrets, tenantId, apply, allowPartial } = opts;
  /* eslint-disable no-console */

  // 1. Every repo name this tenant holds code raw events under.
  const nameRows = await prisma.$queryRawUnsafe<{ repo: string }[]>(
    `SELECT DISTINCT envelope->'externalRefs'->>'repo' AS repo
       FROM collectors_raw_event
      WHERE "tenantId" = $1 AND "sourceSystem" = 'github'
        AND "eventType" LIKE 'code.%'
        AND envelope->'externalRefs'->>'repo' IS NOT NULL`,
    tenantId,
  );
  const sortedNames = nameRows
    .map((r) => r.repo)
    .sort((a, b) => a.localeCompare(b));

  // 2. Timelines (shared with the backfill: audit log + GET /repos).
  const connections = await loadConnections(prisma, tenantId);
  const { orgReport, unreachableOrgs, names } = await loadNameEvidence({
    prisma,
    secrets,
    tenantId,
    sortedNames,
    connections,
  });
  const blocked = names
    .filter((n) => n.decision.path === 'blocked')
    .map((n) => ({
      repoFullName: n.repoFullName,
      reason: (n.decision as { reason: string }).reason,
    }));
  const timelines = new Map<string, RepoTimeline>(
    names
      .filter((n) => n.decision.path === 'multi')
      .map((n) => [n.repoFullName, n.timeline]),
  );
  const multi = [...timelines.keys()];
  console.log(
    `  --repair: ${sortedNames.length} names with code events, ${multi.length} with several generations (${multi.join(', ') || 'none'}), ${blocked.length} blocked`,
  );

  // 3. Their raw events, and the rows that already exist.
  const raw =
    multi.length === 0
      ? []
      : (
          await prisma.$queryRawUnsafe<
            (Omit<RepairRawEvent, 'reviewIds'> & {
              reviewIds: string[] | null;
            })[]
          >(
            `SELECT id,
                    envelope->'externalRefs'->>'repo' AS repo,
                    envelope->'externalRefs'->>'pr_number' AS pr,
                    envelope->'externalRefs'->>'sha' AS sha,
                    envelope->'externalRefs'->>'ref' AS ref,
                    "eventType", "collectedAt", "occurredAt",
                    ARRAY(SELECT r->>'externalId'
                            FROM jsonb_array_elements(
                                   CASE jsonb_typeof(envelope->'data'->'reviews')
                                     WHEN 'array' THEN envelope->'data'->'reviews'
                                     ELSE '[]'::jsonb END) r
                           WHERE r->>'externalId' IS NOT NULL) AS "reviewIds"
               FROM collectors_raw_event
              WHERE "tenantId" = $1 AND "sourceSystem" = 'github'
                AND envelope->'externalRefs'->>'repo' = ANY($2::text[])`,
            tenantId,
            multi,
          )
        ).map((r) => ({ ...r, reviewIds: r.reviewIds ?? [] }));

  const existing = new Set<string>();
  if (multi.length) {
    const prs = await prisma.$queryRawUnsafe<
      { repoId: string; externalNumber: string }[]
    >(
      `SELECT "repoId", "externalNumber" FROM code_pull_request
        WHERE "tenantId" = $1 AND "repoFullName" = ANY($2::text[])`,
      tenantId,
      multi,
    );
    for (const r of prs)
      existing.add(
        repairRowId('code_pull_request', r.repoId, `#${r.externalNumber}`),
      );
    const commits = await prisma.$queryRawUnsafe<
      { repoId: string; sha: string }[]
    >(
      `SELECT "repoId", sha FROM code_commit
        WHERE "tenantId" = $1 AND "repoFullName" = ANY($2::text[])`,
      tenantId,
      multi,
    );
    for (const r of commits)
      existing.add(repairRowId('code_commit', r.repoId, r.sha));
    const branches = await prisma.$queryRawUnsafe<
      { repoId: string; branch: string; sha: string }[]
    >(
      `SELECT "repoId", branch, sha FROM code_commit_branch
        WHERE "tenantId" = $1 AND "repoFullName" = ANY($2::text[])`,
      tenantId,
      multi,
    );
    for (const r of branches)
      existing.add(
        repairRowId('code_commit_branch', r.repoId, `${r.branch}@${r.sha}`),
      );
  }

  // 4. Plan and report.
  const plan = planRepair(timelines, raw, existing);
  const perRow = new Map<string, number>(); // `${name} ${repoId} ${table}` → rows
  const rowKeys = new Set<string>();
  for (const r of plan.replays) {
    const id = `${r.table}|${r.repoId}|${r.key}`;
    if (rowKeys.has(id)) continue;
    rowKeys.add(id);
    const k = `${r.repoFullName} ${r.repoId} ${r.table}`;
    perRow.set(k, (perRow.get(k) ?? 0) + 1);
  }
  const reviewCount = plan.reviewMoves.reduce(
    (s, m) => s + m.externalIds.length,
    0,
  );
  console.log('\n  Orgs:');
  for (const o of orgReport)
    console.log(
      `    ${o.org}: ${o.auditRead ? `audit log read, ${o.lifecycleEntries} repo.create/destroy entries` : `NOT READ — ${o.reason}`}`,
    );
  console.log(
    `\n  Rows to restore: ${rowKeys.size} (from ${plan.replays.length} raw events); reviews to re-point: ${reviewCount}`,
  );
  for (const [k, n] of perRow) console.log(`    ${k}: ${n}`);
  if (blocked.length)
    console.log(
      `  Blocked (incomplete evidence, not repaired): ${blocked.map((b) => `${b.repoFullName} [${b.reason}]`).join(', ')}`,
    );

  const outPath = resolvePath(process.cwd(), opts.out);
  const writeReport = (extra: Record<string, unknown>) =>
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          tenantId,
          generatedAt: new Date().toISOString(),
          mode: apply ? 'apply' : 'dry-run',
          orgs: orgReport,
          unreachableOrgs,
          blocked,
          multiGeneration: multi,
          rowsToRestore: Object.fromEntries(perRow),
          plan,
          ...extra,
        },
        null,
        2,
      ),
    );
  writeReport({});
  console.log(`  Repair report written to ${outPath}`);
  if (!apply) {
    console.log('  Dry run — nothing written. Re-run with --apply to repair.');
    return;
  }
  if (blocked.length && !allowPartial) {
    console.error(
      '  Refusing --apply: evidence is incomplete for the blocked names above. Fix the cause, or pass --allow-partial to repair the rest.',
    );
    process.exitCode = 1;
    return;
  }

  // 5. Apply: replay, re-point reviews, verify, reconcile orphans.
  const bus = new EventBus();
  const db = prisma as unknown as PrismaService;
  const code = new CodeService(db, bus);
  const planning = new PlanningService(db, bus);
  const correlation = new CorrelationService(db, bus, planning, code);
  code.onModuleInit();
  correlation.onModuleInit();
  const ingestion = new IngestionService(db, bus);

  let replayed = 0;
  let reviewsMoved = 0;
  let missing: string[] = [];
  let orphans: unknown;
  let applyError: Error | undefined;
  try {
    for (const r of plan.replays) {
      await ingestion.replay(tenantId, r.rawEventId, { repoId: r.repoId });
      replayed++;
    }
    for (const m of plan.reviewMoves) {
      const res = await prisma.prReview.updateMany({
        where: {
          tenantId,
          repoFullName: m.repoFullName,
          externalId: { in: m.externalIds },
        },
        data: { repoId: m.repoId },
      });
      reviewsMoved += res.count;
    }
    // The event bus logs and swallows handler failures, so the outcome is
    // checked against the rows themselves rather than trusted.
    const after = await prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT 'code_pull_request|' || "repoId" || '|#' || "externalNumber" AS id FROM code_pull_request
        WHERE "tenantId" = $1 AND "repoFullName" = ANY($2::text[])
       UNION ALL
       SELECT 'code_commit|' || "repoId" || '|' || sha FROM code_commit
        WHERE "tenantId" = $1 AND "repoFullName" = ANY($2::text[])
       UNION ALL
       SELECT 'code_commit_branch|' || "repoId" || '|' || branch || '@' || sha FROM code_commit_branch
        WHERE "tenantId" = $1 AND "repoFullName" = ANY($2::text[])`,
      tenantId,
      multi,
    );
    const present = new Set(after.map((r) => r.id));
    missing = [...rowKeys].filter((k) => !present.has(k));
    orphans = await correlation.reconcileOrphans(tenantId, 5000);
    console.log(
      `  Replayed ${replayed} raw events; ${rowKeys.size - missing.length} of ${rowKeys.size} rows restored; ${reviewsMoved} reviews re-pointed.`,
    );
    if (missing.length) {
      throw new Error(
        `replay did not produce ${missing.length} row(s): ${missing.slice(0, 10).join(', ')} — see the log above for the handler error`,
      );
    }
  } catch (err) {
    applyError = err as Error;
    throw err;
  } finally {
    writeReport({ replayed, reviewsMoved, missing, orphans });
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
          replayed,
          rowsPlanned: rowKeys.size,
          rowsMissing: missing.length,
          reviewsMoved,
          allowPartial,
          skippedNames: blocked.map((b) => b.repoFullName),
          unreachableOrgs: unreachableOrgs.map((o) => o.org),
          report: outPath,
        },
      },
    });
  }
}
