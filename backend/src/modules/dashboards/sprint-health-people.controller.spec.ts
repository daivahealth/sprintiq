import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Role } from '../../common/auth/role.enum';
import { ROLES_KEY } from '../../common/auth/roles.decorator';
import {
  SprintHealthPeopleController,
  cleanName,
} from './sprint-health-people.controller';

/**
 * Sprint Health → People: the admin-only, editable list Efforts shows.
 * Admin-only and tenant-scoped are conditions of ADR-0014, pinned here.
 */
describe('SprintHealthPeopleController', () => {
  const user = { userId: 'u1', tenantId: 't1', roles: ['admin'] } as never;

  function setup(
    existing: { id: string; nameKey: string; active: boolean }[] = [],
  ) {
    const prisma = {
      sprintHealthPerson: {
        findMany: jest.fn().mockResolvedValue(existing),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const people = {
      resolve: jest.fn().mockResolvedValue([
        { id: 'b', name: 'Zed' },
        { id: 'a', name: 'ANBUVEL S' },
      ]),
      directory: jest.fn().mockResolvedValue([
        { key: 'login:2', accountId: 'acc-2', names: ['Zed'] },
        { key: 'name:x', accountId: null, names: ['No Id'] },
        { key: 'login:1', accountId: 'acc-1', names: ['Anbuvel S'] },
      ]),
    };
    const controller = new SprintHealthPeopleController(
      prisma as never,
      people as never,
    );
    return { controller, prisma, people };
  }

  it.each(['list', 'jiraAccounts', 'add', 'update', 'remove'] as const)(
    '%s is restricted to the admin role',
    (method) => {
      expect(
        Reflect.getMetadata(
          ROLES_KEY,
          SprintHealthPeopleController.prototype[method],
        ),
      ).toEqual([Role.ADMIN]);
    },
  );

  it('lists A–Z by name, for the calling tenant', async () => {
    const { controller, people } = setup();
    const out = await controller.list(user);
    expect(people.resolve).toHaveBeenCalledWith('t1');
    expect(out.items.map((p) => p.name)).toEqual(['ANBUVEL S', 'Zed']);
  });

  it('offers only accounts with an id to pin, A–Z', async () => {
    const { controller } = setup();
    const out = await controller.jiraAccounts(user);
    expect(out.accounts).toEqual([
      { accountId: 'acc-1', name: 'Anbuvel S' },
      { accountId: 'acc-2', name: 'Zed' },
    ]);
  });

  it('adds a pasted list: blanks dropped, repeats and names already listed skipped, removed names restored', async () => {
    const { controller, prisma } = setup([
      { id: 'old', nameKey: 'arjunshaji', active: false },
      { id: 'live', nameKey: 'arvindpandey', active: true },
    ]);
    const out = await controller.add(user, {
      names: [
        '  ADARSH   NAIK ',
        '',
        'Adarsh Naik',
        'ARJUN SHAJI',
        'ARVIND PANDEY',
        ' . ',
      ],
    });
    expect(out).toEqual({
      added: 1,
      restored: 1,
      skipped: [
        { name: 'Adarsh Naik', reason: 'repeated in this list' },
        { name: '.', reason: 'no letters or digits' },
        { name: 'ARVIND PANDEY', reason: 'already on the list' },
      ],
    });
    expect(
      prisma.sprintHealthPerson.findMany.mock.calls[0][0].where.tenantId,
    ).toBe('t1');
    expect(
      prisma.sprintHealthPerson.create.mock.calls[0][0].data,
    ).toMatchObject({
      tenantId: 't1',
      name: 'ADARSH NAIK',
      nameKey: 'adarshnaik',
      createdByUserId: 'u1',
    });
    expect(prisma.sprintHealthPerson.updateMany).toHaveBeenCalledWith({
      where: { id: 'old', tenantId: 't1' },
      data: { active: true, name: 'ARJUN SHAJI' },
    });
  });

  it('pins and unpins a Jira account, scoped to the tenant', async () => {
    const { controller, prisma } = setup();
    await controller.update(user, 'e1', { jiraAccountId: 'acc-1' });
    expect(prisma.sprintHealthPerson.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'e1', tenantId: 't1', active: true },
      data: { jiraAccountId: 'acc-1' },
    });
    await controller.update(user, 'e1', { jiraAccountId: null });
    expect(prisma.sprintHealthPerson.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'e1', tenantId: 't1', active: true },
      data: { jiraAccountId: null },
    });
  });

  it('refuses a rename onto a name already on the list', async () => {
    const { controller, prisma } = setup();
    prisma.sprintHealthPerson.findFirst.mockResolvedValue({ active: true });
    await expect(
      controller.update(user, 'e1', { name: 'Arvind Pandey' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(
      prisma.sprintHealthPerson.findFirst.mock.calls[0][0].where,
    ).toMatchObject({
      tenantId: 't1',
      nameKey: 'arvindpandey',
    });
  });

  it('removes softly, and 404s an entry of another tenant or already removed', async () => {
    const { controller, prisma } = setup();
    await controller.remove(user, 'e1');
    expect(prisma.sprintHealthPerson.updateMany).toHaveBeenCalledWith({
      where: { id: 'e1', tenantId: 't1', active: true },
      data: { active: false },
    });
    prisma.sprintHealthPerson.updateMany.mockResolvedValue({ count: 0 });
    await expect(controller.remove(user, 'other')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('rejects a null name with a 400, not a crash', async () => {
    const { controller } = setup();
    await expect(
      controller.update(user, 'e1', { name: null as unknown as string }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('cleans names: trims and collapses whitespace', () => {
    expect(cleanName('  SHIVAM   . ')).toBe('SHIVAM .');
  });
});
