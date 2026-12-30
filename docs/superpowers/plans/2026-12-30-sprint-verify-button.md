# Sprint Health "Verify" Button Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the Sprint Health → Verification page and put an admin-only "Verify" button under the Code Commit Activity tiles; the run continues in the background and its state survives moving between pages.

**Architecture:** Frontend and docs only. A run is already a row in `metrics_sprint_verification_run`, executed by a worker cron, so nothing the browser does can stop it. The new component reads its state from the existing runs list for the sprint and projects on the board, never from component memory, so leaving, reloading or using another browser shows the same run. The page's results view moves into that component, collapsed until opened.

**Tech Stack:** React 18, TanStack Query 5, Tailwind tokens, vitest (node environment).

**Spec:** the request below, plus [ADR-0017](../../ADR/0017-sprint-metric-verification.md) and [DASHBOARDS.md §4.1.4, §4.1.7](../../features/DASHBOARDS.md).

## Handoff: where things stand (2026-12-30)

- **The request, verbatim:** "yes remove the new page you added and put a verify button in place that will run the verification process in the background and won't be reset when switching between pages". Planned only; **no code has been changed**.
- PR #91 (verification) and PR #93 (productivity rating) are both merged. `origin/main` was `d8ddc32`. Branch from the latest `origin/main`, never from `feat/productivity-median-rating`, which the main checkout is still on.
- A run takes 8–9 minutes: it searches every collected repository for work SprintIQ missed, and GitHub limits the speed. Making it faster is not part of this plan.
- Unknown: whether #91/#93 are deployed on the host. Before #91 is deployed there, migration `20261221100000_sprint_verification_run` must be applied; this plan adds no migration.
- Do not run `github:repo-identity`; that repair is separate work in `C:/dev/sq-repo-identity`.

### Choices made in this plan (the user has not reviewed them)

1. **Results open on the board, under the button.** They need somewhere to live once the page is gone. They stay hidden until the admin presses "View results".
2. **The button never shows the outcome.** It says "Verifying…" or "Last run 5m ago". ADR-0017 needs a fresh decision for a board badge, and the user has not taken one.
3. **Closed sprints lose their way in.** The board offers only ongoing sprints; the page's picker offered closed ones too. After this change a closed sprint can't be verified, nor its past runs read, from the app; the API still allows both. Tell the user this before opening the PR.

## Global Constraints

- Admins only. Other roles see nothing and make **no** request to `/api/dashboards/sprint-health/verifications`.
- No backend behaviour, API or schema change. Every list, view and drill-down stays audit-logged by the server.
- Theme tokens only; no raw Tailwind palette classes (`slate-*`, `emerald-*`).
- `CLAUDE.md` and `AGENTS.md` change together, with identical text.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`; the PR description ends with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`. Follow newer attribution instructions if the session gives any.
- Push and open the PR only after the user agrees.

## File Structure

All frontend paths are under `frontend/src/modules/dashboards/sprint-health/` unless given in full.

| File | Change |
|---|---|
| `verification-format.ts` | Add `verifyControl()`: what the button says for a list of runs |
| `verification-format.test.ts` | Tests for it |
| `verification-api.ts` | Keep the button disabled until the list includes the new run |
| `VerificationPage.tsx` → `SprintVerification.tsx` | Renamed; page shell replaced by the button; results view kept |
| `verification-render.test.ts` | New: rendered states |
| `frontend/src/modules/dashboards/boards.tsx` | Mount it under the tiles |
| `SprintHealthSection.tsx`, `frontend/src/app/router.tsx` | Remove the tab and route |
| `docs/…`, `CLAUDE.md`, `AGENTS.md` | Task 3 |

## Setup

`C:/dev/sq-pr91` is clean, its branch is merged, and it has its own `node_modules`. It is outside OneDrive, which avoids spurious watch restarts.

