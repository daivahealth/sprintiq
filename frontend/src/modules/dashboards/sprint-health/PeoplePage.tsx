import { useMemo, useState } from 'react';
import { ApiError } from '../../../lib/api/client';
import {
  Badge,
  Button,
  Card,
  Input,
  ProvenanceNote,
  SegmentedControl,
  Spinner,
} from '../../../components/ui';
import { timeAgo } from '../../../lib/utils';
import { matchLabel } from './efforts-format';
import {
  usePeopleMutations,
  useJiraAccounts,
  useSprintHealthPeople,
  type SprintHealthPerson,
} from './people-api';
import { needsAttention, parseNames, SUPPRESSION_TEXT } from './people-logic';

/**
 * Sprint Health → People (2026-12-02, ADR-0014 amendment). Admin only.
 *
 * Sprint Health's own editable list of people — who Efforts shows. Separate
 * from the digest's tracked developers on purpose: editing one never changes
 * the other.
 *
 * Entries are names, so a pasted column from a resource sheet is the whole
 * add flow. Each name is matched to Jira by the backend (case, spaces and
 * punctuation ignored); a name that matches nobody, or more than one person,
 * shows as a gap on Efforts until an admin pins the right account here.
 */
export function SprintHealthPeoplePage() {
  const people = useSprintHealthPeople();
  const [filter, setFilter] = useState<'all' | 'attention'>('all');
  const items = people.data?.items ?? [];
  const attention = items.filter(needsAttention);
  const rows = filter === 'attention' ? attention : items;

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-[-0.035em] text-fg">
            People
          </h2>
          <p className="max-w-3xl text-sm text-fg-subtle">
            Sprint Health’s own list — the people Efforts shows, A–Z. Separate
            from the digest’s tracked developers: changing one never changes the
            other. Each name is matched to a Jira account by name; pin an
            account where the name alone does not settle it.
          </p>
        </div>
        {people.isFetching && <Spinner />}
      </div>

      <AddPeopleCard />

      {people.isError ? (
        <Card>
          <p className="text-sm text-danger-fg">
            The list could not be loaded.
          </p>
        </Card>
      ) : null}

      {people.data && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <p className="text-sm text-fg-muted">
              <span className="font-semibold text-fg">{items.length}</span>{' '}
              {items.length === 1 ? 'person' : 'people'} on the list
              {attention.length > 0 && (
                <>
                  {' · '}
                  <span className="font-semibold text-warning-fg">
                    {attention.length}
                  </span>{' '}
                  {attention.length === 1 ? 'needs' : 'need'} attention
                </>
              )}
            </p>
            <SegmentedControl
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: `All (${items.length})` },
                {
                  value: 'attention',
                  label: `Needs attention (${attention.length})`,
                },
              ]}
            />
          </div>

          <div className="overflow-x-auto rounded-lg border border-border bg-surface">
            <div className="min-w-[820px]">
              <div className="grid grid-cols-[minmax(220px,1fr)_minmax(320px,1.4fr)_minmax(220px,0.8fr)] border-b-2 border-rule bg-subtle px-4 py-3 text-[10px] font-bold uppercase tracking-[0.12em] text-fg-muted">
                <span>Name on the list</span>
                <span>Jira match</span>
                <span />
              </div>
              {rows.length === 0 ? (
                <p className="px-4 py-6 text-center text-sm text-fg-faint">
                  {items.length === 0
                    ? 'No one on the list yet — paste names above.'
                    : 'Nothing needs attention.'}
                </p>
              ) : (
                rows.map((person) => (
                  <PersonRow key={person.id} person={person} />
                ))
              )}
            </div>
          </div>
          <ProvenanceNote>
            Matched {timeAgo(people.data.computedAt)} against every Jira account
            SprintIQ has seen (assignees and worklog authors).
          </ProvenanceNote>
        </section>
      )}
    </div>
  );
}

