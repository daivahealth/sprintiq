import type { CommitActivityRoster, CommitActivityView, SprintCommitLinkage } from '../useInsights';
import { ASSIGNED_MEANING, metricHelp } from './commit-activity-help';
import { Tip } from './metal';
import { SectionTitle, Tile as Stat } from './parts';

/**
 * Sprint Health §Commit activity — five tiles over the sprint's own window
 * and the GitHub work linked to its tickets
 * (`sprint-health-detail.service.ts#commitActivity`).
 *
 * Two nulls get the same discipline as everywhere else on these boards:
 * `avgHoursToFirstReview === null` renders `—`, never `0h` — a sprint where
 * nothing has been reviewed yet has no average, and `0h` would claim the
 * opposite ("reviewed instantly"). `commitsPerDay`/`reviewedPct` follow the
 * same rule inside `Stat`'s optional `hint`.
 */
export function CommitActivityTiles({ data }: { data: CommitActivityView }) {
  return (
    <section>
      <SectionTitle title="Code commit activity" echo="project level" />
      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-5">
        <Stat
          label="Developers who committed"
          help={`${metricHelp('committers', data.population)} “Assigned” is ${ASSIGNED_MEANING}`}
          value={data.committers}
          hint={`of ${data.assignees} assigned to sprint${
            data.population === 'people_list' ? ' · People list' : ''
          }`}
        />
        <Stat
          label="Commits this sprint"
          help={metricHelp('commits')}
          value={data.commits}
          hint={[
            data.commitsPerDay === null ? null : `${data.commitsPerDay}/day avg`,
            // Merges are out of the count (METRICS.md §0); say how many.
            data.mergeCommitsExcluded ? `${plural(data.mergeCommitsExcluded, 'merge commit')} not counted` : null,
          ]
            .filter(Boolean)
            .join(' · ') || undefined}
        />
        <Stat label="PRs raised" help={metricHelp('prsRaised')} value={data.prsRaised}
          hint={[
            `${data.prsOpen} open`,
            `${data.prsMerged} merged`,
            data.prsClosed ? `${data.prsClosed} closed without merging` : null,
          ]
            .filter(Boolean)
            .join(', ')} />
        <Stat label="PRs reviewed" help={metricHelp('prsReviewed')} value={data.prsReviewed}
          hint={data.reviewedPct === null ? undefined : `${data.reviewedPct}% of raised PRs`} />
        <Stat
          label="Avg time to first review"
          help={metricHelp('firstReview')}
          value={data.avgHoursToFirstReview === null ? '—' : `${data.avgHoursToFirstReview}h`}
          hint={data.prsWaitingOver24h > 0 ? `${plural(data.prsWaitingOver24h, 'open PR')} waiting >24h` : undefined}
          // Amber only when something is actually waiting — the average
          // alone doesn't say whether anyone is blocked right now.
          valueClassName={data.prsWaitingOver24h > 0 ? 'text-warning-fg' : undefined}
        />
      </div>

      {/* The scope judgement behind every number above — invisible otherwise. */}
      {data.linkage && <LinkageNote linkage={data.linkage} />}
      {data.roster && <RosterNote roster={data.roster} carried={data.carriedOverAssigned ?? 0} />}
    </section>
  );
}

/**
 * The People list decides who the two people counts cover (ADR-0014
 * amendment 2026-12-21). Counts only — nobody is named here.
 */
function RosterNote({ roster, carried }: { roster: CommitActivityRoster; carried: number }) {
  const detail = [
    `Assigned means the assignees of this sprint's Sub-tasks and Bugs${
      carried > 0 ? `, including ${plural(carried, 'carried-over issue')} open during the sprint` : ''
    }.`,
    roster.gaps > 0 ? `${plural(roster.gaps, 'entry', 'entries')} could not be matched to a Jira account and are not counted.` : null,
    roster.suppressed > 0 ? `${roster.suppressed} excluded or automated ${roster.suppressed === 1 ? 'entry is' : 'entries are'} left out.` : null,
    roster.withoutGithub > 0 ? `${roster.withoutGithub} listed ${roster.withoutGithub === 1 ? 'person has' : 'people have'} no GitHub identity, so no commit can be theirs.` : null,
    roster.committersOffList > 0 || roster.assigneesOffList > 0
      ? `Not on the list, so not counted: ${plural(roster.committersOffList, 'committer')} and ${plural(roster.assigneesOffList, 'assignee')}.`
      : null,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <p className="mt-1 text-xs text-fg-faint">
      <Tip content={detail}>
        <span tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-2">
          People counts cover the {plural(roster.counted, 'person', 'people')} on Sprint Health&apos;s People list
        </span>
      </Tip>
      .
    </p>
  );
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/**
 * Git has no sprint field, so the tiles count only commits that name one of
 * the sprint's tickets — and say how much of the window that leaves out, so a
 * low count reads as "unlinked work" rather than "no work".
 *
 * Kept to one quiet line (the mockup has none; CLAUDE.md requires linkage
 * coverage to be surfaced): the coverage figure stays visible, the breakdown
 * of what was left out sits in the tooltip, and the truncation warning — the
 * one fact that changes how to read the tiles — is never hidden.
 */
function LinkageNote({ linkage }: { linkage: SprintCommitLinkage }) {
  const detail = [
    'A commit is linked by the ticket in its branch name; only when the branch names no ticket, by its message.',
    linkage.linkedViaMessage
      ? `${linkage.linkedViaMessage} linked through the message because the branch named no ticket.`
      : null,
    linkage.setAsideByBranch
      ? `${plural(linkage.setAsideByBranch, 'commit')} name a sprint ticket in the message but another ticket in the branch, so they are not counted.`
      : null,
    'PRs are every PR opened in the sprint whose title or branch names one of these tickets; any review counts.',
    `In the same dates, ${plural(linkage.otherTicketCommits, 'commit')} name other tickets in this project, and ${linkage.noTicketCommits} across every repository name no ticket Jira knows, so they can't be placed in any project.`,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <p className="mt-2 text-xs text-fg-faint">
      <Tip content={detail}>
        <span tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-2">
          Linked to this sprint&apos;s {plural(linkage.sprintTickets, 'ticket')}:{' '}
          {plural(linkage.linkedCommits, 'commit')}
          {linkage.reposTouched.length > 0 &&
            ` across ${plural(linkage.reposTouched.length, 'repo')}`}
        </span>
      </Tip>
      {linkage.truncated &&
        ' — the commit read hit its row limit, so these counts are a floor'}
      .
    </p>
  );
}