```bash
git -C C:/dev/sq-pr91 status -sb      # must be clean
git -C C:/dev/sq-pr91 fetch origin
git -C C:/dev/sq-pr91 switch --no-track -c feat/sprint-verify-button origin/main
# Bring this plan along (it is untracked in the main checkout):
cp "docs/superpowers/plans/2026-12-30-sprint-verify-button.md" C:/dev/sq-pr91/docs/superpowers/plans/
```

---

### Task 1: Button state from the runs list

**Files:** Modify `verification-format.ts`, `verification-api.ts`; Test `verification-format.test.ts`

**Interfaces:**
- Consumes: `isActive(run)`, `VerificationRun` from `verification-api.ts`; `timeAgo(iso)` from `lib/utils`.
- Produces: `verifyControl(runs: Pick<VerificationRun, 'status' | 'requestedAt' | 'startedAt' | 'finishedAt'>[]): { label: string; running: boolean; note: string | null }`

- [ ] **Step 1: Write the failing test.** Add `verifyControl` to the existing import from `./verification-format`, then append:

```ts
describe('verifyControl', () => {
  const run = (status: RunStatus) => ({
    status,
    requestedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    startedAt: status === 'queued' ? null : new Date(Date.now() - 5 * 60_000).toISOString(),
    finishedAt: null as string | null,
  });
  const finished = (status: RunStatus) => ({ ...run(status), finishedAt: new Date().toISOString() });

  it('offers a run when there has been none', () => {
    expect(verifyControl([])).toEqual({ label: 'Verify', running: false, note: null });
  });

  it('shows a run in progress from the stored row alone, so a page change cannot reset it', () => {
    const queued = verifyControl([run('queued'), finished('match')]);
    expect(queued).toMatchObject({ label: 'Verifying…', running: true });
    expect(queued.note).toContain('Waiting to start');
    const running = verifyControl([run('running')]);
    expect(running.running).toBe(true);
    expect(running.note).toContain('You can leave this page');
  });

  it('says when the last run was, never how it went', () => {
    const notes = (['match', 'discrepancies', 'incomplete', 'failed'] as RunStatus[]).map(
      (s) => verifyControl([finished(s)]).note,
    );
    expect(new Set(notes).size).toBe(1);
    expect(notes[0]).toMatch(/^Last run /);
  });
});
```

Import the type if the file does not already: `import type { RunStatus } from './verification-api';`

- [ ] **Step 2: Run it.** `cd C:/dev/sq-pr91/frontend && npx vitest run src/modules/dashboards/sprint-health/verification-format.test.ts` — expected: FAIL, `verifyControl is not a function`.

- [ ] **Step 3: Implement.** In `verification-format.ts`, change the header comment's "Verification tab" to "sprint verification", add the imports, and append the function:

```ts
import { timeAgo } from '../../../lib/utils';
import { isActive, type VerificationRun } from './verification-api';

/**
 * What the board's Verify button says. Derived only from the stored runs, so
 * it reads the same after a page change, a reload or in another browser. It
 * never says how a run went: a result on the board needs a new decision
 * (ADR-0017).
 */
export function verifyControl(
  runs: Pick<VerificationRun, 'status' | 'requestedAt' | 'startedAt' | 'finishedAt'>[],
): { label: string; running: boolean; note: string | null } {
  const active = runs.find(isActive);
  if (active) {
    const stage =
      active.status === 'queued'
        ? 'Waiting to start'
        : `Reading Jira and GitHub, started ${timeAgo(active.startedAt ?? active.requestedAt)}`;
    return {
      label: 'Verifying…',
      running: true,
      note: `${stage}. This usually takes 8–10 minutes. You can leave this page.`,
    };
  }
  const last = runs[0];
  return {
    label: 'Verify',
    running: false,
    note: last ? `Last run ${timeAgo(last.finishedAt ?? last.requestedAt)}` : null,
  };
}
```

In `verification-api.ts`, return the refetch from `useStartVerification`, so the mutation stays pending until the queued run is in the list (otherwise the button is briefly clickable again):

```ts
    onSettled: () => queryClient.invalidateQueries({ queryKey: [RUNS_KEY] }),
```

Also change that file's header "Sprint Health → Verification (ADR-0017, admin only)" to "Sprint verification (ADR-0017, admin only)".

- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(sprint-health): derive the Verify button's state from stored runs`

---

### Task 2: Replace the page with the button

**Files:** Rename `VerificationPage.tsx` → `SprintVerification.tsx`; Create `verification-render.test.ts`; Modify `boards.tsx`, `SprintHealthSection.tsx`, `router.tsx`, `commit-activity-help.ts`

**Interfaces:**
- Consumes: `verifyControl` (Task 1), `useVerificationRuns`, `useStartVerification`.
- Produces: `SprintVerification({ sprint: string; projects: string[] })` (admin gate) and `SprintVerificationControls` (same props, no gate; exported for the test).

- [ ] **Step 1: Write the failing test** `verification-render.test.ts` (same static-render approach as `productivity-render.test.ts`):

```ts
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SprintVerification, SprintVerificationControls } from './SprintVerification';
import type { RunStatus, VerificationRun } from './verification-api';

const run = (status: RunStatus): VerificationRun => ({
  id: '01JTEST',
  sprintExternalId: '42',
  projects: ['ACT'],
  status,
  requestedAt: new Date().toISOString(),
  startedAt: new Date().toISOString(),
  finishedAt: null,
  asOf: null,
  definitionVersion: 'v',
  window: null,
  summary: null,
  unverified: null,
  coverage: null,
  error: null,
  itemCounts: {},
  rules: [],
});

function render(component: typeof SprintVerification, runs: VerificationRun[]): string {
  const client = new QueryClient();
  client.setQueryData(['sprint-verification-runs', '42', 'ACT'], { runs });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(component, { sprint: '42', projects: ['ACT'] }),
    ),
  );
}

describe('sprint verification on the board', () => {
  it('draws nothing for a reader who is not an admin', () => {
    // Signed out in this test, so the admin flag is false.
    expect(render(SprintVerification, [run('match')])).toBe('');
  });

  it('offers Verify, and no results, before the first run', () => {
    const html = render(SprintVerificationControls, []);
    expect(html).toContain('Verify');
    expect(html).not.toContain('View results');
  });

  it('shows a run started earlier as in progress and blocks a second one', () => {
    const html = render(SprintVerificationControls, [run('running')]);
    expect(html).toContain('Verifying…');
    expect(html).toContain('disabled=""');
  });

  it('keeps the outcome off the board until results are opened', () => {
    const html = render(SprintVerificationControls, [run('discrepancies')]);
    expect(html).toContain('View results');
    expect(html).not.toContain('Discrepancies');
  });
});
```

- [ ] **Step 2: Run it.** `npx vitest run src/modules/dashboards/sprint-health/verification-render.test.ts` — expected: FAIL, cannot find `./SprintVerification`.

- [ ] **Step 3: Rename and replace the page shell.** Run `git mv VerificationPage.tsx SprintVerification.tsx`. Replace `SprintHealthVerificationPage` and its comment with:

```tsx
/**
 * Verify, under the Board's Code Commit Activity tiles (ADR-0017, admins
 * only): check those tiles against Jira and GitHub, record by record. The run
 * executes on a worker and its state is read from the stored run, so leaving
 * the page neither stops nor resets it. Other roles render nothing and send
 * no request.
 */
export function SprintVerification(props: { sprint: string; projects: string[] }) {
  const isAdmin = useAuthStore((s) => s.user?.roles.includes('admin') ?? false);
  if (!isAdmin) return null;
  // Keyed by scope: another sprint starts closed, with no leftover error.
  return (
    <SprintVerificationControls key={`${props.sprint}:${props.projects.join(',')}`} {...props} />
  );
}

export function SprintVerificationControls({
  sprint,
  projects,
}: {
  sprint: string;
  projects: string[];
}) {
  const runs = useVerificationRuns(sprint, projects);
  const start = useStartVerification();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  const list = runs.data?.runs ?? [];
  const control = verifyControl(list);
  const finished = list.filter((r) => !isActive(r));
  const current = finished.find((r) => r.id === selected) ?? finished[0];
  // A 409 means someone else's run is active; the refreshed list shows it.
  const startFailed =
    start.error && !(start.error instanceof ApiError && start.error.status === 409);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          variant="secondary"
          title="Check these tiles against Jira and GitHub. Admins only; every view is logged."
          disabled={control.running || start.isPending || runs.isLoading}
          onClick={() => start.mutate({ sprint, projects })}
        >
          {start.isPending ? 'Starting…' : control.label}
        </Button>
        {current && (
          <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide results' : 'View results'}
          </Button>
        )}
        <span className="text-xs text-fg-subtle" aria-live="polite">
          {control.note}
        </span>
      </div>
      {startFailed && <p className="text-sm text-danger-fg">The run could not be started.</p>}
      {runs.isError && <ErrorCard error={runs.error} />}
      {open && current && (
        <>
          <RunReport key={current.id} run={current} />
          {finished.length > 1 && (
            <PastRuns runs={finished} selected={current.id} onSelect={setSelected} />
          )}
        </>
      )}
    </div>
  );
}
```