function AddPeopleCard() {
  const { add } = usePeopleMutations();
  const [text, setText] = useState('');
  const names = useMemo(() => parseNames(text), [text]);

  return (
    <Card className="space-y-2">
      <label
        htmlFor="sprint-health-people-add"
        className="block text-xs font-medium text-fg-subtle"
      >
        Add people — one name per line (paste a column from a sheet)
      </label>
      <textarea
        id="sprint-health-people-add"
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={4}
        placeholder={'ADARSH NAIK\nAMALJITH THOMAS\n…'}
        className="w-full rounded-sm border border-border-strong bg-surface px-3 py-2 text-sm text-fg outline-none focus:border-brand focus:ring-2 focus:ring-brand/20"
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          size="sm"
          disabled={names.length === 0 || add.isPending}
          onClick={() => add.mutate(names, { onSuccess: () => setText('') })}
        >
          {add.isPending
            ? 'Adding…'
            : `Add ${names.length} ${names.length === 1 ? 'name' : 'names'}`}
        </Button>
        <span className="text-xs text-fg-faint">
          A column header (“Resource Name”) and blank lines are ignored. Names
          already on the list are skipped.
        </span>
      </div>
      {add.isError && (
        <p className="text-xs text-danger-fg">
          {add.error instanceof ApiError
            ? add.error.message
            : 'Could not add these names.'}
        </p>
      )}
      {add.data && (
        <div className="text-xs text-fg-muted">
          Added {add.data.added}
          {add.data.restored > 0 &&
            `, restored ${add.data.restored} removed earlier`}
          {add.data.skipped.length > 0 &&
            `, skipped ${add.data.skipped.length}`}
          .
          {add.data.skipped.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-fg-faint">
              {add.data.skipped.map((s, i) => (
                <li key={`${i}-${s.name}`}>
                  {s.name} — {s.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

function PersonRow({ person }: { person: SprintHealthPerson }) {
  const { update, remove } = usePeopleMutations();
  const [mode, setMode] = useState<'view' | 'rename' | 'pin' | 'remove'>(
    'view',
  );
  const [draft, setDraft] = useState(person.name);
  const match = matchLabel(person.status);
  // Every mode change starts clean: an earlier attempt's error must not
  // linger beside a new one, or after Cancel.
  const go = (next: typeof mode) => {
    update.reset();
    remove.reset();
    setDraft(person.name);
    setMode(next);
  };

  const error =
    (update.isError && update.error) ||
    (remove.isError && remove.error) ||
    null;

  return (
    <div className="grid grid-cols-[minmax(220px,1fr)_minmax(320px,1.4fr)_minmax(220px,0.8fr)] items-start gap-3 border-b border-border-subtle px-4 py-3 last:border-b-0">
      <div className="min-w-0">
        {mode === 'rename' ? (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              update.mutate(
                { id: person.id, name: draft },
                { onSuccess: () => setMode('view') },
              );
            }}
          >
            <Input
              aria-label={`New name for ${person.name}`}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              autoFocus
            />
            <Button
              type="submit"
              size="sm"
              disabled={update.isPending || !draft.trim()}
            >
              Save
            </Button>
          </form>
        ) : (
          <p
            className="truncate text-sm font-medium text-fg"
            title={person.name}
          >
            {person.name}
          </p>
        )}
      </div>

      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={match.tone}>{match.label}</Badge>
          {person.jiraNames.length > 0 && (
            <span className="truncate text-xs text-fg-subtle">
              {person.jiraNames.join(' · ')}
              {person.accountKeys.length > 1 &&
                ` (${person.accountKeys.length} Jira accounts)`}
            </span>
          )}
        </div>
        {person.suppressed && (
          <p className="text-xs text-warning-fg">
            {SUPPRESSION_TEXT[person.suppressed]}
          </p>
        )}
        {match.gap && person.suggestions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-subtle">
            {person.status === 'ambiguous' ? 'Pin one:' : 'Did you mean'}
            {person.suggestions.map((s) => (
              <button
                key={s.accountId}
                type="button"
                disabled={update.isPending}
                onClick={() =>
                  update.mutate({ id: person.id, jiraAccountId: s.accountId })
                }
                className="rounded border border-border-strong px-1.5 py-0.5 text-fg-secondary hover:bg-subtle"
                title={`Pin to Jira account ${s.accountId}`}
              >
                {s.name}
                {person.status === 'ambiguous' && (
                  <span className="text-fg-faint">
                    {' '}
                    · …{s.accountId.slice(-6)}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {mode === 'pin' && (
          <PinPicker
            onPick={(accountId) =>
              update.mutate(
                { id: person.id, jiraAccountId: accountId },
                { onSuccess: () => setMode('view') },
              )
            }
          />
        )}
        {error && (
          <p className="text-xs text-danger-fg">
            {error instanceof ApiError
              ? error.message
              : 'Could not save the change.'}
          </p>
        )}
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        {mode === 'remove' ? (
          <div className="space-y-1.5 text-right">
            <p className="text-xs text-fg-subtle">
              Take {person.name} off Sprint Health’s list? Efforts stops showing
              them.
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => go('view')}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={remove.isPending}
                onClick={() => remove.mutate(person.id)}
              >
                {remove.isPending ? 'Removing…' : 'Confirm'}
              </Button>
            </div>
          </div>
        ) : mode !== 'view' ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => go('view')}
          >
            Cancel
          </Button>
        ) : (
          <>
            <RowAction onClick={() => go('rename')}>Rename</RowAction>
            {person.jiraAccountId ? (
              <RowAction
                disabled={update.isPending}
                onClick={() =>
                  update.mutate({ id: person.id, jiraAccountId: null })
                }
              >
                Unpin
              </RowAction>
            ) : (
              <RowAction onClick={() => go('pin')}>Pin account</RowAction>
            )}
            <RowAction onClick={() => go('remove')}>Remove</RowAction>
          </>
        )}
      </div>
    </div>
  );
}

function RowAction({
  children,
  onClick,
  disabled,
}: {
  children: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </Button>
  );
}

/**
 * Search every Jira account SprintIQ has seen, filtered in the browser. The
 * results render in the row's own flow — not a floating dropdown — because the
 * table scrolls horizontally, and a scroll box clips anything positioned out
 * of it.
 */
function PinPicker({ onPick }: { onPick: (accountId: string) => void }) {
  const accounts = useJiraAccounts(true);
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const all = accounts.data?.accounts ?? [];
  const matches = all.filter(
    (a) => !term || a.name.toLowerCase().includes(term),
  );
  return (
    <div className="space-y-1.5 pt-1">
      <Input
        aria-label="Search Jira accounts"
        placeholder="Search Jira accounts…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        autoFocus
      />
      {accounts.isLoading ? (
        <Spinner />
      ) : matches.length === 0 ? (
        <p className="text-xs text-fg-faint">No matching Jira account.</p>
      ) : (
        <ul className="max-h-48 overflow-y-auto rounded-sm border border-border">
          {matches.slice(0, 50).map((a) => (
            <li key={a.accountId}>
              <button
                type="button"
                onClick={() => onPick(a.accountId)}
                className="flex w-full justify-between gap-3 px-2.5 py-1.5 text-left text-sm text-fg hover:bg-subtle"
              >
                <span className="truncate">{a.name}</span>
                <span className="shrink-0 text-xs text-fg-faint">
                  …{a.accountId.slice(-6)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {matches.length > 50 && (
        <p className="text-xs text-fg-faint">
          Showing 50 of {matches.length} — type to narrow.
        </p>
      )}
    </div>
  );
}
