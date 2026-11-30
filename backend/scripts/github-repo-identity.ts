import 'reflect-metadata';
import 'dotenv/config';
import { writeFileSync } from 'fs';
import { resolve as resolvePath } from 'path';
import { PrismaClient } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';
import { newId } from '../src/common/id';
import { SecretsService } from '../src/common/secrets/secrets.service';
import type { PrismaService } from '../src/database/prisma.service';
import {
  RepoTimeline,
  generationAt,
} from '../src/collectors/sources/github/repo-timeline';
import { RepoPath } from '../src/collectors/sources/github/repo-identity-decision';
import { CurrentLookup } from './github-repo-identity/github-api';
import { runMergeAliases } from './github-repo-identity/merge-aliases';
import { runRekey } from './github-repo-identity/rekey';
import { runRekeyRefs } from './github-repo-identity/rekey-refs';
import { runRepair } from './github-repo-identity/repair';
import {
  loadConnections,
  loadNameEvidence,
} from './github-repo-identity/timelines';

/**
 * Back-fills the GitHub repository id (`repoId`) onto historical GitHub rows
 * (ADR-0015). A repo name is not an identity — athmahealth deletes and
 * recreates repos under the same name — so every row is assigned the repo
 * GENERATION that held the name when the row was collected.
 *
 *   npm run github:repo-identity -- --tenant tenant_seed            # report only
 *   npm run github:repo-identity -- --tenant tenant_seed --apply    # write
 *   ... --out ./github-repo-identity-report.json                     # report path
 *   ... --apply --allow-partial    # apply, skipping names whose evidence is incomplete
 *
 * Incomplete evidence blocks `--apply` (exit 1, nothing written): an org
 * whose audit log could not be read, or a name whose `GET /repos` failed with
 * anything but a 404 (no token, 403, a rate limit, a 5xx). With
 * `--allow-partial` those names are skipped — left NULL and listed — never
 * guessed, because a filled row is never revisited by a re-run.
 *
 * How a generation is decided:
 *  - `GET /repos/{name}` gives the live id (404 → none), and each org's audit
 *    log gives every `repo.create` / `repo.destroy`. Together: a timeline.
 *  - A name with ONE generation: every row gets that id.
 *  - A name with several: each PR / commit / branch-link row is placed by the
 *    newest `collectedAt` of its own raw events. Rows whose raw events span
 *    more than one generation were overwritten by the later repo — they get
 *    the latest generation and go on the collision list. Rows with no raw
 *    events (and ref tips / push ranges, which have none) are placed by their
 *    own timestamp and counted separately. Reviews follow their PR.
 *  - A name neither GitHub nor the audit log knows gets `legacy:{name}` —
 *    reported, never guessed.
 *
 * `--merge-aliases` is a separate mode (scripts/github-repo-identity/merge-aliases.ts):
 * a renamed repo (prr → pas) holds the same PRs/commits under both names, so
 * alias rows are merged onto GitHub's current name before repo-id unique keys.
 *
 * `--rekey` is a third mode (scripts/github-repo-identity/rekey.ts): it re-keys the
 * stored name-based raw-event idempotency keys onto `github:{repoId}:…`.
 *
 * `--rekey-refs` is a fourth mode (scripts/github-repo-identity/rekey-refs.ts): it
 * rewrites stored correlation refs (`correlation_link."fromId"`,
 * `correlation_orphan."nodeRef"`) from `{owner/repo}#{n}` to `{repoId}#{n}` and
 * collapses the duplicate edges / orphans that leaves. Run it after `--rekey`.
 *
 * `--repair <report.json>` is a fifth mode (scripts/github-repo-identity/repair.ts):
 * from the backfill `--apply` report's collisions, it replays the raw events of
 * each older repo generation with that generation's id, restoring the rows a
 * recreated repo overwrote. Run it last.
 *
 * Report-first: the default run writes nothing to the database. `--apply`
 * fills only rows whose `repoId` IS NULL, one transaction per repo name, and
 * records one `audit_log` row for the run. Raw-event payloads are never edited.
 * Token values are never logged.
 */

const AUDIT_ACTION = 'collectors.github_repo_identity.backfill';
const ACTOR_ID = 'script:github-repo-identity';

type Table =
  | 'code_pull_request'
  | 'code_pr_review'
  | 'code_commit'
  | 'code_commit_branch'
  | 'collectors_github_ref_tip'
  | 'collectors_github_push_range';

