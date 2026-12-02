import { NotificationsService } from './notifications.service';

/**
 * The configured secret ref is deliberately NOT equal to the config field key
 * ('teamsWebhookRef'). `ConfigurationsService` lets an admin name the ref
 * anything; `secretRefs.teamsWebhookRef` holds whatever name they chose. A
 * double where the ref equals the field key would let
 * `runNoCommitDigest` pass the literal field key straight to
 * `postAdaptiveCard` and still pass every test below — that bug shipped once
 * already. Keeping them visibly different, and asserting on the resolved
 * value, is what catches a regression back to the field key.
 */
const TEAMS_WEBHOOK_REF = 'TEAMS_DIGEST_WEBHOOK';

/** Duck-typed Prisma unique-violation, matching what `isUniqueConstraintViolation` checks for. */
function uniqueViolation(): Error & { code: string } {
  return Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
  });
}

const detection = {
  reportedDay: '2026-09-17',
  rosterCount: 66,
  evaluation: {
    flagged: [{ developer: 'bob_athma', displayName: 'Bob Bose' }],
    unresolved: [],
    incomplete: [],
    suppressed: [],
    active: [],
  },
  withhold: null,
  lastSyncAt: new Date('2026-09-18T04:00:00.000Z'),
  unattributedCommits: 0,
};

