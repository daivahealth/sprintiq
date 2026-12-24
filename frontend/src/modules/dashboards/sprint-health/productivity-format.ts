import type { ProductivityView } from '../useInsights';

/** What a reader needs to know before trusting a rating, under the panel. */
export function productivityNotes(view: ProductivityView): string[] {
  const notes = [medianNote(view.medianAdditions)];
  if (view.commitsWithUnknownMergeStatus > 0) {
    notes.push(
      `${commits(view.commitsWithUnknownMergeStatus)} could not be checked for being ${view.commitsWithUnknownMergeStatus === 1 ? 'a merge, so its' : 'merges, so their'} lines may be counted twice.`,
    );
  }
  if (view.commitsWithoutLineChanges > 0) {
    notes.push(
      `${commits(view.commitsWithoutLineChanges)} ${view.commitsWithoutLineChanges === 1 ? 'has' : 'have'} no line changes recorded.`,
    );
  }
  return notes;
}

function medianNote(median: number | null): string {
  if (median === null) {
    return 'Nobody is rated: fewer than three developers have commits linked to this sprint.';
  }
  if (median === 0) {
    return 'Nobody is rated: the team median is zero lines added.';
  }
  return `Team median: ${median.toLocaleString('en-US')} lines added.`;
}

function commits(n: number): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'commit' : 'commits'}`;
}