const ROW_TABLES: Table[] = [
  'code_pull_request',
  'code_pr_review',
  'code_commit',
  'code_commit_branch',
  'collectors_github_ref_tip',
  'collectors_github_push_range',
];
const ALL_TABLES = ['connections_connection', ...ROW_TABLES] as const;
type AnyTable = (typeof ALL_TABLES)[number];

interface Args {
  tenantId: string;
  apply: boolean;
  allowPartial: boolean;
  mergeAliases: boolean;
  rekey: boolean;
  rekeyRefs: boolean;
  repair: string | null;
  out: string;
}

function parseArgs(argv: string[]): Args {
  let tenantId = '';
  let apply = false;
  let allowPartial = false;
  let mergeAliases = false;
  let rekey = false;
  let rekeyRefs = false;
  let repair: string | null = null;
  let out = './github-repo-identity-report.json';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') apply = true;
    else if (a === '--allow-partial') allowPartial = true;
    else if (a === '--merge-aliases') mergeAliases = true;
    else if (a === '--rekey') rekey = true;
    else if (a === '--rekey-refs') rekeyRefs = true;
    else if (a === '--repair') repair = argv[++i] ?? '';
    else if (a === '--tenant') tenantId = argv[++i] ?? '';
    else if (a.startsWith('--tenant=')) tenantId = a.slice('--tenant='.length);
    else if (a === '--out') out = argv[++i] ?? out;
    else if (a.startsWith('--out=')) out = a.slice('--out='.length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!tenantId) throw new Error('--tenant <tenantId> is required');
  if (allowPartial && !apply)
    throw new Error('--allow-partial only applies with --apply');
  if (repair === '') throw new Error('--repair needs the backfill report path');
  if (
    [mergeAliases, rekey, rekeyRefs, repair !== null].filter(Boolean).length > 1
  )
    throw new Error(
      '--merge-aliases, --rekey, --rekey-refs and --repair are separate modes',
    );
  if (repair !== null && allowPartial)
    throw new Error('--allow-partial does not apply to --repair');
  return {
    tenantId,
    apply,
    allowPartial,
    mergeAliases,
    rekey,
    rekeyRefs,
    repair,
    out,
  };
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

interface Collision {
  table: Table;
  repoFullName: string;
  key: string;
  generationsSeen: string[];
  assigned: string;
}

interface TablePlan {
  /** repoId → row ids (multi-generation names) — or `all` for a single-generation fill. */
  assignments: Map<string, string[]>;
  rowsToFill: number;
  byRawEvent: number;
  byRowTimestamp: number;
}

interface RepoPlan {
  repoFullName: string;
  current: CurrentLookup;
  timeline: RepoTimeline;
  /** single | multi | legacy | blocked (incomplete evidence: never written). */
  decision: RepoPath;
  multiGeneration: boolean;
  /** Single-generation and legacy names: the one id every row gets. */
  singleId: string | null;
  tables: Partial<Record<AnyTable, TablePlan>>;
}

function emptyPlan(): TablePlan {
  return {
    assignments: new Map(),
    rowsToFill: 0,
    byRawEvent: 0,
    byRowTimestamp: 0,
  };
}

function assign(plan: TablePlan, repoId: string, rowId: string): void {
  const ids = plan.assignments.get(repoId) ?? [];
  ids.push(rowId);
  plan.assignments.set(repoId, ids);
  plan.rowsToFill++;
}

/** Place a row by its raw events' collection times; collisions recorded. */
function placeByRawEvents(
  timeline: RepoTimeline,
  collectedAt: Date[] | undefined,
  fallbackAt: Date,
): { repoId: string; seen: string[]; byRaw: boolean } {
  if (!collectedAt || collectedAt.length === 0) {
    const repoId = generationAt(timeline, fallbackAt);
    return { repoId, seen: [repoId], byRaw: false };
  }
  const seen = [...new Set(collectedAt.map((d) => generationAt(timeline, d)))];
  const latest = collectedAt.reduce((a, b) =>
    a.getTime() >= b.getTime() ? a : b,
  );
  return { repoId: generationAt(timeline, latest), seen, byRaw: true };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { tenantId } = args;
  const prisma = new PrismaClient();
  const secrets = new SecretsService(
    prisma as unknown as PrismaService,
    {
      get: (key: string) =>
        key === 'secrets.encryptionKey'
          ? (process.env.SECRETS_ENCRYPTION_KEY ?? '')
          : undefined,
    } as unknown as ConfigService,
  );
  /* eslint-disable no-console */
  try {
    const [db] = await prisma.$queryRawUnsafe<{ db: string }[]>(
      'SELECT current_database() AS db',
    );
    console.log(
      `github-repo-identity — tenant ${tenantId}, database ${db.db}, ${args.apply ? 'APPLY' : 'dry run (no writes)'}`,
    );

    if (args.mergeAliases) {
      await runMergeAliases({
        prisma,
        secrets,
        tenantId,
        apply: args.apply,
        allowPartial: args.allowPartial,
        out: args.out,
      });
      return;
    }

    if (args.repair !== null) {
      await runRepair({
        prisma,
        tenantId,
        apply: args.apply,
        reportPath: args.repair,
        out:
          args.out === './github-repo-identity-report.json'
            ? './github-repo-identity-repair.json'
            : args.out,
      });
      return;
    }

    if (args.rekeyRefs) {
      await runRekeyRefs({
        prisma,
        secrets,
        tenantId,
        apply: args.apply,
        allowPartial: args.allowPartial,
        out: args.out,
      });
      return;
    }

    if (args.rekey) {
      await runRekey({
        prisma,
        secrets,
        tenantId,
        apply: args.apply,
        allowPartial: args.allowPartial,
        out: args.out,
      });
      return;
    }

    // 1. Every repo name this tenant holds GitHub data under.
    const connections = await loadConnections(prisma, tenantId);
    const names = new Set(connections.map((c) => c.repoFullName));
    for (const table of ROW_TABLES) {
      const rows = await prisma.$queryRawUnsafe<{ repoFullName: string }[]>(
        `SELECT DISTINCT "repoFullName" FROM ${table} WHERE "tenantId" = $1`,
        tenantId,
      );
      for (const r of rows) names.add(r.repoFullName);
    }
    const sortedNames = [...names].sort((a, b) => a.localeCompare(b));
    console.log(`  ${sortedNames.length} distinct repo names`);

    // 2-4. Audit log per org, live id per name, and the timeline (shared with --rekey).
    const {
      orgReport,
      unreachableOrgs,
      names: evidence,
    } = await loadNameEvidence({
      prisma,
      secrets,
      tenantId,
      sortedNames,
      connections,
    });
    const plans: RepoPlan[] = evidence.map((e) => ({
      ...e,
      multiGeneration: e.decision.path === 'multi',
      singleId:
        e.decision.path === 'single' || e.decision.path === 'legacy'
          ? generationAt(e.timeline, new Date())
          : null,
      tables: {},
    }));

    // 5. Rows to fill.
    const collisions: Collision[] = [];
    const nullCounts = new Map<string, number>(); // `${table}|${name}`
    for (const table of ROW_TABLES) {
      const rows = await prisma.$queryRawUnsafe<
        { repoFullName: string; n: number }[]
      >(
        `SELECT "repoFullName", count(*)::int AS n FROM ${table}
          WHERE "tenantId" = $1 AND "repoId" IS NULL GROUP BY 1`,
        tenantId,
      );
      for (const r of rows) nullCounts.set(`${table}|${r.repoFullName}`, r.n);
    }
    const connNull = await prisma.$queryRawUnsafe<
      { repoFullName: string; n: number }[]
    >(
      `SELECT COALESCE(config->>'repoFullName', name) AS "repoFullName", count(*)::int AS n
         FROM connections_connection
        WHERE "tenantId" = $1 AND "sourceSystem" = 'github' AND "repoId" IS NULL
        GROUP BY 1`,
      tenantId,
    );
    for (const r of connNull)
      nullCounts.set(`connections_connection|${r.repoFullName}`, r.n);

    // Blocked names are never planned: their rows stay NULL and are listed.
    const blocked = plans
      .filter((p) => p.decision.path === 'blocked')
      .map((p) => ({
        repoFullName: p.repoFullName,
        reason: (p.decision as { reason: string }).reason,
        nullRows: ALL_TABLES.reduce(
          (s, table) => s + (nullCounts.get(`${table}|${p.repoFullName}`) ?? 0),
          0,
        ),
      }));

    for (const plan of plans.filter((p) => p.singleId !== null)) {
      for (const table of ALL_TABLES) {
        const n = nullCounts.get(`${table}|${plan.repoFullName}`) ?? 0;
        if (n === 0) continue;
        plan.tables[table] = { ...emptyPlan(), rowsToFill: n };
      }
    }

    const multi = plans.filter((p) => p.multiGeneration);
    if (multi.length > 0) {
      const multiNames = multi.map((p) => p.repoFullName);
      // Raw events of the multi-generation names only — one scan.
      const raw = await prisma.$queryRawUnsafe<
        {
          repo: string;
          pr: string | null;
          sha: string | null;
          ref: string | null;
          eventType: string;
          collectedAt: Date;
        }[]
      >(
        `SELECT envelope->'externalRefs'->>'repo' AS repo,
                envelope->'externalRefs'->>'pr_number' AS pr,
                envelope->'externalRefs'->>'sha' AS sha,
                envelope->'externalRefs'->>'ref' AS ref,
                "eventType", "collectedAt"
           FROM collectors_raw_event
          WHERE "tenantId" = $1 AND "sourceSystem" = 'github'
            AND envelope->'externalRefs'->>'repo' = ANY($2::text[])`,
        tenantId,
        multiNames,
      );
      const push = (m: Map<string, Date[]>, k: string, d: Date) =>
        m.set(k, [...(m.get(k) ?? []), d]);
      const prEvents = new Map<string, Date[]>(); // repo|pr
      const shaEvents = new Map<string, Date[]>(); // repo|sha
      const branchEvents = new Map<string, Date[]>(); // repo|branch|sha
      for (const r of raw) {
        if (r.pr !== null) push(prEvents, `${r.repo}|${r.pr}`, r.collectedAt);
        if (r.sha !== null) {
          push(shaEvents, `${r.repo}|${r.sha}`, r.collectedAt);
          if (r.eventType === 'code.commit.branch_observed' && r.ref !== null)
            push(branchEvents, `${r.repo}|${r.ref}|${r.sha}`, r.collectedAt);
        }
      }

      for (const plan of multi) {
        const name = plan.repoFullName;
        const t = plan.timeline;
        const record = (
          table: Table,
          key: string,
          placed: { repoId: string; seen: string[]; byRaw: boolean },
        ) => {
          if (placed.seen.length > 1) {
            collisions.push({
              table,
              repoFullName: name,
              key,
              generationsSeen: placed.seen,
              assigned: placed.repoId,
            });
          }
        };

        const prs = await prisma.$queryRawUnsafe<
          {
            id: string;
            externalNumber: string;
            openedAt: Date | null;
            createdAt: Date;
          }[]
        >(
          `SELECT id, "externalNumber", "openedAt", "createdAt" FROM code_pull_request
            WHERE "tenantId" = $1 AND "repoFullName" = $2 AND "repoId" IS NULL`,
          tenantId,
          name,
        );
        const prPlan = emptyPlan();
        const prAssigned = new Map<string, string>();
        for (const pr of prs) {
          const placed = placeByRawEvents(
            t,
            prEvents.get(`${name}|${pr.externalNumber}`),
            pr.openedAt ?? pr.createdAt,
          );
          assign(prPlan, placed.repoId, pr.id);
          if (placed.byRaw) prPlan.byRawEvent++;
          else prPlan.byRowTimestamp++;
          prAssigned.set(pr.externalNumber, placed.repoId);
          record('code_pull_request', `#${pr.externalNumber}`, placed);
        }
        // Rows already filled (by the live collector) still anchor their reviews.
        const filledPrs = await prisma.$queryRawUnsafe<
          { externalNumber: string; repoId: string }[]
        >(
          `SELECT "externalNumber", "repoId" FROM code_pull_request
            WHERE "tenantId" = $1 AND "repoFullName" = $2 AND "repoId" IS NOT NULL`,
          tenantId,
          name,
        );
        for (const pr of filledPrs) {
          if (!prAssigned.has(pr.externalNumber))
            prAssigned.set(pr.externalNumber, pr.repoId);
        }
        if (prPlan.rowsToFill) plan.tables.code_pull_request = prPlan;

        const reviews = await prisma.$queryRawUnsafe<
          { id: string; externalNumber: string; submittedAt: Date }[]
        >(
          `SELECT id, "externalNumber", "submittedAt" FROM code_pr_review
            WHERE "tenantId" = $1 AND "repoFullName" = $2 AND "repoId" IS NULL`,
          tenantId,
          name,
        );
        const reviewPlan = emptyPlan();
        for (const rv of reviews) {
          const followed = prAssigned.get(rv.externalNumber);
          if (followed) {
            assign(reviewPlan, followed, rv.id);
            reviewPlan.byRawEvent++; // placed by its PR
          } else {
            assign(reviewPlan, generationAt(t, rv.submittedAt), rv.id);
            reviewPlan.byRowTimestamp++;
          }
        }
        if (reviewPlan.rowsToFill) plan.tables.code_pr_review = reviewPlan;

        const commits = await prisma.$queryRawUnsafe<
          { id: string; sha: string; authoredAt: Date; createdAt: Date }[]
        >(
          `SELECT id, sha, "authoredAt", "createdAt" FROM code_commit
            WHERE "tenantId" = $1 AND "repoFullName" = $2 AND "repoId" IS NULL`,
          tenantId,
          name,
        );
        const commitPlan = emptyPlan();
        for (const c of commits) {
          const placed = placeByRawEvents(
            t,
            shaEvents.get(`${name}|${c.sha}`),
            c.createdAt,
          );
          assign(commitPlan, placed.repoId, c.id);
          if (placed.byRaw) commitPlan.byRawEvent++;
          else commitPlan.byRowTimestamp++;
          record('code_commit', c.sha, placed);
        }
        if (commitPlan.rowsToFill) plan.tables.code_commit = commitPlan;

        const links = await prisma.$queryRawUnsafe<
          { id: string; branch: string; sha: string; firstSeenAt: Date }[]
        >(
          `SELECT id, branch, sha, "firstSeenAt" FROM code_commit_branch
            WHERE "tenantId" = $1 AND "repoFullName" = $2 AND "repoId" IS NULL`,
          tenantId,
          name,
        );
        const linkPlan = emptyPlan();
        for (const l of links) {
          const placed = placeByRawEvents(
            t,
            branchEvents.get(`${name}|${l.branch}|${l.sha}`) ??
              shaEvents.get(`${name}|${l.sha}`),
            l.firstSeenAt,
          );
          assign(linkPlan, placed.repoId, l.id);
          if (placed.byRaw) linkPlan.byRawEvent++;
          else linkPlan.byRowTimestamp++;
          record('code_commit_branch', `${l.branch}@${l.sha}`, placed);
        }
        if (linkPlan.rowsToFill) plan.tables.code_commit_branch = linkPlan;

        // No raw events of their own: placed by their own timestamp.
        const tips = await prisma.$queryRawUnsafe<
          { id: string; seenAt: Date }[]
        >(
          `SELECT id, "seenAt" FROM collectors_github_ref_tip
            WHERE "tenantId" = $1 AND "repoFullName" = $2 AND "repoId" IS NULL`,
          tenantId,
          name,
        );
        const tipPlan = emptyPlan();
        for (const r of tips) {
          assign(tipPlan, generationAt(t, r.seenAt), r.id);
          tipPlan.byRowTimestamp++;
        }
        if (tipPlan.rowsToFill) plan.tables.collectors_github_ref_tip = tipPlan;

        const ranges = await prisma.$queryRawUnsafe<
          { id: string; createdAt: Date }[]
        >(
          `SELECT id, "createdAt" FROM collectors_github_push_range
            WHERE "tenantId" = $1 AND "repoFullName" = $2 AND "repoId" IS NULL`,
          tenantId,
          name,
        );
        const rangePlan = emptyPlan();
        for (const r of ranges) {
          assign(rangePlan, generationAt(t, r.createdAt), r.id);
          rangePlan.byRowTimestamp++;
        }
        if (rangePlan.rowsToFill)
          plan.tables.collectors_github_push_range = rangePlan;

        // A connection is the repo as it is now: the latest generation.
        const conns = connections.filter((c) => c.repoFullName === name);
        const connPlan = emptyPlan();
        const connIds = await prisma.$queryRawUnsafe<{ id: string }[]>(
          `SELECT id FROM connections_connection
            WHERE "tenantId" = $1 AND "sourceSystem" = 'github' AND "repoId" IS NULL
              AND id = ANY($2::text[])`,
          tenantId,
          conns.map((c) => c.id),
        );
        for (const c of connIds)
          assign(connPlan, generationAt(t, new Date()), c.id);
        if (connPlan.rowsToFill) plan.tables.connections_connection = connPlan;
      }
    }

    // 6. Report.
    const totals: Record<string, number> = {};
    for (const table of ALL_TABLES) totals[table] = 0;
    for (const p of plans)
      for (const [table, tp] of Object.entries(p.tables))
        totals[table] += tp!.rowsToFill;
    const legacy = plans
      .filter((p) => p.decision.path === 'legacy')
      .map((p) => ({
        repoFullName: p.repoFullName,
        lookup: p.current.lookup,
        rows: Object.values(p.tables).reduce((s, tp) => s + tp!.rowsToFill, 0),
      }));
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    const report = {
      tenantId,
      database: db.db,
      generatedAt: new Date().toISOString(),
      mode: args.apply ? 'apply' : 'dry-run',
      allowPartial: args.allowPartial,
      orgs: orgReport,
      unreachableOrgs,
      /** Names with incomplete evidence: never written, left NULL. */
      blocked,
      totals,
      repos: plans.map((p) => ({
        repoFullName: p.repoFullName,
        currentId: p.current.currentId,
        currentLookup: p.current.lookup,
        ...(p.current.canonicalName
          ? { canonicalName: p.current.canonicalName }
          : {}),
        generations: p.timeline.generations.map((g) => ({
          repoId: g.repoId,
          from: iso(g.from),
          until: iso(g.until),
        })),
        decision: p.decision.path,
        ...(p.decision.path === 'blocked'
          ? { blockedReason: p.decision.reason }
          : {}),
        multiGeneration: p.multiGeneration,
        ...(p.singleId ? { assignedRepoId: p.singleId } : {}),
        rowsToFill: Object.fromEntries(
          Object.entries(p.tables).map(([table, tp]) => [
            table,
            p.multiGeneration
              ? {
                  total: tp!.rowsToFill,
                  byRawEvent: tp!.byRawEvent,
                  byRowTimestamp: tp!.byRowTimestamp,
                  byRepoId: Object.fromEntries(
                    [...tp!.assignments].map(([id, rows]) => [id, rows.length]),
                  ),
                }
              : { total: tp!.rowsToFill },
          ]),
        ),
      })),
      collisions,
      legacy,
    };

    console.log('\n  Orgs:');
    for (const o of orgReport)
      console.log(
        `    ${o.org}: ${o.auditRead ? `audit log read, ${o.lifecycleEntries} repo.create/destroy entries` : `NOT READ — ${o.reason}`}`,
      );
    console.log('\n  Rows to fill (repoId IS NULL):');
    for (const [table, n] of Object.entries(totals))
      console.log(`    ${table.padEnd(30)} ${n}`);
    console.log(
      `\n  ${plans.filter((p) => p.decision.path === 'single').length} single-generation names, ${legacy.length} legacy, ${blocked.length} blocked, ${multi.length} multi-generation:`,
    );
    for (const p of multi) {
      console.log(`    ${p.repoFullName}`);
      for (const g of p.timeline.generations)
        console.log(
          `      ${g.repoId.padEnd(12)} ${iso(g.from) ?? '…'} → ${iso(g.until) ?? '…'}`,
        );
      for (const [table, tp] of Object.entries(p.tables))
        console.log(
          `      ${table}: ${[...tp!.assignments].map(([id, rows]) => `${id}=${rows.length}`).join(', ')} (raw-event ${tp!.byRawEvent}, row-timestamp ${tp!.byRowTimestamp})`,
        );
    }
    const resolvedFromAudit = plans.filter(
      (p) => p.current.currentId === null && p.timeline.generations.length > 0,
    );
    if (resolvedFromAudit.length)
      console.log(
        `\n  Resolved from the audit log only (no live repo): ${resolvedFromAudit.map((p) => `${p.repoFullName} → ${p.timeline.generations.map((g) => g.repoId).join(',')}`).join('; ')}`,
      );
    const lookupErrors = plans.filter(
      (p) => p.current.lookup !== 'ok' && p.current.lookup !== 'not_found',
    );
    if (lookupErrors.length)
      console.log(
        `\n  GET /repos failed (not a 404): ${lookupErrors.map((p) => `${p.repoFullName} (${p.current.lookup})`).join(', ')}`,
      );
    const renamed = plans.filter((p) => p.current.canonicalName);
    if (renamed.length)
      console.log(
        `\n  Redirected (renamed on GitHub): ${renamed.map((p) => `${p.repoFullName} → ${p.current.canonicalName}`).join(', ')}`,
      );
    const byTable = new Map<string, number>();
    for (const c of collisions)
      byTable.set(c.table, (byTable.get(c.table) ?? 0) + 1);
    console.log(
      `\n  Collisions: ${collisions.length}${collisions.length ? ` (${[...byTable].map(([t, n]) => `${t} ${n}`).join(', ')})` : ''}`,
    );
    console.log(
      `  Legacy (unresolvable) names: ${legacy.length}${legacy.length ? ` — ${legacy.map((l) => `${l.repoFullName} [${l.lookup}, ${l.rows} rows]`).join(', ')}` : ''}`,
    );

    console.log(
      `  Blocked (incomplete evidence, left NULL): ${blocked.length}${blocked.length ? ` — ${blocked.map((b) => `${b.repoFullName} [${b.reason}, ${b.nullRows} rows]`).join(', ')}` : ''}`,
    );

    const outPath = resolvePath(process.cwd(), args.out);
    writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.log(`\n  Report written to ${outPath}`);

    if (!args.apply) {
      console.log('  Dry run — nothing written. Re-run with --apply to fill.');
      return;
    }

    // A filled row is never revisited, so incomplete evidence refuses the
    // apply unless the operator explicitly accepts skipping those names.
    const incomplete = unreachableOrgs.length > 0 || blocked.length > 0;
    if (incomplete && !args.allowPartial) {
      console.error(
        `\n  REFUSING --apply: ${unreachableOrgs.length} org(s) with an unread audit log, ${blocked.length} blocked name(s). Nothing written. Fix the cause and re-run, or pass --allow-partial to fill everything else and leave those names NULL.`,
      );
      process.exitCode = 1;
      return;
    }

    // 7. Apply: one transaction per name, only NULL rows. Blocked names have
    //    no table plans, so they are skipped.
    const updated: Record<string, number> = {};
    for (const table of ALL_TABLES) updated[table] = 0;
    const namesCompleted: string[] = [];
    let applyError: Error | null = null;
    try {
      for (const plan of plans) {
        const entries = Object.entries(plan.tables) as [AnyTable, TablePlan][];
        if (entries.length === 0) continue;
        await prisma.$transaction(
          async (tx) => {
            for (const [table, tp] of entries) {
              const githubOnly =
                table === 'connections_connection'
                  ? `AND "sourceSystem" = 'github'`
                  : '';
              if (!plan.multiGeneration) {
                const nameColumn =
                  table === 'connections_connection'
                    ? `COALESCE(config->>'repoFullName', name)`
                    : `"repoFullName"`;
                updated[table] += await tx.$executeRawUnsafe(
                  `UPDATE ${table} SET "repoId" = $1
                  WHERE "tenantId" = $2 AND ${nameColumn} = $3
                    AND "repoId" IS NULL ${githubOnly}`,
                  plan.singleId,
                  tenantId,
                  plan.repoFullName,
                );
              } else {
                for (const [repoId, ids] of tp.assignments) {
                  updated[table] += await tx.$executeRawUnsafe(
                    `UPDATE ${table} SET "repoId" = $1
                    WHERE "tenantId" = $2 AND id = ANY($3::text[])
                      AND "repoId" IS NULL ${githubOnly}`,
                    repoId,
                    tenantId,
                    ids,
                  );
                }
              }
            }
          },
          { timeout: 300_000, maxWait: 30_000 },
        );
        namesCompleted.push(plan.repoFullName);
      }
    } catch (err) {
      applyError = err as Error;
      throw err;
    } finally {
      // Transactions commit per name, so a failed run has still written:
      // the one audit row records whatever was applied, and the error.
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
            repoNames: plans.length,
            namesCompleted,
            multiGenerationNames: multi.map((p) => p.repoFullName),
            collisions: collisions.length,
            legacyNames: legacy.map((l) => l.repoFullName),
            allowPartial: args.allowPartial,
            skippedNames: blocked.map((b) => b.repoFullName),
            unreachableOrgs: unreachableOrgs.map((o) => o.org),
            report: outPath,
          },
        },
      });
    }
    console.log('\n  Applied — rows updated:');
    for (const [table, n] of Object.entries(updated))
      console.log(`    ${table.padEnd(30)} ${n}`);
    console.log(`  Audit log: ${AUDIT_ACTION}`);
  } finally {
    await prisma.$disconnect();
  }
  /* eslint-enable no-console */
}

main().catch((error) => {
  console.error((error as Error).message ?? error);
  process.exitCode = 1;
});