function build(overrides: { detect?: unknown; existing?: unknown } = {}) {
  const detector = {
    detect: jest.fn().mockResolvedValue(overrides.detect ?? detection),
  };
  const teams = { postAdaptiveCard: jest.fn().mockResolvedValue(undefined) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const prisma = {
    noCommitDigestRun: {
      findUnique: jest.fn().mockResolvedValue(overrides.existing ?? null),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
    },
    tenantConfiguration: {
      findUnique: jest.fn().mockResolvedValue({
        values: { dailyDigestEnabled: true },
        secretRefs: { teamsWebhookRef: TEAMS_WEBHOOK_REF },
      }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    trackedDeveloper: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
  };
  const service = new NotificationsService(
    prisma as never,
    detector as never,
    teams as never,
    audit as never,
  );
  return { service, detector, teams, audit, prisma };
}

describe('NotificationsService.runNoCommitDigest', () => {
  it('posts the card and records the run as sent', async () => {
    const { service, teams, prisma } = build();

    const result = await service.runNoCommitDigest('tenant_a');

    expect(teams.postAdaptiveCard).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe('sent');
    // Claimed via `create` (no existing row), delivery confirmed via `update`.
    expect(prisma.noCommitDigestRun.create).toHaveBeenCalledTimes(1);
    expect(prisma.noCommitDigestRun.update).toHaveBeenCalledTimes(1);
  });

  it('claims the row with a `create` BEFORE posting to Teams, not after', async () => {
    // The idempotency guarantee lives entirely in this ordering: if the claim
    // happened after the POST, two racers could both read "no row" and both
    // post before either one writes anything.
    const { service, teams, prisma } = build();
    const callOrder: string[] = [];
    prisma.noCommitDigestRun.create.mockImplementation(async () => {
      callOrder.push('create');
      return {};
    });
    teams.postAdaptiveCard.mockImplementation(async () => {
      callOrder.push('post');
    });

    await service.runNoCommitDigest('tenant_a');

    expect(callOrder).toEqual(['create', 'post']);
  });

  it('resolves the ref from secretRefs.teamsWebhookRef, not the config field key', async () => {
    // CORRECTION 1: 'teamsWebhookRef' is the config field key, not the ref
    // name. Passing the literal field key to postAdaptiveCard is the bug
    // this test guards against.
    const { service, teams, prisma } = build();

    await service.runNoCommitDigest('tenant_a');

    expect(prisma.tenantConfiguration.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId_namespace_key: {
            tenantId: 'tenant_a',
            namespace: 'notifications',
            key: 'default',
          },
        },
      }),
    );
    expect(teams.postAdaptiveCard).toHaveBeenCalledWith(
      'tenant_a',
      TEAMS_WEBHOOK_REF,
      expect.any(Object),
    );
  });

  it('writes an audit entry for the outbound notification', async () => {
    // CLAUDE.md requires every outbound notification to be audit-logged.
    const { service, audit } = build();

    await service.runNoCommitDigest('tenant_a');

    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant_a',
        actorType: 'system',
        action: 'notification.no_commit_digest.sent',
      }),
    );
  });

  it('carries unattributedCommits from detection through to the persisted run row and the card', async () => {
    // The value this task exists to disclose must actually reach the row a
    // reader would open to answer "why was I on the list" — and the card a
    // channel reader sees. A regression here would silently strand the count
    // in `DigestDetection` without ever being recorded or shown.
    const { service, teams, prisma } = build({
      detect: { ...detection, unattributedCommits: 4 },
    });

    await service.runNoCommitDigest('tenant_a');

    const claimCall = prisma.noCommitDigestRun.create.mock.calls[0][0];
    expect(claimCall.data.unattributedCommits).toBe(4);
    const card = JSON.stringify(teams.postAdaptiveCard.mock.calls[0][2]);
    expect(card).toContain('4 commits');
  });

  it('names every included organisation in the posted card', async () => {
    const { service, teams } = build({
      detect: {
        ...detection,
        githubOrganizations: ['athmahealth', 'NHWebsite'],
      },
    });
    await service.runNoCommitDigest('tenant_a');
    const card = JSON.stringify(teams.postAdaptiveCard.mock.calls[0][2]);
    expect(card).toContain(
      'GitHub **athmahealth** and **NHWebsite** organisations',
    );
  });

  it('falls back to every active organisation row when the detection names none', async () => {
    const { service, teams, prisma } = build();
    prisma.tenantConfiguration.findMany.mockResolvedValue([
      {
        id: 'c1',
        tenantId: 'tenant_a',
        key: 'default',
        status: 'active',
        values: { organization: 'athmahealth' },
        secretRefs: {},
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]);
    await service.runNoCommitDigest('tenant_a');
    const card = JSON.stringify(teams.postAdaptiveCard.mock.calls[0][2]);
    expect(card).toContain('GitHub **athmahealth** organisation');
  });

  it('posts an all-clear when nobody is flagged', async () => {
    // Silence cannot be distinguished from a dead cron.
    const { service, teams } = build({
      detect: {
        ...detection,
        evaluation: { ...detection.evaluation, flagged: [] },
      },
    });

    const result = await service.runNoCommitDigest('tenant_a');

    expect(teams.postAdaptiveCard).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe('sent_all_clear');
  });

  it('posts the withheld reason and names nobody when a gate fires', async () => {
    const { service, teams, audit } = build({
      detect: {
        ...detection,
        withhold: {
          outcome: 'withheld_stale_data',
          detail: 'Collection is behind. Names withheld.',
        },
      },
    });

    const result = await service.runNoCommitDigest('tenant_a');

    expect(result.outcome).toBe('withheld_stale_data');
    const card = JSON.stringify(teams.postAdaptiveCard.mock.calls[0][2]);
    expect(card).toContain('Names withheld');
    expect(card).not.toContain('Bob Bose');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'notification.no_commit_digest.withheld_stale_data',
      }),
    );
  });

  it('sets deliveredAt for a withheld outcome, because a card was still posted', async () => {
    // CORRECTION 2: a card IS posted for the withheld outcomes — only
    // the names are missing from it. deliveredAt answers "did a card reach
    // the channel", which is true here; `flagged` (a separate field) is what
    // stays empty.
    const { service, prisma } = build({
      detect: {
        ...detection,
        withhold: {
          outcome: 'withheld_stale_data',
          detail: 'Collection is behind. Names withheld.',
        },
      },
    });

    await service.runNoCommitDigest('tenant_a');

    const claimCall = prisma.noCommitDigestRun.create.mock.calls[0][0];
    expect(claimCall.data.outcome).toBe('withheld_stale_data');
    expect(claimCall.data.flagged).toEqual([]);
    expect(claimCall.data.deliveredAt).toBeNull();
    // The final update (after a successful POST) is what actually sets it.
    const finalUpdateCall =
      prisma.noCommitDigestRun.update.mock.calls[
        prisma.noCommitDigestRun.update.mock.calls.length - 1
      ][0];
    expect(finalUpdateCall.data.deliveredAt).toBeInstanceOf(Date);
  });

  it('posts nothing and writes nothing on a dry run', async () => {
    const { service, teams, prisma } = build();

    const result = await service.runNoCommitDigest('tenant_a', {
      dryRun: true,
    });

    expect(teams.postAdaptiveCard).not.toHaveBeenCalled();
    expect(prisma.noCommitDigestRun.create).not.toHaveBeenCalled();
    expect(prisma.noCommitDigestRun.update).not.toHaveBeenCalled();
    expect(result.dryRun).toBe(true);
    expect(result.flagged).toHaveLength(1);
  });

  it('returns unattributedCommits on a dry run, before any card is posted', async () => {
    // The dry run is the rollout step a human uses to reconcile the list
    // against the Activity Overview board BEFORE a name ever reaches a
    // channel — exactly the moment the counter-evidence must be visible.
    // Disclosing it only on the posted card, and not here, would put it
    // everywhere except the one place it is actually acted on.
    const { service } = build({
      detect: { ...detection, unattributedCommits: 7 },
    });

    const result = await service.runNoCommitDigest('tenant_a', {
      dryRun: true,
    });

    expect(result.unattributedCommits).toBe(7);
  });

  it('returns the tracked roster size and how many were active, for the preview headline', async () => {
    const { service } = build({
      detect: { ...detection, rosterCount: 66, activeCount: 40 },
    });
    const result = await service.runNoCommitDigest('tenant_a', {
      dryRun: true,
    });
    expect(result.rosterCount).toBe(66);
    expect(result.activeCount).toBe(40);

    // Not evaluated (a gate withheld first): null, never 0.
    const { service: early } = build({
      detect: { ...detection, activeCount: undefined },
    });
    const withheld = await early.runNoCommitDigest('tenant_a', {
      dryRun: true,
    });
    expect(withheld.activeCount).toBeNull();
  });

  it('refuses to re-send a day already sent', async () => {
    const { service, teams } = build({ existing: { outcome: 'sent' } });

    await expect(service.runNoCommitDigest('tenant_a')).rejects.toThrow(
      /already sent/i,
    );
    expect(teams.postAdaptiveCard).not.toHaveBeenCalled();
  });

  it('re-sends a day already sent when forced, via update rather than create', async () => {
    const { service, teams, prisma } = build({ existing: { outcome: 'sent' } });

    await service.runNoCommitDigest('tenant_a', { force: true });

    expect(teams.postAdaptiveCard).toHaveBeenCalledTimes(1);
    // A row already exists for this day — `create` would only ever lose this
    // race, so the deliberate-overwrite path goes straight to `update`.
    expect(prisma.noCommitDigestRun.create).not.toHaveBeenCalled();
    expect(prisma.noCommitDigestRun.update).toHaveBeenCalled();
  });

  it('re-runs a previously failed day normally, without force, via update', async () => {
    // api/README.md §8.1: "A day that is failed or one of the withheld_*
    // outcomes may be re-run normally... without force". A row already
    // exists (non-delivered), so this is not a race — it goes to `update`.
    const { service, teams, prisma } = build({
      existing: { outcome: 'failed' },
    });

    const result = await service.runNoCommitDigest('tenant_a');

    expect(teams.postAdaptiveCard).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe('sent');
    expect(prisma.noCommitDigestRun.create).not.toHaveBeenCalled();
    expect(prisma.noCommitDigestRun.update).toHaveBeenCalled();
  });

  it('loses the race when a concurrent runner claims the day first, and returns without posting', async () => {
    // The core fix: two runners racing a FRESH day (no existing row) both
    // read "no row yet". Only one `create` can win; the loser must not post.
    const { service, teams, prisma } = build();
    prisma.noCommitDigestRun.create.mockRejectedValue(uniqueViolation());

    const result = await service.runNoCommitDigest('tenant_a');

    expect(teams.postAdaptiveCard).not.toHaveBeenCalled();
    expect(result.outcome).toBe('sent');
    expect(result.dryRun).toBe(false);
    // No update either — this runner does not own the row it lost.
    expect(prisma.noCommitDigestRun.update).not.toHaveBeenCalled();
  });

  it('propagates a non-unique-violation error from the claim rather than swallowing it', async () => {
    const { service, teams, prisma } = build();
    prisma.noCommitDigestRun.create.mockRejectedValue(
      new Error('connection reset'),
    );

    await expect(service.runNoCommitDigest('tenant_a')).rejects.toThrow(
      'connection reset',
    );
    expect(teams.postAdaptiveCard).not.toHaveBeenCalled();
  });

  it('records a failed run when delivery throws, and rethrows', async () => {
    const { service, teams, prisma } = build();
    teams.postAdaptiveCard.mockRejectedValue(new Error('403'));

    await expect(service.runNoCommitDigest('tenant_a')).rejects.toThrow('403');

    // Claimed first...
    expect(prisma.noCommitDigestRun.create).toHaveBeenCalledTimes(1);
    // ...then updated to `failed` after the POST rejected.
    const finalUpdateCall =
      prisma.noCommitDigestRun.update.mock.calls[
        prisma.noCommitDigestRun.update.mock.calls.length - 1
      ][0];
    expect(finalUpdateCall.data.outcome).toBe('failed');
    expect(finalUpdateCall.data.deliveredAt).toBeNull();
  });

  it('posts nothing and writes a run row with null deliveredAt for skipped_no_roster', async () => {
    // The fix under test: an empty roster must not post an all-clear card,
    // but the job's run must still be observable — otherwise a quiet
    // channel on a fresh deployment is indistinguishable from a dead cron.
    const { service, teams, prisma, audit } = build({
      detect: {
        reportedDay: '2026-09-17',
        rosterCount: 0,
        evaluation: {
          flagged: [],
          unresolved: [],
          incomplete: [],
          suppressed: [],
          active: [],
        },
        withhold: {
          outcome: 'skipped_no_roster',
          detail: 'No tracked developers are configured.',
        },
        lastSyncAt: new Date('2026-09-18T04:00:00.000Z'),
        unattributedCommits: 0,
      },
    });

    const result = await service.runNoCommitDigest('tenant_a');

    expect(result.outcome).toBe('skipped_no_roster');
    // No card built or sent — there is nobody to name.
    expect(teams.postAdaptiveCard).not.toHaveBeenCalled();
    // The run row IS still written (the claim path), with deliveredAt left
    // null — the same treatment `failed` gets, and never overwritten to a
    // real Date since no post ever happens.
    expect(prisma.noCommitDigestRun.create).toHaveBeenCalledTimes(1);
    const claimCall = prisma.noCommitDigestRun.create.mock.calls[0][0];
    expect(claimCall.data.outcome).toBe('skipped_no_roster');
    expect(claimCall.data.deliveredAt).toBeNull();
    // Exactly one write (the claim) — no follow-up update sets deliveredAt.
    expect(prisma.noCommitDigestRun.update).not.toHaveBeenCalled();
    // Still audited, so the quiet morning is traceable to a deliberate skip.
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'notification.no_commit_digest.skipped_no_roster',
      }),
    );
  });

  it('behaves consistently on a dry run for skipped_no_roster: returns the outcome, posts and writes nothing', async () => {
    const { service, teams, prisma } = build({
      detect: {
        reportedDay: '2026-09-17',
        rosterCount: 0,
        evaluation: {
          flagged: [],
          unresolved: [],
          incomplete: [],
          suppressed: [],
          active: [],
        },
        withhold: {
          outcome: 'skipped_no_roster',
          detail: 'No tracked developers are configured.',
        },
        lastSyncAt: null,
        unattributedCommits: 0,
      },
    });

    const result = await service.runNoCommitDigest('tenant_a', {
      dryRun: true,
    });

    expect(result.outcome).toBe('skipped_no_roster');
    expect(result.dryRun).toBe(true);
    expect(teams.postAdaptiveCard).not.toHaveBeenCalled();
    expect(prisma.noCommitDigestRun.create).not.toHaveBeenCalled();
    expect(prisma.noCommitDigestRun.update).not.toHaveBeenCalled();
  });

  it('still posts a card and names nobody for withheld_unevaluable — the neighbouring case skipped_no_roster must not regress', async () => {
    // withheld_unevaluable (a non-empty roster that resolved/suppressed away
    // to nothing evaluable) is a DIFFERENT outcome from skipped_no_roster
    // (no roster at all) and must keep posting its explanatory card.
    const { service, teams, prisma } = build({
      detect: {
        ...detection,
        rosterCount: 2,
        evaluation: {
          flagged: [],
          unresolved: [
            { developer: 'ghost1', addedAs: 'ghost1' },
            { developer: 'ghost2', addedAs: 'ghost2' },
          ],
          incomplete: [],
          suppressed: [],
          active: [],
        },
        withhold: {
          outcome: 'withheld_unevaluable',
          detail:
            'None of the 2 tracked developers could be evaluated for 2026-09-17.',
        },
      },
    });

    const result = await service.runNoCommitDigest('tenant_a');

    expect(result.outcome).toBe('withheld_unevaluable');
    expect(teams.postAdaptiveCard).toHaveBeenCalledTimes(1);
    const claimCall = prisma.noCommitDigestRun.create.mock.calls[0][0];
    expect(claimCall.data.deliveredAt).toBeNull();
    const finalUpdateCall =
      prisma.noCommitDigestRun.update.mock.calls[
        prisma.noCommitDigestRun.update.mock.calls.length - 1
      ][0];
    expect(finalUpdateCall.data.deliveredAt).toBeInstanceOf(Date);
  });

  it('records a failed run and throws when no webhook ref is configured', async () => {
    // A misconfigured tenant (no ref set on the notifications row) is a
    // failed delivery too, not a silent throw past the run record.
    const { service, teams, prisma } = build();
    prisma.tenantConfiguration.findUnique.mockResolvedValue({
      values: { dailyDigestEnabled: true },
      secretRefs: {},
    });

    await expect(service.runNoCommitDigest('tenant_a')).rejects.toThrow(
      /teamsWebhookRef/,
    );

    expect(teams.postAdaptiveCard).not.toHaveBeenCalled();
    const finalUpdateCall =
      prisma.noCommitDigestRun.update.mock.calls[
        prisma.noCommitDigestRun.update.mock.calls.length - 1
      ][0];
    expect(finalUpdateCall.data.outcome).toBe('failed');
    expect(finalUpdateCall.data.deliveredAt).toBeNull();
  });
});

