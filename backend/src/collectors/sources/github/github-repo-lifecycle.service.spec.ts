import type { Connection } from '@prisma/client';
import { EventBus } from '../../../common/events/event-bus';
import { EventTypes } from '../../../common/events/event-types';
import {
  GithubRepoLifecycleService,
  lifecycleEnvelope,
} from './github-repo-lifecycle.service';
import { loadGithubOrgs } from './github-orgs';
import { RepoLifecycleRecord } from './repo-lifecycle';

jest.mock('./github-orgs', () => ({
  ...jest.requireActual('./github-orgs'),
  loadGithubOrgs: jest.fn(),
}));

const destroy: RepoLifecycleRecord = {
  documentId: 'doc-destroy',
  organization: 'athmahealth',
  action: 'repo.destroy',
  repoId: '1399417367',
  repoFullName: 'athmahealth/aprm-app',
  previousFullName: null,
  actor: 'admin1',
  occurredAt: new Date('2026-11-26T06:40:00Z'),
};

const conn = (over: Partial<Connection> = {}): Connection =>
  ({
    id: 'conn_aprm',
    tenantId: 'tenant-a',
    sourceSystem: 'github',
    name: 'athmahealth/aprm-app',
    config: { repoFullName: 'athmahealth/aprm-app' },
    repoId: '1399417367',
    status: 'active',
    lastSyncAt: new Date('2026-11-26T06:00:00Z'),
    deletedAt: null,
    ...over,
  }) as Connection;

