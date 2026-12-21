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
  const out = [
    'Showing the people on the Sprint Health people list who were assigned to, or changed the status of, at least one ticket in the selected projects this sprint.',
  ];
  const { roster } = view;
  if (roster.notInvolved > 0) {
    const one = roster.notInvolved === 1;
    out.push(
      `${roster.notInvolved} ${one ? 'person' : 'people'} on the list had no ticket in the selected projects this sprint, so ${one ? 'is' : 'are'} not shown.`,
    );
  }
  if (roster.gaps > 0) {
    const one = roster.gaps === 1;
    out.push(
      `${roster.gaps} ${one ? 'person' : 'people'} on the list ${one ? 'has' : 'have'} no settled Jira account, so can’t be matched to a ticket and ${one ? 'is' : 'are'} not shown.`,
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