In the same file: delete the `if (isActive(run)) { … }` block at the top of `RunReport` (it now only gets finished runs). Leave `Explained`, `CategoryGroup`, `ItemRow`, `SourceDetail` and `PastRuns` as they are. Fix the imports:
- Remove `useEffect`, `Card`, `FilterBar`, `MultiSelect`, `useScope`, `FreshnessNote`, `useProjects`, `useSprintCatalog`, `LoadingCard`, `SprintPicker`.
- Add `import { useAuthStore } from '../../../lib/stores/auth-store';` and `verifyControl` from `./verification-format`.

- [ ] **Step 4: Mount it.** In `boards.tsx`, import `SprintVerification` from `./sprint-health/SprintVerification` and replace the tiles branch:

```tsx
          {d.commitActivity ? (
            <div className="space-y-3">
              <CommitActivityTiles data={d.commitActivity} />
              {/* Admins only; its own query, so it can't blank the board. */}
              <SprintVerification
                sprint={d.sprint.externalId}
                projects={scope.projects}
              />
            </div>
          ) : (
            <PanelUnavailable label="Commit activity" />
          )}
```

- [ ] **Step 5: Remove the page.** Delete the Verification entry from `TABS` in `SprintHealthSection.tsx`. In `router.tsx`, delete the `SprintHealthVerificationPage` import, the `path="verification"` route, and "— and Verification (ADR-0017, 2026-12-21)" from the comment above it. The old URL then falls through to the `*` route and goes home. In the `commit-activity-help.ts` header, change "on the Verification page" to "in the verification results"; its `COLUMN_HELP` comment stays valid.

