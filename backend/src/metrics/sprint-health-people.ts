import {
  isAnonymizedAccount,
  isBotDeveloper,
} from '../correlation/developer-identity.util';

/**
 * A person's name → matching key: lower-case letters and digits only, so
 * "ROHAN R VENUGOPAL", "Rohan R Venugopal" and "rohan.r.venugopal" are one key.
 *
 * Deliberately NOT `normalizeIdentityKey`: that one first strips a trailing
 * "_segment" (a GitHub EMU login's enterprise suffix), which on a display name
 * would turn "shivam_k" into "shivam" and hand one person's hours to another.
 */
export function personNameKey(value: string | null | undefined): string {
  return (value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Sprint Health's own list of people (2026-12-02, ADR-0014 amendment): who the
 * admin-only Efforts page shows, matched onto Jira accounts.
 *
 * Pure on purpose, like `sprint-efforts.ts`: who a list entry is decides whose
 * hours appear beside a name, so the matching rules are tested without a
 * database and stated in one place.
 *
 * An entry is a NAME. It matches the Jira account(s) whose display name
 * normalizes to the same key (`personNameKey` — case, spaces and
 * punctuation ignored, so "ROHAN R VENUGOPAL" is "Rohan R Venugopal"), or the
 * one account an admin pinned. Nothing is guessed:
 *
 *  - a name that matches no account is a gap (`unmatched`), with suggestions;
 *  - a name that matches several accounts is a gap (`ambiguous`) UNLESS
 *    identity resolution already says they are one person (every matched
 *    account resolves to the same developer) — one person with two Jira
 *    accounts is common, two people sharing a name is not something a name
 *    can settle;
 *  - two entries claiming the same account are both a gap (`conflict`), so no
 *    worklog is ever counted for two names.
 *
 * Once matched to one developer, every Jira account identity resolution maps
 * to that developer counts — the same rollup every other board uses.
 */

/** A Jira account SprintIQ has seen: an assignee or a worklog author. */
export interface JiraAccount {
  /** `jiraSourceKeyOf` — `login:<accountId>`, or `name:<key>` with no id. */
  key: string;
  /** The Atlassian account id, when the source disclosed one. */
  accountId: string | null;
  /** Every display name the account has been seen under. */
  names: string[];
  /** The canonical developer identity resolution maps it to, if any. */
  developer: string | null;
  /** An admin identity exclusion on the Jira identity itself. */
  excluded: boolean;
}

export interface SprintHealthListEntry {
  id: string;
  name: string;
  nameKey: string;
  jiraAccountId: string | null;
}

export type PersonMatchStatus =
  'matched' | 'pinned' | 'unmatched' | 'ambiguous' | 'conflict' | 'pin_missing';

/** Why a matched person is kept off the page. Counted there, never named. */
export type PersonSuppression = 'excluded' | 'bot' | 'watchlist';

export interface JiraAccountSuggestion {
  accountId: string;
  name: string;
}

export interface ResolvedPerson {
  id: string;
  name: string;
  jiraAccountId: string | null;
  status: PersonMatchStatus;
  /** Account keys whose worklogs count for this entry. Empty unless matched. */
  accountKeys: string[];
  /** Display names of the matched accounts — so an admin can check the match. */
  jiraNames: string[];
  developer: string | null;
  suppressed: PersonSuppression | null;
  /** Accounts an admin might pin — only for an unmatched or ambiguous entry. */
  suggestions: JiraAccountSuggestion[];
}

export interface ResolvePeopleOptions {
  /** Admin identity exclusions, by canonical developer. */
  excludedDevelopers: ReadonlySet<string>;
  /** Live Watchlist exclusions, by canonical developer. */
  watchlistExcluded: ReadonlySet<string>;
}

export const SUGGESTION_LIMIT = 5;

export function resolveSprintHealthPeople(
  entries: SprintHealthListEntry[],
  directory: JiraAccount[],
  options: ResolvePeopleOptions,
): ResolvedPerson[] {
  const byKey = new Map(directory.map((a) => [a.key, a]));
  const byNameKey = new Map<string, JiraAccount[]>();
  const byDeveloper = new Map<string, JiraAccount[]>();
  for (const account of directory) {
    for (const nameKey of new Set(account.names.map(personNameKey))) {
      if (nameKey) {
        push(byNameKey, nameKey, account);
      }
    }
    if (account.developer) {
      push(byDeveloper, account.developer, account);
    }
  }

  const resolved = entries.map((entry): ResolvedPerson => {
    const base: ResolvedPerson = {
      id: entry.id,
      name: entry.name,
      jiraAccountId: entry.jiraAccountId,
      status: 'unmatched',
      accountKeys: [],
      jiraNames: [],
      developer: null,
      suppressed: null,
      suggestions: [],
    };

    let seeds: JiraAccount[];
    let status: PersonMatchStatus;
    if (entry.jiraAccountId) {
      const pinned = byKey.get(`login:${entry.jiraAccountId}`);
      if (!pinned) {
        return { ...base, status: 'pin_missing' };
      }
      seeds = [pinned];
      status = 'pinned';
    } else {
      seeds = byNameKey.get(personNameKey(entry.name)) ?? [];
      if (seeds.length === 0) {
        return {
          ...base,
          suggestions: suggestFor(entry.name, directory),
        };
      }
      status = 'matched';
    }

    const developers = new Set(seeds.map((a) => a.developer));
    if (seeds.length > 1 && (developers.size !== 1 || developers.has(null))) {
      return {
        ...base,
        status: 'ambiguous',
        suggestions: toSuggestions(seeds),
      };
    }

    const developer = seeds[0].developer;
    const accounts = new Map(seeds.map((a) => [a.key, a]));
    if (developer) {
      for (const account of byDeveloper.get(developer) ?? []) {
        accounts.set(account.key, account);
      }
    }

    return {
      ...base,
      status,
      accountKeys: [...accounts.keys()].sort(),
      jiraNames: [
        ...new Set([...accounts.values()].flatMap((a) => a.names)),
      ].sort((a, b) => a.localeCompare(b)),
      developer,
      suppressed: suppressionOf(developer, [...accounts.values()], options),
    };
  });

  // No worklog is counted for two names: an account claimed by two entries
  // makes both a gap until an admin settles it.
  const claims = new Map<string, number>();
  for (const person of resolved) {
    for (const key of person.accountKeys) {
      claims.set(key, (claims.get(key) ?? 0) + 1);
    }
  }
  return resolved.map((person) =>
    person.accountKeys.some((key) => (claims.get(key) ?? 0) > 1)
      ? // A suppression is kept: a suppressed person stays counted, never
        // named, whatever else the list says about their account.
        { ...person, status: 'conflict', accountKeys: [] }
      : person,
  );
}

function suppressionOf(
  developer: string | null,
  accounts: JiraAccount[],
  options: ResolvePeopleOptions,
): PersonSuppression | null {
  if (
    accounts.some((a) => a.excluded) ||
    (developer && options.excludedDevelopers.has(developer))
  ) {
    return 'excluded';
  }
  if (
    developer &&
    (isBotDeveloper(developer) || isAnonymizedAccount(developer))
  ) {
    return 'bot';
  }
  if (developer && options.watchlistExcluded.has(developer)) {
    return 'watchlist';
  }
  return null;
}

/**
 * Accounts an admin might mean, never applied on their own: every significant
 * word (two letters or more) of the shorter name appears in the other — so
 * "SAKTHIMAI" offers "Sakthimai A R" and "MODI.JIGAR" offers "Jigar Modi".
 */
export function suggestFor(
  name: string,
  directory: JiraAccount[],
): JiraAccountSuggestion[] {
  const wanted = wordsOf(name);
  if (wanted.length === 0) {
    return [];
  }
  return toSuggestions(
    directory.filter((account) =>
      account.names.some((candidate) => {
        const words = wordsOf(candidate);
        if (words.length === 0) {
          return false;
        }
        const [short, long] =
          words.length < wanted.length ? [words, wanted] : [wanted, words];
        return short.every((w) => long.includes(w));
      }),
    ),
  );
}

function wordsOf(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
}

function toSuggestions(accounts: JiraAccount[]): JiraAccountSuggestion[] {
  const out = new Map<string, JiraAccountSuggestion>();
  for (const account of accounts) {
    if (account.accountId && !out.has(account.accountId)) {
      out.set(account.accountId, {
        accountId: account.accountId,
        name: account.names[0] ?? account.accountId,
      });
    }
  }
  return [...out.values()]
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.accountId.localeCompare(b.accountId),
    )
    .slice(0, SUGGESTION_LIMIT);
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
}

const SETTLED_STATUSES: ReadonlySet<PersonMatchStatus> = new Set([
  'matched',
  'pinned',
]);

/** Whether an entry's Jira match is settled — the only entries that own anything. */
export const isSettledPerson = (person: ResolvedPerson): boolean =>
  SETTLED_STATUSES.has(person.status);

/**
 * Who on the list can own a Jira account or a developer, for every panel that
 * scopes to the list (Daily check-ins, Code Commit Activity): settled,
 * unsuppressed entries only. Suppressed entries are counted, never named;
 * entries with no settled match are gaps.
 */
export function listMembership(people: ResolvedPerson[]): {
  byAccount: Map<string, ResolvedPerson>;
  byDeveloper: Map<string, ResolvedPerson>;
  /** Unsuppressed entries with a settled match. */
  settled: ResolvedPerson[];
  /** Unsuppressed entries with no settled match. */
  gaps: ResolvedPerson[];
  suppressed: number;
} {
  const byAccount = new Map<string, ResolvedPerson>();
  const byDeveloper = new Map<string, ResolvedPerson>();
  const settled: ResolvedPerson[] = [];
  const gaps: ResolvedPerson[] = [];
  let suppressed = 0;
  for (const person of people) {
    if (person.suppressed) {
      suppressed++;
      continue;
    }
    if (!isSettledPerson(person)) {
      gaps.push(person);
      continue;
    }
    settled.push(person);
    for (const key of person.accountKeys) {
      byAccount.set(key, person);
    }
    if (person.developer) {
      byDeveloper.set(person.developer, person);
    }
  }
  return { byAccount, byDeveloper, settled, gaps, suppressed };
}
