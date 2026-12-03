import type { SprintHealthPerson } from './people-api';

/**
 * A pasted block → names: one per line, a spreadsheet column pasted as-is.
 * Blank lines go, and so does a column header ("Name", "Resource Name") —
 * copying a column from a sheet brings its header along, and nobody is called
 * "Resource Name". Tabs keep only the first cell, so pasting several columns
 * still reads the names.
 */
export function parseNames(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.split('\t')[0].replace(/\s+/g, ' ').trim())
    .filter((line) => line && !/^(resource\s+)?names?$/i.test(line));
}

/** An entry Efforts cannot show figures for, or does not show at all. */
export function needsAttention(person: SprintHealthPerson): boolean {
  return (
    (person.status !== 'matched' && person.status !== 'pinned') ||
    person.suppressed !== null
  );
}

export const SUPPRESSION_TEXT: Record<
  NonNullable<SprintHealthPerson['suppressed']>,
  string
> = {
  excluded: 'Not shown on Efforts — excluded by an admin identity override.',
  bot: 'Not shown on Efforts — a bot or anonymized account.',
  watchlist: 'Not shown on Efforts while their Watchlist exclusion is live.',
};