function build() {
  const stored: RepoLifecycleRecord[] = [];
  const prisma = {
    githubRepoLifecycleEvent: {
      findMany: jest.fn(async () => stored.map((e) => ({ ...e }))),
      findFirst: jest.fn().mockResolvedValue(null),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const bus = new EventBus();
  const ingestion = {
    ingest: jest.fn().mockResolvedValue({ status: 'accepted', eventId: 'r1' }),
  };
  const connections = {
    markRepoDeleted: jest.fn().mockResolvedValue(undefined),
    findDeletedGithubByRepoName: jest.fn().mockResolvedValue([]),
    reactivateDeletedRepo: jest.fn().mockResolvedValue(undefined),
    findByTenantSourceAndName: jest.fn().mockResolvedValue(null),
    renameRepo: jest.fn().mockResolvedValue(undefined),
    setStatus: jest.fn().mockResolvedValue(undefined),
    setSyncHealth: jest.fn().mockResolvedValue(undefined),
  };
  const secrets = { resolve: jest.fn().mockResolvedValue('audit-tok') };
  const auditLog = { listRepoLifecycle: jest.fn() };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new GithubRepoLifecycleService(
    prisma as never,
    bus,
    ingestion as never,
    connections as never,
    secrets as never,
    auditLog as never,
    audit,
  );
  service.onModuleInit();
  (loadGithubOrgs as jest.Mock).mockResolvedValue([
    {
      configId: 'cfg_athma',
      tenantId: 'tenant-a',
      organization: 'athmahealth',
      active: true,
      secretRefs: { auditLogTokenRef: 'GITHUB_AUDIT_TOKEN' },
    },
  ]);
  return {
    stored,
    prisma,
    bus,
    ingestion,
    connections,
    auditLog,
    audit,
    service,
  };
}

describe('GithubRepoLifecycleService (ADR-0016)', () => {
  it('retires a connection whose repo id was destroyed, recording who, when, the audit entry and the sync gap', async () => {
    const t = build();
    t.stored.push(destroy);

    const verdict = await t.service.resolveMissing(conn());

    expect(verdict.kind).toBe('deleted');
    expect(t.connections.markRepoDeleted).toHaveBeenCalledWith('conn_aprm', {
      deletedAt: destroy.occurredAt,
      deletedBy: 'admin1',
      auditDocumentId: 'doc-destroy',
    });
    expect(t.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-a',
        action: 'collectors.github_repo.deleted',
        targetId: 'conn_aprm',
        metadata: expect.objectContaining({
          repoId: '1399417367',
          deletedBy: 'admin1',
          auditDocumentId: 'doc-destroy',
          syncGapSeconds: 40 * 60,
        }),
      }),
    );
    // Explained by stored data: the audit log was not re-read.
    expect(t.auditLog.listRepoLifecycle).not.toHaveBeenCalled();
  });

  it('re-reads the audit log once when nothing explains the 404 yet, then decides', async () => {
    const t = build();
    t.auditLog.listRepoLifecycle.mockResolvedValue({
      status: 'complete',
      events: [destroy],
      pages: 1,
      nextTraversals: 0,
    });
    t.ingestion.ingest.mockImplementation(async () => {
      t.stored.push(destroy); // what the projector would store
      return { status: 'accepted', eventId: 'r1' };
    });

    const verdict = await t.service.resolveMissing(conn());

    expect(verdict.kind).toBe('deleted');
    expect(t.auditLog.listRepoLifecycle).toHaveBeenCalledWith(
      'athmahealth',
      'audit-tok',
      null,
      100,
      20,
    );
    expect(t.ingestion.ingest).toHaveBeenCalledWith(
      'tenant-a',
      expect.objectContaining({
        idempotencyKey: 'github:audit:doc-destroy',
        eventType: EventTypes.CODE_REPO_LIFECYCLE,
        connectionId: 'cfg_athma',
      }),
    );
  });

  it('changes nothing for an unexplained 404 (the existing failure stands)', async () => {
    const t = build();
    t.auditLog.listRepoLifecycle.mockResolvedValue({
      status: 'complete',
      events: [],
      pages: 1,
      nextTraversals: 0,
    });

    const verdict = await t.service.resolveMissing(conn());

    expect(verdict.kind).toBe('unexplained');
    expect(t.connections.markRepoDeleted).not.toHaveBeenCalled();
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('skips the audit log for an org with no audit-log token', async () => {
    const t = build();
    (loadGithubOrgs as jest.Mock).mockResolvedValue([
      {
        configId: 'cfg',
        tenantId: 'tenant-a',
        organization: 'athmahealth',
        active: true,
        secretRefs: {},
      },
    ]);
    expect(await t.service.syncOrg('tenant-a', 'athmahealth')).toEqual(
      expect.objectContaining({ status: 'skipped' }),
    );
    expect(t.auditLog.listRepoLifecycle).not.toHaveBeenCalled();
  });

  it('reads only past a day before the newest stored entry', async () => {
    const t = build();
    t.prisma.githubRepoLifecycleEvent.findFirst.mockResolvedValue({
      occurredAt: new Date('2026-11-29T12:00:00Z'),
    });
    t.auditLog.listRepoLifecycle.mockResolvedValue({
      status: 'complete',
      events: [],
      pages: 1,
      nextTraversals: 0,
    });
    await t.service.syncOrg('tenant-a', 'athmahealth');
    expect(t.auditLog.listRepoLifecycle.mock.calls[0][2]).toEqual(
      new Date('2026-11-28T12:00:00Z'),
    );
  });

  describe('projector', () => {
    const publish = (t: ReturnType<typeof build>, e: RepoLifecycleRecord) =>
      t.bus.publish({
        type: EventTypes.CODE_REPO_LIFECYCLE,
        tenantId: 'tenant-a',
        connectionId: 'cfg_athma',
        sourceEventIds: ['raw-1'],
        occurredAt: e.occurredAt,
        payload: lifecycleEnvelope('cfg_athma', e, new Date()).data,
      });

    it('stores each entry once, with its raw event as lineage', async () => {
      const t = build();
      await publish(t, destroy);
      expect(t.prisma.githubRepoLifecycleEvent.createMany).toHaveBeenCalledWith(
        {
          data: [
            expect.objectContaining({
              tenantId: 'tenant-a',
              documentId: 'doc-destroy',
              action: 'repo.destroy',
              repoId: '1399417367',
              rawEventId: 'raw-1',
              occurredAt: destroy.occurredAt,
            }),
          ],
          skipDuplicates: true,
        },
      );
    });

    it('a recreation after the deletion reactivates the deleted connection; an older create does not', async () => {
      const t = build();
      t.connections.findDeletedGithubByRepoName.mockResolvedValue([
        conn({ status: 'deleted', deletedAt: destroy.occurredAt }),
      ]);
      const create = (at: string): RepoLifecycleRecord => ({
        ...destroy,
        documentId: `create-${at}`,
        action: 'repo.create',
        repoId: '1500000000',
        occurredAt: new Date(at),
      });

      await publish(t, create('2026-09-01T00:00:00Z'));
      expect(t.connections.reactivateDeletedRepo).not.toHaveBeenCalled();

      await publish(t, create('2026-11-27T00:00:00Z'));
      expect(t.connections.reactivateDeletedRepo).toHaveBeenCalledWith(
        'conn_aprm',
      );
      expect(t.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'collectors.github_repo.reactivated',
          metadata: expect.objectContaining({
            repoId: '1500000000',
            source: 'audit_log',
          }),
        }),
      );
    });
  });

  describe('moveConnection', () => {
    it('renames the connection when nothing else holds the new name', async () => {
      const t = build();
      const out = await t.service.moveConnection(
        conn(),
        'athmahealth/prr',
        'athmahealth/pas',
        { repoId: '1271020243', reason: 'repo.rename' },
      );
      expect(out).toBe('renamed');
      expect(t.connections.renameRepo).toHaveBeenCalledWith(
        'conn_aprm',
        'athmahealth/pas',
      );
    });

    it('retires an alias when another connection already collects the repository', async () => {
      const t = build();
      t.connections.findByTenantSourceAndName.mockResolvedValue(
        conn({ id: 'conn_pas', status: 'active' }),
      );
      const out = await t.service.moveConnection(
        conn({ id: 'conn_prr' }),
        'athmahealth/prr',
        'athmahealth/pas',
        { repoId: '1271020243', reason: 'alias' },
      );
      expect(out).toBe('retired');
      expect(t.connections.setStatus).toHaveBeenCalledWith('conn_prr', 'moved');
      expect(t.connections.renameRepo).not.toHaveBeenCalled();
      expect(t.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'collectors.github_repo.moved',
          targetId: 'conn_prr',
          metadata: expect.objectContaining({
            retired: true,
            collectedBy: 'conn_pas',
            reason: 'alias',
          }),
        }),
      );
    });
  });
});
