import type { CommitActivityView } from '../useInsights';

/** The states behind "PRs raised", adding up to it: closed means unmerged. */
export function prStateHint({
  prsRaised,
  prsOpen,
  prsMerged,
}: Pick<CommitActivityView, 'prsRaised' | 'prsOpen' | 'prsMerged'>): string {
  const closed = prsRaised - prsOpen - prsMerged;
  return `${prsOpen} open, ${prsMerged} merged${closed > 0 ? `, ${closed} closed` : ''}`;
}