- [ ] **Step 6: Check.** From `frontend/`: `npx vitest run`, `npm run typecheck`, `npm run lint`, `npm run build`. Expected: all pass (334 tests existed on the #91 branch; the count is higher on `main`). Then `git grep -n "VerificationPage\|sprint-health/verification'" -- src` returns nothing.

- [ ] **Step 7: Commit** `feat(sprint-health): verify from the board; remove the Verification page`

---

### Task 3: Docs

**Files:** Modify `docs/ADR/0017-sprint-metric-verification.md`, `docs/features/DASHBOARDS.md`, `docs/api/README.md`, `CLAUDE.md`, `AGENTS.md`, and the class comment in `backend/src/modules/dashboards/sprint-verification.controller.ts`

- [ ] **Step 1: ADR-0017.** Append after "Alternatives considered":

```markdown
## Amendment 2026-12-30: started from the board, no separate page

**Decided 2026-12-30:** the Verification page is removed. An admin starts a run with a **Verify** button under the Code Commit Activity tiles, for the sprint and projects on the board, and opens its results in the same place.

- The run is unchanged: a stored row executed on a worker. The button reads its state from that row, so moving between pages, reloading or signing in elsewhere neither stops nor resets it.
- Still admins only. Other roles see no button and send no request. An admin opening the board now lists that sprint's runs, so that view is audit-logged as a list.
- The button says that a run is in progress or when the last one was, never how it went; the outcome appears only after "View results". A result shown on the board itself is still a board badge and still needs the decision taken again.
- The board offers ongoing sprints only, so the app no longer verifies closed sprints or shows their runs. The API still does, and the runs are kept for the same 730 days.
```

- [ ] **Step 2: DASHBOARDS.md.**
  - Boards table, Sprint Health row: replace ", and **Verification** (§4.1.7, 2026-12-21): the commit-activity tiles checked against Jira and GitHub" with ". Admins also get a **Verify** button under the commit-activity tiles (§4.1.7)". Restore the "and" before **People**.
  - §4.1.4: change "which the Verification page (§4.1.7) shares" to "which the verification results (§4.1.7) share".
  - §4.1.7: retitle `### 4.1.7 Sprint Health → Verify (admin only, 2026-12-21; on the board since 2026-12-30)` and replace the "What it is" paragraph with:

```markdown
**What it is.** A record-by-record check of the Code Commit Activity tiles (§4.1.4) against Jira and GitHub ([ADR-0017](../ADR/0017-sprint-metric-verification.md)). A **Verify** button under the tiles, for admins only, queues a run for the sprint and projects on the board; a worker executes it in the background. The button reads "Verifying…" while a run is queued or running and polls every 10 seconds. That state comes from the stored run, so leaving the board, reloading or using another browser neither stops nor resets it. One active run per sprint and scope, whoever started it. **View results** opens the latest finished run below the button, with past runs under it; until then the board shows only when the last run was, never its outcome. The board offers ongoing sprints only, so closed sprints can be verified and read only through the API. There was a separate Verification page until 2026-12-30.
```

  - §4.1.7 "What it does not do": replace "The board shows nothing new." with "Other roles see nothing new on the board."
- [ ] **Step 3: api/README.md §12 #78.** Append to the row's resolution text: "Started from a **Verify** button on the board since 2026-12-30; the separate page was removed and the API is unchanged." §9 needs no change.
- [ ] **Step 4: CLAUDE.md and AGENTS.md.** Append the same text to the end of the ADR-0017 exception in both:

```markdown
 **Amended 2026-12-30 (same ADR):** the separate page is removed; admins start a run with a Verify button under the Sprint Health board's Code Commit Activity tiles and open its results there. Other roles see nothing and send no request, and the button never shows a run's outcome — that is still a board badge and needs the decision taken again.
```

- [ ] **Step 5: Controller comment.** Change "Sprint Health → Verification (ADR-0017)" to "Sprint verification (ADR-0017), started from the Sprint Health board". Comment only.
- [ ] **Step 6: Check.** `git grep -n "Verification page\|Run verification\|sprint-health/verification\b" -- docs CLAUDE.md AGENTS.md` returns only the history sentences written above, this plan, and the unrelated Developer page check.
- [ ] **Step 7: Commit** `docs(adr-0017): verification moves from its own page to the board`

---

### Task 4: Try it in the browser

One stack at a time, on ports 3000 and 5173: see who holds them first and ask before stopping anything you didn't start. The app needs a login; ask the user for one. The local database needs migration `20261221100000_sprint_verification_run`. A full run costs about 1,100 GitHub requests, so one is enough.

- [ ] As admin, on `/sprint-health` with a project picked: the Verification tab is gone and Verify sits under the tiles.
- [ ] Press Verify: it reads "Verifying…" and stays disabled, without flicking back.
- [ ] Go to Efforts, then Velocity, then back to the board: still "Verifying…". Reload the browser: still "Verifying…".
- [ ] Switch to another project, then back: the other scope shows its own state, and this one still shows the run.
- [ ] While away from the board, let the run finish; on return, "Last run … ago" shows and View results opens it. Open one group and one record's Details.
- [ ] As a non-admin: no button, and no `verifications` request in the network tab.
- [ ] Check light and dark themes and a narrow window.
- [ ] Stop only what you started. Report the results to the user, repeat choice 3 (closed sprints), and ask before pushing.
