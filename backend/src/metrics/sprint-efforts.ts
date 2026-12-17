import { istDateKey } from '../common/time';
import { jiraSourceKeyOf } from '../correlation/developer-identity.util';
import { PersonMatchStatus, ResolvedPerson } from './sprint-health-people';

/**
 * Sprint Health → Efforts (ADR-0014): daily Jira check-ins — hours logged —
 * for everyone on Sprint Health's own people list, A–Z (amended 2026-12-02;
 * it was the first ten tracked developers). Since 2026-12-09 every worklog on
 * the window's days counts, whatever item it is on — the sprint sets only the
 * dates.
 *
 * Pure, and kept apart from `SprintHealthDetailService` on purpose: the page is
 * expected to change, and the rules that make it acceptable at all (who may
 * appear, in what order, what is disclosed) should be testable without a
 * database and replaceable without touching the other panels. Who a list
 * entry IS — which Jira accounts its hours come from — is decided by
 * `resolveSprintHealthPeople` before this runs.
 */

export interface EffortRow {
  /** The list entry's id — stable across renames. */
  id: string;
  /** The name as it stands on the list. */
  displayName: string;
  /**
   * `matched`/`pinned` rows carry a series — zeros there are real zeros, the
   * account is known. Every other status is a gap with a `null` series: a
   * row of zeros would assert that someone logged nothing.
   */
  status: PersonMatchStatus;
  /** Seconds logged per day, one entry per `EffortsView.days`. */
  effortSeconds: number[] | null;
}

export interface EffortsView {
  /** IST date keys, ascending. */
  days: string[];
  /** A–Z by the name on the list. Never ordered by any figure. */
  rows: EffortRow[];
  /** The ELAPSED window as IST date keys — its end is `min(sprint end, now)`. */
  sprintFrom: string | null;
  sprintTo: string | null;
  /**
   * The sprint's Jira name — set by `SprintHealthDetailService#efforts`, not
   * by `buildEfforts`. Named in the CSV export (2026-12-08).
   */
  sprintName?: string | null;
  /** `EFFORTS_RULE_TEXT` — displayed with the figures (ADR-0014). */
  rule: string;
  roster: {
    /** Active entries on Sprint Health's people list. */
    listed: number;
    /** Rows on the page, gaps included. */
    shown: number;
    /** Of the shown rows, those no Jira account could be settled for. */
    gaps: number;
    /** Bots, admin exclusions, live Watchlist exclusions. Never named. */
    suppressed: number;
  };
  disclosures: {
    /**
     * Jira items anywhere in the tenant never collected with a complete
     * worklog set — any of them could hold hours on these days that are not
     * counted yet (the backfill fills them).
     */
    itemsWithoutWorklogSnapshot: number;
  };
}

export interface EffortsWorklog {
  authorLogin: string | null;
  authorName: string | null;
  authorEmail: string | null;
  startedAt: Date;
  timeSpentSeconds: number;
}

export interface BuildEffortsInput {
  days: string[];
  sprintFrom: string | null;
  sprintTo: string | null;
  rule: string;
  people: ResolvedPerson[];
  worklogs: EffortsWorklog[];
  itemsWithoutWorklogSnapshot: number;
}

const COUNTED: ReadonlySet<PersonMatchStatus> = new Set(['matched', 'pinned']);

/**
 * Who appears, then what each of them logged.
 *
 * Suppression comes first and is counted, never named — the digest's order.
 * Everyone else on the list is shown, A–Z by the name on the list; a person
 * whose Jira account cannot be settled is shown as a gap, not dropped, so the
 * page never silently shrinks the list an admin wrote.
 */
export function buildEfforts(input: BuildEffortsInput): EffortsView {
  let suppressed = 0;
  const shown: ResolvedPerson[] = [];
  for (const person of input.people) {
    if (person.suppressed) {
      suppressed++;
    } else {
      shown.push(person);
    }
  }
  shown.sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );

  const owner = new Map<string, string>();
  const effort = new Map<string, number[]>();
  for (const person of shown) {
    if (COUNTED.has(person.status)) {
      effort.set(
        person.id,
        input.days.map(() => 0),
      );
      for (const key of person.accountKeys) {
        owner.set(key, person.id);
      }
    }
  }

  const dayIndex = new Map(input.days.map((key, i) => [key, i]));
  for (const w of input.worklogs) {
    const idx = dayIndex.get(istDateKey(w.startedAt));
    if (idx === undefined) {
      continue;
    }
    const key = jiraSourceKeyOf({
      login: w.authorLogin,
      name: w.authorName,
      email: w.authorEmail,
    });
    // A worklog by anyone who is not a shown, settled person on the list
    // credits no row. With every worklog in the tenant in range, that is
    // most of them — so they are not counted as a disclosure either: a
    // listed person whose account cannot be settled is already a gap row.
    const id = key ? owner.get(key) : undefined;
    if (id) {
      effort.get(id)![idx] += w.timeSpentSeconds;
    }
  }

  const rows: EffortRow[] = shown.map((person) => ({
    id: person.id,
    displayName: person.name,
    status: person.status,
    effortSeconds: effort.get(person.id) ?? null,
  }));

  return {
    days: input.days,
    rows,
    sprintFrom: input.sprintFrom,
    sprintTo: input.sprintTo,
    rule: input.rule,
    roster: {
      listed: input.people.length,
      shown: rows.length,
      gaps: rows.filter((row) => row.effortSeconds === null).length,
      suppressed,
    },
    disclosures: {
      itemsWithoutWorklogSnapshot: input.itemsWithoutWorklogSnapshot,
    },
  };
}
