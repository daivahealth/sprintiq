import { Fragment, useEffect, useMemo, useState } from 'react';
import { DeveloperIdentitiesPanel } from './DeveloperIdentitiesPanel';
import { GithubOrganizationsPanel } from './GithubOrganizationsPanel';
import { WeeklyCommitReportPanel } from './WeeklyCommitReportPanel';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../lib/api/client';
import type {
  ConfigurationCatalogResponse,
  ConfigurationField,
  ConfigurationNamespace,
  ConfigurationSection,
  TenantConfiguration,
  UpsertConfigurationPayload,
} from '../../lib/api/types';
import { Badge, Button, Card, Field, Input, Spinner } from '../../components/ui';
import { timeAgo } from '../../lib/utils';
import { withoutOrgOnlyFields } from './github-organizations-logic';

type Draft = Record<string, string | boolean>;
type ConfigStatus = 'active' | 'disabled';

interface SavedState {
  draft: Draft;
  status: ConfigStatus;
  updatedAt?: string;
}

function useConfigurationCatalog() {
  return useQuery({
    queryKey: ['admin', 'configurations', 'catalog'],
    queryFn: () =>
      api.get<ConfigurationCatalogResponse>(
        '/api/admin/configurations/catalog',
      ),
    // The per-organisation history settings belong to added organisations'
    // cards only; the first organisation's form stays as it was.
    select: withoutOrgOnlyFields,
    staleTime: 10 * 60_000,
  });
}

function useTenantConfigurations() {
  return useQuery({
    queryKey: ['admin', 'configurations'],
    queryFn: () =>
      api.get<{ configurations: TenantConfiguration[] }>(
        '/api/admin/configurations',
      ),
  });
}

