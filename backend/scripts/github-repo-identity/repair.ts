import { readFileSync, writeFileSync } from 'fs';
import { resolve as resolvePath } from 'path';
import type { PrismaClient } from '@prisma/client';
import { EventBus } from '../../src/common/events/event-bus';
import { newId } from '../../src/common/id';
import type { PrismaService } from '../../src/database/prisma.service';
import { IngestionService } from '../../src/collectors/ingestion/ingestion.service';
import {
  RepairCollision,
  RepairRawEvent,
  RepoTimeline,
  planRepair,
} from '../../src/collectors/sources/github/repo-timeline';
import { CorrelationService } from '../../src/correlation/correlation.service';
import { CodeService } from '../../src/modules/code/code.service';
import { PlanningService } from '../../src/modules/planning/planning.service';

/**
 * `github-repo-identity.ts --repair <report.json>` (ADR-0015): restores the
 * rows a recreated repository overwrote before repo ids existed.
 *
 * Input is the backfill report (`--apply` run). Each of its `collisions` is a
 * row the backfill gave the latest generation although raw events of an older
 * generation also fed it. For those, every raw event collected while an older
 * generation held the name is re-published through
 * `IngestionService.replay` with that generation's `repoId`, oldest first, so
 * the code projector writes the older repo's own row and correlation links it.
 * Review rows carried by those events are re-pointed to the older generation
 * (reviews are written with `skipDuplicates`, so a replay cannot move them).
 * Finally the tenant's PR orphans are reconciled.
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
  tenantId: string;
  apply: boolean;
  reportPath: string;
  out: string;
}

interface BackfillReport {
  tenantId: string;
  mode?: string;
  repos: {
    repoFullName: string;
    generations: {
      repoId: string;
      from: string | null;
      until: string | null;
    }[];
  }[];
  collisions: RepairCollision[];
}

const date = (s: string | null): Date | null => (s ? new Date(s) : null);

export async function runRepair(opts: RepairOptions): Promise<void> {
  const { prisma, tenantId, apply } = opts;
  /* eslint-disable no-console */
  const reportPath = resolvePath(process.cwd(), opts.reportPath);
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as BackfillReport;
  if (report.tenantId !== tenantId) {
    throw new Error(
      `report ${reportPath} is for tenant ${report.tenantId}, not ${tenantId}`,
    );
  }
  if (report.mode !== 'apply') {
    throw new Error(
      `report ${reportPath} is from a ${report.mode ?? 'unknown'} run — repair needs the report of the backfill --apply run`,
    );
  }

  const timelines = new Map<string, RepoTimeline>(
    report.repos.map((r) => [
      r.repoFullName,
      {
        repoFullName: r.repoFullName,
        generations: r.generations.map((g) => ({
          repoId: g.repoId,
          from: date(g.from),
          until: date(g.until),
        })),
      },
    ]),
  );
  const names = [...new Set(report.collisions.map((c) => c.repoFullName))];
  console.log(
    `  --repair: ${report.collisions.length} collisions across ${names.length} names (${names.join(', ') || 'none'})`,
  );

  const raw =
    names.length === 0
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
            names,
          )
        ).map((r) => ({ ...r, reviewIds: r.reviewIds ?? [] }));

  const plan = planRepair(report.collisions, timelines, raw);
  const byGen = new Map<string, number>();
  for (const r of plan.replays) {
    const k = `${r.repoFullName} ${r.repoId} ${r.table}`;
    byGen.set(k, (byGen.get(k) ?? 0) + 1);
  }
  console.log(`  Raw events to replay: ${plan.replays.length}`);
  for (const [k, n] of byGen) console.log(`    ${k}: ${n}`);
  console.log(
    `  Reviews to re-point: ${plan.reviewMoves.reduce((s, m) => s + m.externalIds.length, 0)}`,
  );
  if (plan.unmatched.length)
    console.log(
      `  Unmatched (no older-generation raw event, left as is): ${plan.unmatched.map((c) => `${c.repoFullName} ${c.table} ${c.key}`).join(', ')}`,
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
          sourceReport: reportPath,
          plan,
          ...extra,
        },
        null,
        2,
      ),
    );
  writeReport({});
  console.log(`  Repair plan written to ${outPath}`);
  if (!apply) {
    console.log('  Dry run — nothing written. Re-run with --apply to repair.');
    return;
  }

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
  let restored = 0;
  let missing: string[] = [];
  let applyError: Error | undefined;
  let orphans: unknown;
  try {
    for (const r of plan.replays) {
      await ingestion.replay(tenantId, r.rawEventId, { repoId: r.repoId });
      replayed++;
    }
    for (const m of plan.reviewMoves) {
      reviewsMoved += await prisma.prReview
        .updateMany({
          where: {
            tenantId,
            repoFullName: m.repoFullName,
            externalId: { in: m.externalIds },
          },
          data: { repoId: m.repoId },
        })
        .then((res) => res.count);
    }
    // The event bus logs and swallows handler failures, so the outcome is
    // checked against the rows themselves rather than trusted.
    const restoredPrs = [
      ...new Map(
        plan.replays
          .filter((r) => r.table === 'code_pull_request')
          .map((r) => [`${r.repoId}${r.key}`, r]),
      ).values(),
    ];
    missing = [];
    for (const r of restoredPrs) {
      const row = await prisma.pullRequest.findFirst({
        where: { tenantId, repoId: r.repoId, externalNumber: r.key.slice(1) },
        select: { id: true },
      });
      if (row) restored++;
      else missing.push(`${r.repoFullName} ${r.repoId}${r.key}`);
    }
    orphans = await correlation.reconcileOrphans(tenantId, 5000);
    console.log(
      `  Replayed ${replayed} raw events; ${restored} PR rows restored; ${reviewsMoved} reviews re-pointed.`,
    );
    if (missing.length) {
      throw new Error(
        `replay did not produce ${missing.length} PR row(s): ${missing.join(', ')} — see the log above for the handler error`,
      );
    }
  } catch (err) {
    applyError = err as Error;
    throw err;
  } finally {
    writeReport({ replayed, restored, reviewsMoved, missing, orphans });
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
          restored,
          reviewsMoved,
          unmatched: plan.unmatched.length,
          sourceReport: reportPath,
          report: outPath,
        },
      },
    });
  }
}