describe('NotificationsService run trigger and actor', () => {
  it('records a cron run as `cron`, audited as the system', async () => {
    const { service, prisma, audit } = build();

    await service.runNoCommitDigest('tenant_a', { trigger: 'cron' });

    expect(prisma.noCommitDigestRun.create.mock.calls[0][0].data.trigger).toBe(
      'cron',
    );
    const entry = audit.record.mock.calls[0][0];
    expect(entry.actorType).toBe('system');
    expect(entry.actorId).toBeUndefined();
    expect(entry.metadata.trigger).toBe('cron');
  });

  it('defaults to `manual` and names the admin who asked for the run', async () => {
    const { service, prisma, audit } = build();

    await service.runNoCommitDigest('tenant_a', { actorUserId: 'user_1' });

    expect(prisma.noCommitDigestRun.create.mock.calls[0][0].data.trigger).toBe(
      'manual',
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: 'user',
        actorId: 'user_1',
        metadata: expect.objectContaining({ trigger: 'manual' }),
      }),
    );
  });

  it('overwrites the trigger when a manual re-run replaces an earlier row', async () => {
    // A forced re-send of a cron-sent day is the admin's send now; the row
    // must say so rather than keep claiming the cron posted it.
    const { service, prisma } = build({ existing: { outcome: 'sent' } });

    await service.runNoCommitDigest('tenant_a', {
      force: true,
      actorUserId: 'user_1',
    });

    expect(prisma.noCommitDigestRun.update.mock.calls[0][0].data.trigger).toBe(
      'manual',
    );
  });

  it('writes no row and no trigger on a dry run', async () => {
    const { service, prisma } = build();

    await service.runNoCommitDigest('tenant_a', {
      dryRun: true,
      trigger: 'cron',
    });

    expect(prisma.noCommitDigestRun.create).not.toHaveBeenCalled();
    expect(prisma.noCommitDigestRun.update).not.toHaveBeenCalled();
  });
});

