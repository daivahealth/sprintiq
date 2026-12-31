/**
 * The Quality check panel's rule, shown with its figures so a reader can see
 * what each number counts (METRICS.md `sprint_quality_check`).
 */
export const QUALITY_RULE_TEXT =
  'Stories released: this sprint’s stories whose Jira version was released ' +
  'during the sprint, including any later rolled back or reopened. Rolled ' +
  'back / reopened: released stories that moved out of a done status during ' +
  'the sprint. Bugs logged: every bug created in the selected projects ' +
  'during the sprint, whether or not it was added to the sprint.';

export interface QualitySummaryView {
  /** Gross: a story later rolled back or reopened is still counted. */
  storiesReleased: number;
  /** Of `storiesReleased`, those that left a done status in the sprint. */
  rolledBack: number;
  /** Null when nothing was released. */
  rolledBackPct: number | null;
  /**
   * Stories in a version Jira marks released but gives no date for. They
   * cannot be placed in a sprint, so they are reported rather than counted.
   */
  storiesInUndatedReleases: number;
  bugsByPriority: { priority: string; count: number }[];
  bugsLogged: number;
  /** Highest-priority bugs logged in the sprint and not yet done. */
  highestOpen: number;
  /** Null when nothing was released. */
  bugsPerStoryReleased: number | null;
  rule: string;
}
