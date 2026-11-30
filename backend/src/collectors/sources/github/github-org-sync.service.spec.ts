import { Connection } from '@prisma/client';
import { ConnectionsService } from '../../../modules/connections/connections.service';
import { GithubOrgSyncService } from './github-org-sync.service';
import { GithubClient, GithubPage, GithubRepo } from './github.client';

function repo(overrides: Partial<GithubRepo> = {}): GithubRepo {
  return {
    id: 1,
    full_name: 'athmahealth/api',
    archived: false,
    disabled: false,
    ...overrides,
  };
}

describe('GithubOrgSyncService', () => {
  let client: jest.Mocked<GithubClient>;
  let connections: jest.Mocked<ConnectionsService>;
  let service: GithubOrgSyncService;

  beforeEach(() => {
    client = {
      listOrgReposPage: jest.fn(),
    } as unknown as jest.Mocked<GithubClient>;
    connections = {
      findByTenantSourceAndName: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'conn_new' } as Connection),
      updateConfig: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<ConnectionsService>;
    service = new GithubOrgSyncService(client, connections);
  });

  afterEach(() => jest.clearAllMocks());

  it('creates a connection per active repo, with a computed backfillSince', async () => {
    client.listOrgReposPage.mockResolvedValue({
      items: [
        repo({ full_name: 'athmahealth/api' }),
        repo({ full_name: 'athmahealth/web' }),
      ],
      hasNextPage: false,
    });

    const before = Date.now();
    const result = await service.syncOrgRepos(
      'tenant-a',
      'athmahealth',
      'GITHUB_TOKEN',
      'tok',
      7,
    );

    expect(result).toEqual({
      reposFound: 2,
      created: 2,
      updated: 0,
      skipped: 0,
      rateLimited: false,
    });
    expect(connections.create).toHaveBeenCalledTimes(2);
    const [, input] = connections.create.mock.calls[0];
    expect(input).toMatchObject({
      sourceSystem: 'github',
      name: 'athmahealth/api',
      secretRef: 'GITHUB_TOKEN',
    });
    const backfillSince = new Date(
      (input.config as { backfillSince: string }).backfillSince,
    ).getTime();
    expect(backfillSince).toBeLessThanOrEqual(before - 7 * 86_400_000 + 1000);
    expect(backfillSince).toBeGreaterThanOrEqual(
      before - 7 * 86_400_000 - 1000,
    );
  });

  it('skips archived and disabled repos', async () => {
    client.listOrgReposPage.mockResolvedValue({
      items: [
        repo({ full_name: 'athmahealth/old', archived: true }),
        repo({ full_name: 'athmahealth/gone', disabled: true }),
        repo({ full_name: 'athmahealth/active' }),
      ],
      hasNextPage: false,
    });

    const result = await service.syncOrgRepos(
      'tenant-a',
      'athmahealth',
      'GITHUB_TOKEN',
      'tok',
      7,
    );

    expect(result).toMatchObject({ reposFound: 3, created: 1, skipped: 2 });
    expect(connections.create).toHaveBeenCalledTimes(1);
  });

  it('updates (never duplicates or resets) a repo already registered by a prior sync', async () => {
    client.listOrgReposPage.mockResolvedValue({
      items: [repo({ full_name: 'athmahealth/api' })],
      hasNextPage: false,
    });
    connections.findByTenantSourceAndName.mockResolvedValue({
      id: 'conn_existing',
      config: {
        repoFullName: 'athmahealth/api',
        backfillSince: '2020-01-01T00:00:00.000Z',
      },
      webhookSecretRef: null,
    } as unknown as Connection);

    const result = await service.syncOrgRepos(
      'tenant-a',
      'athmahealth',
      'GITHUB_TOKEN',
      'tok',
      7,
    );

    expect(result).toMatchObject({ created: 0, updated: 1 });
    expect(connections.create).not.toHaveBeenCalled();
    expect(connections.updateConfig).toHaveBeenCalledWith(
      'conn_existing',
      expect.objectContaining({
        config: {
          repoFullName: 'athmahealth/api',
          backfillSince: '2020-01-01T00:00:00.000Z',
        },
        status: 'active',
      }),
    );
  });

  it('paginates across multiple pages until hasNextPage is false', async () => {
    client.listOrgReposPage
      .mockResolvedValueOnce({
        items: [repo({ full_name: 'athmahealth/a' })],
        hasNextPage: true,
      })
      .mockResolvedValueOnce({
        items: [repo({ full_name: 'athmahealth/b' })],
        hasNextPage: false,
      });

    const result = await service.syncOrgRepos(
      'tenant-a',
      'athmahealth',
      'GITHUB_TOKEN',
      'tok',
      7,
    );

    expect(result.reposFound).toBe(2);
    expect(client.listOrgReposPage.mock.calls.map((c) => c[2].page)).toEqual([
      1, 2,
    ]);
  });

  it('stops and reports rateLimited when GitHub signals a rate limit', async () => {
    const resetAt = new Date(Date.now() + 60_000);
    client.listOrgReposPage.mockResolvedValue({
      items: [],
      hasNextPage: false,
      rateLimitedUntil: resetAt,
    } as GithubPage<GithubRepo>);

    const result = await service.syncOrgRepos(
      'tenant-a',
      'athmahealth',
      'GITHUB_TOKEN',
      'tok',
      7,
    );

    expect(result.rateLimited).toBe(true);
    expect(connections.create).not.toHaveBeenCalled();
  });

  it('stores the GitHub repository id on created and existing connections', async () => {
    client.listOrgReposPage.mockResolvedValue({
      items: [
        repo({ id: 1446771523, full_name: 'athmahealth/cssd' }),
        repo({ id: 42, full_name: 'athmahealth/existing' }),
        repo({ id: 0, full_name: 'athmahealth/unknown' }),
      ],
      hasNextPage: false,
    });
    connections.findByTenantSourceAndName.mockImplementation((async (
      _t: string,
      _s: string,
      name: string,
    ) =>
      name === 'athmahealth/existing'
        ? { id: 'c1', config: {}, webhookSecretRef: null }
        : null) as never);

    await service.syncOrgRepos('tenant_a', 'athmahealth', 'ref', 'tok', 90);

    expect(connections.create).toHaveBeenCalledWith(
      'tenant_a',
      expect.objectContaining({
        name: 'athmahealth/cssd',
        repoId: '1446771523',
      }),
    );
    expect(connections.updateConfig).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ repoId: '42' }),
    );
    // unknown id (0) is never written as a repoId
    const unknownCall = connections.create.mock.calls.find(
      (c) => c[1].name === 'athmahealth/unknown',
    );
    expect(unknownCall?.[1]).not.toHaveProperty('repoId');
    for (const call of connections.findByTenantSourceAndName.mock.calls) {
      expect(call[0]).toBe('tenant_a');
    }
  });
});

