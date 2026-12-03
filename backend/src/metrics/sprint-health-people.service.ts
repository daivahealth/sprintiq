import { Injectable } from '@nestjs/common';
import { DeveloperIdentityService } from '../correlation/developer-identity.service';
import { jiraSourceKeyOf } from '../correlation/developer-identity.util';
import { PrismaService } from '../database/prisma.service';
import {
  JiraAccount,
  ResolvedPerson,
  resolveSprintHealthPeople,
} from './sprint-health-people';

/**
 * Loads Sprint Health's people list and the tenant's Jira accounts, and
 * matches one onto the other (rules: `sprint-health-people.ts`).
 *
 * The Jira "directory" is every account SprintIQ has seen: the persisted
 * Jira identities (assignees) plus every worklog author — the people logging
 * time are not all assignees. Authors are resolved with `resolveJiraPeople`,
 * which reads the persisted resolution first and runs the same ladder in
 * memory for anyone else, writing nothing (ADR-0014 "Identity").
 *
 * Every read is scoped to the calling tenant.
 */
@Injectable()
export class SprintHealthPeopleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identities: DeveloperIdentityService,
  ) {}

  async resolve(tenantId: string): Promise<ResolvedPerson[]> {
    const [entries, directory, index, watchlist] = await Promise.all([
      this.prisma.sprintHealthPerson.findMany({
        where: { tenantId, active: true },
        select: { id: true, name: true, nameKey: true, jiraAccountId: true },
      }),
      this.directory(tenantId),
      this.identities.attributionIndex(tenantId),
      this.prisma.watchlistExclusion.findMany({
        // Live only — a lapsed exclusion is not a statement about now.
        where: { tenantId, expiresAt: { gt: new Date() } },
        select: { canonicalDeveloperId: true },
      }),
    ]);
    return resolveSprintHealthPeople(entries, directory, {
      excludedDevelopers: index.excluded,
      watchlistExcluded: new Set(
        watchlist.map((row) => row.canonicalDeveloperId),
      ),
    });
  }

  /** Every Jira account the tenant has seen, resolved, one per key. */
  async directory(tenantId: string): Promise<JiraAccount[]> {
    const [assignees, authors] = await Promise.all([
      this.prisma.developerIdentity.findMany({
        where: { tenantId, sourceSystem: 'jira' },
        select: { sourceLogin: true, name: true, email: true },
      }),
      this.prisma.jiraWorklog.groupBy({
        by: ['authorLogin', 'authorName', 'authorEmail'],
        where: { tenantId },
      }),
    ]);
    const seen = [
      ...assignees.map((row) => ({
        login: row.sourceLogin,
        name: row.name,
        email: row.email,
      })),
      ...authors.map((row) => ({
        login: row.authorLogin,
        name: row.authorName,
        email: row.authorEmail,
      })),
    ];

    const accounts = new Map<string, JiraAccount>();
    for (const identity of seen) {
      const key = jiraSourceKeyOf(identity);
      if (!key) {
        continue;
      }
      const account = accounts.get(key) ?? {
        key,
        accountId: identity.login ?? null,
        names: [],
        developer: null,
        excluded: false,
      };
      if (identity.name && !account.names.includes(identity.name)) {
        account.names.push(identity.name);
      }
      accounts.set(key, account);
    }

    const resolution = await this.identities.resolveJiraPeople(tenantId, seen);
    for (const account of accounts.values()) {
      const hit = resolution.get(account.key);
      account.developer = hit?.developer ?? null;
      account.excluded = hit?.excluded ?? false;
    }
    return [...accounts.values()];
  }
}
