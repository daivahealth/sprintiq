import type { CheckInsView } from '../useInsights';

/**
 * The Daily check-ins grid's disclosures as sentences — only the ones that
 * apply. Each is a reason the grid shows fewer people, or fewer status
 * changes, than happened on the page's days.
 */
export function checkInNotes(view: CheckInsView): string[] {
  if (view.population !== 'people_list' || !view.roster) {
    return [];
  }
  const out = ['Showing the people on the Sprint Health people list.'];
  const { roster } = view;
  if (roster.gaps > 0) {
    const one = roster.gaps === 1;
    out.push(
      `${roster.gaps} of ${roster.shown} listed people ${one ? 'has' : 'have'} no settled Jira account, so ${one ? 'that row shows' : 'those rows show'} no counts.`,
    );
  }
  if (roster.suppressed > 0) {
    const one = roster.suppressed === 1;
    out.push(
      `${roster.suppressed} ${one ? 'person' : 'people'} on the list ${one ? 'is' : 'are'} not shown (bots, admin exclusions or Watchlist exclusions).`,
    );
  }
  if (view.transitionsUncounted > 0) {
    const one = view.transitionsUncounted === 1;
    out.push(
      `${view.transitionsUncounted} sub-task status ${one ? 'change' : 'changes'} on these days ${one ? 'was' : 'were'} made by people not shown.`,
    );
  }
  return out;
}