describe('NotificationsService.listRuns', () => {
  it('reads only the given tenant, newest first, without the named list', async () => {
    const { service, prisma } = build();

    await service.listRuns('tenant_a', 5);

    const args = prisma.noCommitDigestRun.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ tenantId: 'tenant_a' });
    expect(args.orderBy).toEqual({ createdAt: 'desc' });
    expect(args.take).toBe(5);
    expect(args.select.trigger).toBe(true);
    expect(args.select.flagged).toBeUndefined();
  });

  it.each([
    [0, 1],
    [500, 30],
  ])('clamps a limit of %d to %d', async (limit, take) => {
    const { service, prisma } = build();

    await service.listRuns('tenant_a', limit);

    expect(prisma.noCommitDigestRun.findMany.mock.calls[0][0].take).toBe(take);
  });
});

describe('NotificationsService.tenantsToDigest', () => {
  it('includes only tenants with the digest enabled, a webhook ref, and a roster', async () => {
    const { service, prisma } = build();
    prisma.tenantConfiguration.findMany.mockResolvedValue([
      {
        tenantId: 'tenant_enabled',
        values: { dailyDigestEnabled: true },
        secretRefs: { teamsWebhookRef: TEAMS_WEBHOOK_REF },
      },
      {
        tenantId: 'tenant_no_ref',
        values: { dailyDigestEnabled: true },
        secretRefs: {},
      },
      {
        tenantId: 'tenant_disabled',
        values: { dailyDigestEnabled: false },
        secretRefs: { teamsWebhookRef: TEAMS_WEBHOOK_REF },
      },
      {
        tenantId: 'tenant_empty_roster',
        values: { dailyDigestEnabled: true },
        secretRefs: { teamsWebhookRef: TEAMS_WEBHOOK_REF },
      },
    ]);
    prisma.trackedDeveloper.count.mockImplementation(
      async ({ where }: { where: { tenantId: string } }) =>
        where.tenantId === 'tenant_enabled' ? 3 : 0,
    );

    const tenants = await service.tenantsToDigest();

    expect(tenants).toEqual(['tenant_enabled']);
  });
});
