/**
 * The rule the Sprint Health Efforts page is computed from, in the one place
 * every surface that shows those figures reads it (ADR-0014 condition 1 — the
 * rule ships with the attributed figures and is displayed beside them).
 *
 * One constant, like `DIGEST_RULE_TEXT`: two copies of a rule sentence drift.
 */
export const EFFORTS_RULE_TEXT =
  'Hours are every Jira worklog started on the sprint’s days, on any item in any project — whatever sprint it is in, or none; the sprint sets only the dates — by the people on Sprint Health’s people list (matched to Jira by name, or by the account an admin pinned), counted on the day the work was logged as started (IST) — so a past day can change when someone backfills. ' +
  'Worklogs hidden from the collecting account by visibility restrictions are not counted. ' +
  'This is a record of what was logged, not a measure of productivity, and people are listed A–Z, never ranked.';