describe('GithubOrgSyncService — daily reconciliation (ADR-0016)', () => {
  const active = (name: string, repoId: string | null, id = name) =>
    ({
      id,
      tenantId: 'tenant-a',
      sourceSystem: 'github',
      name,
      config: { repoFullName: name },
      repoId,
      status: 'active',
    }) as unknown as Connection;

  function build(listed: GithubRepo[], conns: Connection[]) {
    const client = {
      listOrgReposPage: jest
        .fn()
        .mockResolvedValue({ items: listed, hasNextPage: false }),
      getRepoIdentity: jest.fn().mockResolvedValue({ failure: 'not_found' }),
    } as unknown as jest.Mocked<GithubClient>;
    const connections = {
      findByTenantSourceAndName: jest.fn(
        async (_t: string, _s: string, name: string) =>
          conns.find((c) => c.name === name) ?? null,
      ),
      create: jest.fn().mockResolvedValue({ id: 'conn_new' } as Connection),
      updateConfig: jest.fn().mockResolvedValue(undefined),
      listForTenant: jest.fn().mockResolvedValue(conns),
    } as unknown as jest.Mocked<ConnectionsService>;
    const lifecycle = {
      resolveMissing: jest.fn().mockResolvedValue({ kind: 'deleted' }),
      moveConnection: jest.fn().mockResolvedValue('retired'),
      reactivate: jest.fn().mockResolvedValue(undefined),
    };
    const service = new GithubOrgSyncService(
      client,
      connections,
      lifecycle as never,
    );
    return { client, connections, lifecycle, service };
  }

  const run = (s: GithubOrgSyncService) =>
    s.syncOrgRepos('tenant-a', 'athmahealth', 'GITHUB_TOKEN', 'tok', 90);

  it('confirms an unlisted repo with one lookup and lets the lifecycle decide', async () => {
    const t = build(
      [repo({ id: 1, full_name: 'athmahealth/api' })],
      [
        active('athmahealth/api', '1'),
        active('athmahealth/aprm-app', '1399417367'),
      ],
    );

    const result = await run(t.service);

    expect(t.client.getRepoIdentity).toHaveBeenCalledTimes(1);
    expect(t.client.getRepoIdentity).toHaveBeenCalledWith(
      'athmahealth/aprm-app',
      'tok',
    );
    expect(t.lifecycle.resolveMissing).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'athmahealth/aprm-app' }),
      'athmahealth/aprm-app',
    );
    expect(result.reconciled).toEqual({
      present: 1,
      deleted: 1,
      moved: 0,
      unexplained: 0,
      stillReachable: 0,
      reactivated: 0,
    });
  });

  it('moves or retires an alias whose repo id is listed under its new name', async () => {
    const t = build(
      [repo({ id: 1271020243, full_name: 'athmahealth/pas' })],
      [
        active('athmahealth/pas', '1271020243', 'conn_pas'),
        active('athmahealth/prr', '1271020243', 'conn_prr'),
      ],
    );

    const result = await run(t.service);

    expect(t.lifecycle.moveConnection).toHaveBeenCalledTimes(1);
    expect(t.lifecycle.moveConnection).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'conn_prr' }),
      'athmahealth/prr',
      'athmahealth/pas',
      { repoId: '1271020243', reason: 'alias' },
    );
    expect(t.client.getRepoIdentity).not.toHaveBeenCalled();
    expect(result.reconciled?.moved).toBe(1);
  });

  it('leaves a repo the lookup still finds alone', async () => {
    const t = build([], [active('athmahealth/hidden', '5')]);
    t.client.getRepoIdentity.mockResolvedValue({ id: '5' });

    const result = await run(t.service);

    expect(t.lifecycle.resolveMissing).not.toHaveBeenCalled();
    expect(result.reconciled?.stillReachable).toBe(1);
  });

  it('counts an archived repo as present (archived repos still exist)', async () => {
    const t = build(
      [repo({ id: 9, full_name: 'athmahealth/old', archived: true })],
      [active('athmahealth/old', '9')],
    );
    const result = await run(t.service);
    expect(t.client.getRepoIdentity).not.toHaveBeenCalled();
    expect(result.reconciled?.present).toBe(1);
  });

  it('reactivates a deleted connection whose name is listed again', async () => {
    const deleted = {
      ...active('athmahealth/cssd', '1359746320', 'conn_cssd'),
      status: 'deleted',
    } as Connection;
    const t = build(
      [repo({ id: 1446771523, full_name: 'athmahealth/cssd' })],
      [deleted],
    );
    const result = await run(t.service);
    expect(t.lifecycle.reactivate).toHaveBeenCalledWith(deleted, {
      source: 'org_sync',
      repoId: '1446771523',
    });
    expect(result.reconciled?.reactivated).toBe(1);
  });

  it('does not reconcile on an incomplete listing', async () => {
    const t = build([], [active('athmahealth/aprm-app', '7')]);
    t.client.listOrgReposPage.mockResolvedValue({
      items: [],
      hasNextPage: false,
      rateLimitedUntil: new Date(Date.now() + 60_000),
    });
    const result = await run(t.service);
    expect(result.reconciled).toBeUndefined();
    expect(t.client.getRepoIdentity).not.toHaveBeenCalled();
  });
});
