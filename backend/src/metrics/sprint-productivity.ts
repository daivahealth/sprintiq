/**
 * The Sprint Health productivity table's rating (METRICS.md
 * `sprint_productivity_grade`, ADR-0017).
 *
 * Since 2026-12-24 the rating is cut from lines added against the team median.
 * That replaced a composite of tickets, PRs and reviews, and with it the
 * 2026-09-07 condition that the grade is never read from LOC. It covers this
 * one table; LOC feeds no other grade or ordering of people.
 */
export type ProductivityGrade = 'high' | 'medium' | 'low';

export interface ProductivityRow {
  /** Canonical developer id — the identity commits and PRs attribute to. */
  developer: string;
  displayName: string;
  additions: number;
  deletions: number;
  ticketsWorked: number;
  commits: number;
  prsRaised: number;
  prsReviewed: number;
  /** `null` when there is nothing to rate: no counted commits, or no median. */
  grade: ProductivityGrade | null;
}

export interface ProductivityView {
  /** A–Z by display name — never ordered by a figure. */
  rows: ProductivityRow[];
  /** Figures only: the cards never say whose they are. */
  highest: { additions: number } | null;
  lowest: { additions: number } | null;
  /** Median lines added across developers with a counted commit. */
  medianAdditions: number | null;
  gradeRule: string;
  /** Counted commits not known to be merges or not; a merge inflates LOC. */
  commitsWithUnknownMergeStatus: number;
  /** Counted commits with no line changes recorded. */
  commitsWithoutLineChanges: number;
}

const HIGH_FROM = 1.25;
const MEDIUM_FROM = 0.4;

/** Fewer committers than this is not a team to take a median of. */
export const MIN_COMMITTERS_TO_RATE = 3;

/** Ships with the table and is displayed under it: a rated person can check it. */
export const PRODUCTIVITY_RULE_TEXT =
  `Rating = lines added ÷ the team median: high at ${HIGH_FROM} or more, medium from ${MEDIUM_FROM} to ${HIGH_FROM}, low below ${MEDIUM_FROM}. ` +
  'The median is taken over developers with at least one commit linked to this sprint’s tickets; anyone without one is not rated, and nobody is rated when there are fewer than three. ' +
  'Merge commits and bots are not counted. Lockfiles and generated files are still counted, so one dependency update can raise a rating. ' +
  'Lines of code ignore reviewing, refactoring and design work: read them beside tickets, commits and PRs, and do not use them for appraisal.';

export function median(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** `null` without a positive median: there is nothing to compare against. */
export function rateAgainstMedian(
  additions: number,
  teamMedian: number | null,
): ProductivityGrade | null {
  if (!teamMedian) {
    return null;
  }
  const ratio = additions / teamMedian;
  if (ratio >= HIGH_FROM) {
    return 'high';
  }
  return ratio >= MEDIUM_FROM ? 'medium' : 'low';
}