export function AdminConfigurationsPage() {
  const queryClient = useQueryClient();
  const catalog = useConfigurationCatalog();
  const configs = useTenantConfigurations();
  const [active, setActive] = useState<string>('github');

  // `drafts`/`statusDrafts` are user-owned once seeded: only Reset or an
  // explicit reload overwrites them. Never rebuild them wholesale from a
  // refetch — that was the root cause of unsaved edits in one section being
  // wiped out by saving a different section.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [statusDrafts, setStatusDrafts] = useState<Record<string, ConfigStatus>>({});
  const [savedSnapshots, setSavedSnapshots] = useState<Record<string, SavedState>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, Record<string, string>>>({});
  const [saveErrors, setSaveErrors] = useState<Record<string, ApiError | undefined>>({});
  // Secret VALUES (as opposed to ref names, which live in `drafts`) — never
  // seeded from the server, since it never echoes them back. Cleared after a
  // successful save, since the value is now stored server-side.
  const [secretValueDrafts, setSecretValueDrafts] = useState<Record<string, Record<string, string>>>({});
  // Field keys marked to have their stored value deleted on next save.
  const [secretsToClear, setSecretsToClear] = useState<Record<string, Set<string>>>({});

  const sections = catalog.data?.sections ?? [];
  const byNamespace = useMemo(() => {
    const map = new Map<string, TenantConfiguration>();
    for (const config of configs.data?.configurations ?? []) {
      if (config.key === 'default') {
        map.set(config.namespace, config);
      }
    }
    return map;
  }, [configs.data?.configurations]);

  useEffect(() => {
    if (!catalog.data || !configs.data) {
      return;
    }
    setSavedSnapshots(() => {
      const next: Record<string, SavedState> = {};
      for (const section of catalog.data.sections) {
        const stored = byNamespace.get(section.namespace);
        next[section.namespace] = {
          draft: buildDraft(section.fields, stored),
          status: (stored?.status as ConfigStatus) ?? 'active',
          updatedAt: stored?.updatedAt,
        };
      }
      return next;
    });
    setDrafts((current) => {
      const next = { ...current };
      for (const section of catalog.data.sections) {
        if (next[section.namespace] === undefined) {
          const stored = byNamespace.get(section.namespace);
          next[section.namespace] = buildDraft(section.fields, stored);
        }
      }
      return next;
    });
    setStatusDrafts((current) => {
      const next = { ...current };
      for (const section of catalog.data.sections) {
        if (next[section.namespace] === undefined) {
          const stored = byNamespace.get(section.namespace);
          next[section.namespace] = (stored?.status as ConfigStatus) ?? 'active';
        }
      }
      return next;
    });
  }, [byNamespace, catalog.data, configs.data]);

  const isDirty = (namespace: string) => {
    const draft = drafts[namespace];
    const saved = savedSnapshots[namespace];
    const status = statusDrafts[namespace];
    if (!draft || !saved || !status) {
      return false;
    }
    const hasPendingSecretValue = Object.values(secretValueDrafts[namespace] ?? {}).some(
      (v) => v.trim() !== '',
    );
    const hasPendingClear = (secretsToClear[namespace]?.size ?? 0) > 0;
    return (
      status !== saved.status ||
      JSON.stringify(draft) !== JSON.stringify(saved.draft) ||
      hasPendingSecretValue ||
      hasPendingClear
    );
  };

  const anyDirty = sections.some((section) => isDirty(section.namespace));

  useEffect(() => {
    if (!anyDirty) {
      return;
    }
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [anyDirty]);

  const save = useMutation({
    mutationFn: (namespace: string) => {
      const section = sections.find((s) => s.namespace === namespace);
      if (!section) {
        throw new Error(`Unknown configuration section "${namespace}".`);
      }
      const payload = buildPayload(
        section,
        drafts[namespace] ?? {},
        statusDrafts[namespace] ?? 'active',
        savedSnapshots[namespace]?.updatedAt,
        secretValueDrafts[namespace] ?? {},
        Array.from(secretsToClear[namespace] ?? []),
      );
      return api.put<TenantConfiguration>('/api/admin/configurations', payload);
    },
    onSuccess: (saved, namespace) => {
      const section = sections.find((s) => s.namespace === namespace);
      queryClient.setQueryData<{ configurations: TenantConfiguration[] }>(
        ['admin', 'configurations'],
        (old) => {
          const list = old?.configurations ?? [];
          const idx = list.findIndex(
            (c) => c.namespace === saved.namespace && c.key === saved.key,
          );
          const nextList =
            idx >= 0
              ? [...list.slice(0, idx), saved, ...list.slice(idx + 1)]
              : [...list, saved];
          return { configurations: nextList };
        },
      );
      if (section) {
        setSavedSnapshots((current) => ({
          ...current,
          [namespace]: {
            draft: buildDraft(section.fields, saved),
            status: saved.status,
            updatedAt: saved.updatedAt,
          },
        }));
      }
      // Values are now stored server-side — never keep them in browser memory.
      setSecretValueDrafts((current) => ({ ...current, [namespace]: {} }));
      setSecretsToClear((current) => ({ ...current, [namespace]: new Set() }));
      setFieldErrors((current) => ({ ...current, [namespace]: {} }));
      setSaveErrors((current) => ({ ...current, [namespace]: undefined }));
    },
    onError: (error, namespace) => {
      setSaveErrors((current) => ({
        ...current,
        [namespace]: error instanceof ApiError ? error : undefined,
      }));
    },
  });

  /**
   * Register a Connection for every repo in the configured org.
   *
   * The saved configuration only ever creates ONE connection —
   * `${organization}/${defaultRepo}` — but the "Organization" field reads as
   * though the whole org is being collected, and the connection summary then
   * says "Collecting". An admin has no way to tell that 1 of N repos is in
   * scope. This is the action that makes the field mean what it looks like.
   */
  const syncOrg = useMutation({
    mutationFn: () =>
      api.post<{
        reposFound: number;
        created: number;
        updated: number;
        skipped: number;
        rateLimited: boolean;
      }>('/api/admin/configurations/github/sync-org', {}),
    onSuccess: () => {
      // The new connections change what the config screen reports as linked.
      void queryClient.invalidateQueries({
        queryKey: ['admin', 'configurations'],
      });
    },
  });

  /**
   * Re-open collection history for EVERY connection of a source — the only
   * action that reaches the org-synced per-repo connections, which the saved
   * configuration (one connection) and the org sync ("never reset progress")
   * both deliberately leave alone. Additive: the backend only ever widens the
   * floor and deletes nothing; already-collected records upsert in place.
   */
  const [rebackfillMonths, setRebackfillMonths] = useState<
    Record<string, string>
  >({});
  const rebackfill = useMutation({
    mutationFn: ({ source, months }: { source: string; months: number }) =>
      api.post<{
        source: string;
        since: string;
        months: number;
        connectionsReopened: number;
        connectionsAlreadyDeeper: number;
        note: string;
      }>(`/api/admin/configurations/${source}/rebackfill`, { months }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['admin', 'configurations'],
      });
    },
  });

  const selected = sections.find((section) => section.namespace === active);
  const loading = catalog.isLoading || configs.isLoading;

  const updateDraft = (
    section: ConfigurationSection,
    field: ConfigurationField,
    value: string | boolean,
  ) => {
    setDrafts((current) => ({
      ...current,
      [section.namespace]: {
        ...(current[section.namespace] ?? {}),
        [field.key]: value,
      },
    }));
  };

  const handleSave = (section: ConfigurationSection) => {
    if (!catalog.data) {
      return;
    }
    const errors = computeFieldErrors(
      section,
      drafts[section.namespace] ?? {},
      statusDrafts[section.namespace] ?? 'active',
      new RegExp(catalog.data.secretRefPattern),
      secretValueDrafts[section.namespace] ?? {},
    );
    setFieldErrors((current) => ({ ...current, [section.namespace]: errors }));
    if (Object.keys(errors).length > 0) {
      return;
    }
    save.mutate(section.namespace);
  };

  const updateSecretValueDraft = (
    section: ConfigurationSection,
    field: ConfigurationField,
    value: string,
  ) => {
    setSecretValueDrafts((current) => ({
      ...current,
      [section.namespace]: { ...(current[section.namespace] ?? {}), [field.key]: value },
    }));
    // Typing a new value supersedes any pending "clear" for the same field.
    setSecretsToClear((current) => {
      const next = new Set(current[section.namespace] ?? []);
      next.delete(field.key);
      return { ...current, [section.namespace]: next };
    });
  };

  const markSecretForClear = (section: ConfigurationSection, field: ConfigurationField) => {
    setSecretsToClear((current) => {
      const next = new Set(current[section.namespace] ?? []);
      next.add(field.key);
      return { ...current, [section.namespace]: next };
    });
    setSecretValueDrafts((current) => {
      const next = { ...(current[section.namespace] ?? {}) };
      delete next[field.key];
      return { ...current, [section.namespace]: next };
    });
  };

  const handleReset = (section: ConfigurationSection) => {
    const saved = savedSnapshots[section.namespace];
    if (!saved) {
      return;
    }
    setDrafts((current) => ({ ...current, [section.namespace]: { ...saved.draft } }));
    setStatusDrafts((current) => ({ ...current, [section.namespace]: saved.status }));
    setSecretValueDrafts((current) => ({ ...current, [section.namespace]: {} }));
    setSecretsToClear((current) => ({ ...current, [section.namespace]: new Set() }));
    setFieldErrors((current) => ({ ...current, [section.namespace]: {} }));
    setSaveErrors((current) => ({ ...current, [section.namespace]: undefined }));
  };

  const handleReloadLatest = async (section: ConfigurationSection) => {
    const result = await configs.refetch();
    const fresh = (result.data?.configurations ?? []).find(
      (c) => c.namespace === section.namespace && c.key === 'default',
    );
    const newDraft = buildDraft(section.fields, fresh);
    const status: ConfigStatus = (fresh?.status as ConfigStatus) ?? 'active';
    setDrafts((current) => ({ ...current, [section.namespace]: newDraft }));
    setStatusDrafts((current) => ({ ...current, [section.namespace]: status }));
    setSavedSnapshots((current) => ({
      ...current,
      [section.namespace]: { draft: newDraft, status, updatedAt: fresh?.updatedAt },
    }));
    setSecretValueDrafts((current) => ({ ...current, [section.namespace]: {} }));
    setSecretsToClear((current) => ({ ...current, [section.namespace]: new Set() }));
    setFieldErrors((current) => ({ ...current, [section.namespace]: {} }));
    setSaveErrors((current) => ({ ...current, [section.namespace]: undefined }));
  };

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold tracking-[-0.035em] text-fg">
            Configuration
          </h2>
          <p className="mt-1 text-sm text-fg-subtle">
            Tenant-scoped integration, AI, metric, and policy settings
          </p>
        </div>
        {loading && <Spinner />}
      </div>

      {catalog.isError || configs.isError ? (
        <Card>
          <p className="text-sm text-danger-fg">
            Configuration data could not be loaded.
          </p>
        </Card>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[240px_minmax(0,1fr)]">
        <div className="space-y-1">
          {sections.map((section) => {
            const stored = byNamespace.get(section.namespace);
            const selectedSection = section.namespace === active;
            const dirty = isDirty(section.namespace);
            return (
              <button
                key={section.namespace}
                type="button"
                onClick={() => setActive(section.namespace)}
                className={
                  selectedSection
                    ? 'flex w-full items-center justify-between rounded-md bg-brand-fg px-3 py-2 text-left text-sm font-medium text-brand-muted'
                    : 'flex w-full items-center justify-between rounded-md px-3 py-2 text-left text-sm font-medium text-fg-muted hover:bg-muted'
                }
              >
                <span className="flex items-center gap-2">
                  {section.label}
                  {dirty ? (
                    <span
                      title="Unsaved changes"
                      className="h-1.5 w-1.5 shrink-0 rounded-none bg-warning"
                    />
                  ) : null}
                </span>
                {stored ? (
                  <Badge tone={stored.status === 'active' ? 'good' : 'neutral'}>
                    {stored.status}
                  </Badge>
                ) : null}
              </button>
            );
          })}
        </div>

        {selected ? (
          <Card className="space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-semibold text-fg">
                  {selected.label}
                </h3>
                <p className="mt-1 text-sm text-fg-subtle">
                  {selected.description}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {byNamespace.get(selected.namespace) ? (
                  <Badge tone="good">Configured</Badge>
                ) : (
                  <Badge>Not configured</Badge>
                )}
                <label className="flex items-center gap-2 rounded-md border border-border px-2 py-1 text-xs font-medium text-fg-muted">
                  <input
                    type="checkbox"
                    checked={(statusDrafts[selected.namespace] ?? 'active') === 'active'}
                    onChange={(event) =>
                      setStatusDrafts((current) => ({
                        ...current,
                        [selected.namespace]: event.target.checked ? 'active' : 'disabled',
                      }))
                    }
                    className="h-3.5 w-3.5 rounded border-border-strong"
                  />
                  Enabled
                </label>
              </div>
            </div>

            <ConnectionLinkageNotice
              namespace={selected.namespace}
              connection={byNamespace.get(selected.namespace)?.connection ?? null}
            />

            <div className="grid gap-4 md:grid-cols-2">
              {selected.fields.map((field) => {
                const value = drafts[selected.namespace]?.[field.key];
                const error = fieldErrors[selected.namespace]?.[field.key];
                if (field.kind === 'boolean') {
                  return (
                    <Fragment key={field.key}>
                      <label className="flex min-h-[42px] items-center gap-3 rounded-md border border-border px-3 py-2">
                        <input
                          type="checkbox"
                          checked={Boolean(value)}
                          onChange={(event) =>
                            updateDraft(selected, field, event.target.checked)
                          }
                          className="h-4 w-4 rounded border-border-strong"
                        />
                        <span className="text-sm font-medium text-fg-secondary">
                          {field.label}
                        </span>
                      </label>
                      {field.helper ? (
                        <p className="mt-2 text-xs text-fg-faint">{field.helper}</p>
                      ) : null}
                    </Fragment>
                  );
                }
                const isSecretRef = field.kind === 'secret-ref';
                const secretValueDraft = secretValueDrafts[selected.namespace]?.[field.key] ?? '';
                const isMarkedForClear =
                  secretsToClear[selected.namespace]?.has(field.key) ?? false;
                const isStoredSecurely =
                  byNamespace.get(selected.namespace)?.secretsConfigured?.[field.key] ?? false;
                return (
                  <Fragment key={field.key}>
                    <Field label={field.required ? `${field.label} *` : field.label}>
                      <div className="flex items-center gap-2">
                        <Input
                          type={field.kind === 'number' ? 'number' : 'text'}
                          value={String(value ?? '')}
                          placeholder={isSecretRef ? 'e.g. GITHUB_TOKEN' : undefined}
                          readOnly={
                            selected.namespace === 'github' &&
                            field.key === 'organization' &&
                            !!savedSnapshots.github?.draft.organization
                          }
                          disabled={
                            selected.namespace === 'github' &&
                            field.key === 'organization' &&
                            !!savedSnapshots.github?.draft.organization
                          }
                          onChange={(event) =>
                            updateDraft(selected, field, event.target.value)
                          }
                          className={
                            isSecretRef
                              ? `font-mono ${error ? 'border-danger' : ''}`
                              : error
                                ? 'border-danger'
                                : ''
                          }
                        />
                        {isSecretRef ? <Badge>ENV VAR</Badge> : null}
                      </div>
                      {error ? (
                        <p className="text-xs text-danger-fg">{error}</p>
                      ) : isSecretRef ? (
                        // A field-specific helper wins over the generic
                        // secret-ref hint. Without this a secret-ref field
                        // could never say anything about ITSELF — which is how
                        // "Webhook secret ref" sat here looking operational
                        // while nothing consumed it (api/README.md §12 #3).
                        <p className="text-xs text-fg-faint">
                          {field.helper ?? catalog.data?.secretRefHint}
                        </p>
                      ) : field.patternHint ? (
                        <p className="text-xs text-fg-faint">{field.patternHint}</p>
                      ) : field.helper ? (
                        <p className="text-xs text-fg-faint">{field.helper}</p>
                      ) : null}
                    </Field>

                    {isSecretRef ? (
                      <div className="rounded-md border border-border bg-subtle p-3 md:col-span-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-fg-subtle">
                            Secret value for {field.label}
                          </span>
                          {isStoredSecurely ? (
                            <Badge tone="good">Stored securely</Badge>
                          ) : (
                            <span className="text-xs text-fg-subtle">
                              Not stored — falls back to server env var if set
                            </span>
                          )}
                        </div>
                        {catalog.data?.secretsStoreEnabled === false ? (
                          <p className="mt-2 text-xs text-warning-fg">
                            Ask an operator to set SECRETS_ENCRYPTION_KEY on the server to
                            paste secrets here — for now, use an environment variable
                            matching the ref name above.
                          </p>
                        ) : (
                          <div className="mt-2 flex items-center gap-2">
                            <Input
                              type="password"
                              autoComplete="new-password"
                              value={isMarkedForClear ? '' : secretValueDraft}
                              disabled={isMarkedForClear}
                              placeholder={
                                isMarkedForClear
                                  ? 'Will be cleared on save'
                                  : isStoredSecurely
                                    ? 'Paste a new value to replace the stored one'
                                    : 'Paste the real token to store it securely'
                              }
                              onChange={(event) =>
                                updateSecretValueDraft(selected, field, event.target.value)
                              }
                            />
                            {isStoredSecurely ? (
                              <Button
                                type="button"
                                variant="secondary"
                                onClick={() => markSecretForClear(selected, field)}
                                disabled={isMarkedForClear}
                                className="whitespace-nowrap"
                              >
                                {isMarkedForClear ? 'Will clear' : 'Clear'}
                              </Button>
                            ) : null}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </Fragment>
                );
              })}
            </div>

            {selected.namespace === 'github' ? (
              <div className="space-y-2 rounded-md border border-border bg-surface-sunken p-3">
                <p className="text-xs text-fg-subtle">
                  This configuration collects{' '}
                  <strong className="text-fg-secondary">one repository</strong>{' '}
                  — the default repo above. To collect every repository in the
                  organisation, register a connection for each one:
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => syncOrg.mutate()}
                    disabled={syncOrg.isPending}
                  >
                    {syncOrg.isPending
                      ? 'Syncing organisation…'
                      : 'Sync all repositories in this organisation'}
                  </Button>
                  {syncOrg.data ? (
                    <p className="text-xs text-fg-subtle">
                      Found {syncOrg.data.reposFound} · created{' '}
                      {syncOrg.data.created} · already registered{' '}
                      {syncOrg.data.updated} · skipped {syncOrg.data.skipped}{' '}
                      (archived or disabled)
                      {syncOrg.data.rateLimited
                        ? ' — stopped early on the GitHub rate limit; run again to continue.'
                        : ''}
                    </p>
                  ) : null}
                  {syncOrg.isError ? (
                    <p className="text-xs text-danger-fg">
                      {syncOrg.error instanceof ApiError
                        ? syncOrg.error.message
                        : 'Organisation sync failed.'}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}

            {selected.namespace === 'github' ? <GithubOrganizationsPanel /> : null}

            {selected.namespace === 'notifications' ? (
              <WeeklyCommitReportPanel />
            ) : null}

            {selected.namespace === 'jira' ? (
              <div className="rounded-md border border-border bg-surface-sunken p-3">
                <p className="text-xs text-fg-subtle">
                  Jira collection is{' '}
                  <strong className="text-fg-secondary">
                    site-wide by default
                  </strong>{' '}
                  — every project on the site is collected unless the Project
                  key field above narrows it. There is no per-project
                  registration step like GitHub&apos;s organisation sync.
                </p>
              </div>
            ) : null}

            {selected.namespace === 'github' || selected.namespace === 'jira' ? (
              <div className="space-y-2 rounded-md border border-border bg-surface-sunken p-3">
                <p className="text-xs text-fg-subtle">
                  <strong className="text-fg-secondary">
                    Re-backfill history
                  </strong>{' '}
                  — re-opens collection for{' '}
                  <strong className="text-fg-secondary">
                    every {selected.namespace === 'github' ? 'GitHub' : 'Jira'}{' '}
                    connection
                  </strong>
                  {selected.namespace === 'github'
                    ? ' (including repositories registered by the organisation sync, which the fields above cannot reach)'
                    : ''}{' '}
                  and walks it back the given number of months. Additive: it
                  only ever widens the window and deletes nothing. The cost is
                  API calls and time — progress shows on the Sync Status
                  screen.
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-2 text-xs text-fg-subtle">
                    Months
                    <Input
                      type="number"
                      min={1}
                      max={60}
                      className="w-20"
                      value={rebackfillMonths[selected.namespace] ?? '12'}
                      onChange={(event) =>
                        setRebackfillMonths((current) => ({
                          ...current,
                          [selected.namespace]: event.target.value,
                        }))
                      }
                    />
                  </label>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() =>
                      rebackfill.mutate({
                        source: selected.namespace,
                        months: Number(
                          rebackfillMonths[selected.namespace] ?? '12',
                        ),
                      })
                    }
                    disabled={
                      rebackfill.isPending ||
                      !(
                        Number(rebackfillMonths[selected.namespace] ?? '12') >=
                          1 &&
                        Number(rebackfillMonths[selected.namespace] ?? '12') <=
                          60
                      )
                    }
                  >
                    {rebackfill.isPending &&
                    rebackfill.variables?.source === selected.namespace
                      ? 'Re-opening…'
                      : 'Re-backfill history'}
                  </Button>
                  {rebackfill.data &&
                  rebackfill.data.source === selected.namespace ? (
                    <p className="text-xs text-fg-subtle">
                      Re-opened {rebackfill.data.connectionsReopened} connection
                      {rebackfill.data.connectionsReopened === 1 ? '' : 's'}
                      {rebackfill.data.connectionsAlreadyDeeper > 0
                        ? ` (${rebackfill.data.connectionsAlreadyDeeper} already deeper)`
                        : ''}{' '}
                      · walking back to{' '}
                      {new Date(rebackfill.data.since).toLocaleDateString()}. No
                      data was deleted.
                    </p>
                  ) : null}
                  {rebackfill.isError &&
                  rebackfill.variables?.source === selected.namespace ? (
                    <p className="text-xs text-danger-fg">
                      {rebackfill.error instanceof ApiError
                        ? rebackfill.error.message
                        : 'Re-backfill failed.'}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
              <p className="text-xs text-fg-subtle">
                Store secret manager references only, never raw tokens.
              </p>
              <div className="flex items-center gap-2">
                {isDirty(selected.namespace) ? (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => handleReset(selected)}
                  >
                    Reset
                  </Button>
                ) : null}
                <Button
                  type="button"
                  onClick={() => handleSave(selected)}
                  disabled={save.isPending || !isDirty(selected.namespace)}
                >
                  {save.isPending ? 'Saving…' : 'Save configuration'}
                </Button>
              </div>
            </div>

            {saveErrors[selected.namespace] ? (
              <div className="space-y-2 rounded-md border border-danger-border bg-danger-bg p-3">
                {saveErrors[selected.namespace]?.details?.length ? (
                  <ul className="list-disc space-y-1 pl-4 text-sm text-danger-fg">
                    {saveErrors[selected.namespace]?.details?.map((message) => (
                      <li key={message}>{message}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-danger-fg">
                    {saveErrors[selected.namespace]?.message ??
                      'Configuration could not be saved.'}
                  </p>
                )}
                {saveErrors[selected.namespace]?.status === 409 ? (
                  <Button
                    type="button"
                    variant="destructive"
                    onClick={() => handleReloadLatest(selected)}
                  >
                    Reload latest and discard local edits
                  </Button>
                ) : null}
              </div>
            ) : null}
          </Card>
        ) : null}
      </div>

      <DeveloperIdentitiesPanel />
    </section>
  );
}

/**
 * Whether "saved as active" is actually collecting data — github/jira are
 * backed by a real Connection (BC-0) that a scheduled sync runs against;
 * without this, an admin could save the screen and reasonably assume data is
 * flowing when it isn't (e.g. no default repo yet to collect from).
 */
function ConnectionLinkageNotice({
  namespace,
  connection,
}: {
  namespace: ConfigurationNamespace;
  connection: TenantConfiguration['connection'];
}) {
  if (!connection) {
    return null; // config-only namespace (llm/notifications/metrics/security)
  }

  if (!connection.linked) {
    return (
      <div className="rounded-md border border-warning-border bg-warning-bg px-3 py-2 text-sm text-warning-fg">
        <span className="font-medium">Not collecting yet.</span>{' '}
        {linkingHint(namespace)}
      </div>
    );
  }

  if (connection.status !== 'active') {
    return (
      <div className="rounded-md border border-border bg-subtle px-3 py-2 text-sm text-fg-muted">
        <span className="font-medium">Linked, but disabled.</span> Enable this
        section and save to resume collection.
      </div>
    );
  }

  // A rejected pass still stamps lastSyncAt and returns zero events, so
  // "last synced 2 minutes ago" reads identically whether the token works or
  // was revoked. The recorded error is the only thing that separates them.
  if (connection.lastError) {
    return (
      <div className="space-y-1 rounded-md border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg">
        <p>
          <span className="font-medium">Not collecting.</span> The last sync
          reached the source but was rejected
          {connection.lastErrorAt
            ? ` ${timeAgo(connection.lastErrorAt)}`
            : ''}
          .
        </p>
        <p className="text-xs">{connection.lastError}</p>
      </div>
    );
  }

  return (
    <div className="rounded-md border border-success-border bg-success-bg px-3 py-2 text-sm text-success-fg">
      <span className="font-medium">Collecting.</span>{' '}
      {connection.lastSyncAt
        ? `Last synced ${timeAgo(connection.lastSyncAt)}.`
        : "Backfill hasn't run yet — the first sync happens within 5 minutes."}
    </div>
  );
}

function linkingHint(namespace: ConfigurationNamespace): string {
  if (namespace === 'github') {
    return 'Add a default repository above to start collecting PRs and commits.';
  }
  if (namespace === 'jira') {
    return 'Add an integration email above (needed for API auth) to start collecting issues.';
  }
  return '';
}

function buildDraft(
  fields: ConfigurationField[],
  config?: TenantConfiguration,
): Draft {
  const draft: Draft = {};
  for (const field of fields) {
    const source = field.kind === 'secret-ref' ? config?.secretRefs : config?.values;
    const value = source?.[field.key];
    if (field.kind === 'boolean') {
      draft[field.key] = Boolean(value);
    } else {
      draft[field.key] = value === undefined || value === null ? '' : String(value);
    }
  }
  return draft;
}

function normalizeValue(
  field: ConfigurationField,
  value: string | boolean | undefined,
): unknown {
  if (field.kind === 'boolean') {
    return Boolean(value);
  }
  if (value === undefined || value === '') {
    return null;
  }
  if (field.kind === 'number') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return typeof value === 'string' ? value.trim() : '';
}

function buildPayload(
  section: ConfigurationSection,
  draft: Draft,
  status: ConfigStatus,
  expectedUpdatedAt: string | undefined,
  secretValueDraft: Record<string, string>,
  clearSecrets: string[],
): UpsertConfigurationPayload {
  const values: Record<string, unknown> = {};
  const secretRefs: Record<string, unknown> = {};
  for (const field of section.fields) {
    const raw = draft[field.key];
    const target = field.kind === 'secret-ref' ? secretRefs : values;
    const normalized = normalizeValue(field, raw);
    if (normalized === null && field.kind !== 'boolean') {
      continue;
    }
    target[field.key] = normalized;
  }
  const secretValues: Record<string, unknown> = {};
  for (const [fieldKey, raw] of Object.entries(secretValueDraft)) {
    if (raw.trim() !== '') {
      secretValues[fieldKey] = raw.trim();
    }
  }
  return {
    namespace: section.namespace as ConfigurationNamespace,
    key: 'default',
    values,
    secretRefs,
    secretValues: Object.keys(secretValues).length > 0 ? secretValues : undefined,
    clearSecrets: clearSecrets.length > 0 ? clearSecrets : undefined,
    status,
    expectedUpdatedAt,
  };
}

/** Mirrors the backend's validateConfigurationValues so bad input is caught before a round trip. */
function computeFieldErrors(
  section: ConfigurationSection,
  draft: Draft,
  status: ConfigStatus,
  secretRefPattern: RegExp,
  secretValueDraft: Record<string, string>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of section.fields) {
    const raw = draft[field.key];
    const present = field.kind === 'boolean' ? true : raw !== undefined && raw !== '';

    if (status === 'active' && field.required && !present) {
      errors[field.key] = 'Required.';
      continue;
    }

    if (
      field.kind === 'secret-ref' &&
      (secretValueDraft[field.key] ?? '').trim() !== '' &&
      !present
    ) {
      errors[field.key] = 'Set a secret ref name before providing a value.';
      continue;
    }

    if (!present) {
      continue;
    }

    if (field.kind === 'secret-ref') {
      if (typeof raw !== 'string' || !secretRefPattern.test(raw)) {
        errors[field.key] = 'Must be an environment variable name (e.g. GITHUB_TOKEN), not a raw secret or URL.';
      }
    } else if (field.kind === 'number') {
      if (Number.isNaN(Number(raw))) {
        errors[field.key] = 'Must be a number.';
      }
    } else if (field.kind === 'text' && field.pattern) {
      const re = new RegExp(field.pattern);
      if (typeof raw === 'string' && raw !== '' && !re.test(raw)) {
        errors[field.key] = field.patternHint ?? 'Invalid format.';
      }
    }
  }
  return errors;
}
