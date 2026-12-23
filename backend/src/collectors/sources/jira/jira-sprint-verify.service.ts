import { Injectable, Logger } from '@nestjs/common';
import { Connection } from '@prisma/client';
import { SecretsService } from '../../../common/secrets/secrets.service';
import { PrismaService } from '../../../database/prisma.service';
import { JiraClient, JiraSearchIssue } from './jira.client';

/**
 * Read-only re-collection of one sprint's Sub-tasks and Bugs from Jira, for
 * the sprint verification (ADR-0017), and of one issue for its drill-down.
 *
 * BC-1 because it calls a source system. It writes nothing — no raw event,
 * envelope, cursor or domain row — so its answer is evidence about the
 * pipeline, never input to it. Connections are always looked up with the
 * tenant in the query (`jira-sprint-reconciler.service.ts` reads one by id
 * alone; this service does not copy that).
 */

/** One Jira issue in the sprint, as Jira states it now. */
export interface JiraSprintIssue {
  key: string;
  /** `subtask` (any sub-task-level type) or `bug` (a type named exactly "Bug"), as the collector maps them. */
  type: 'subtask' | 'bug' | 'other';
  projectKey: string;
  status: string;
  statusCategory: string | null;
  resolvedAt?: string;
  /**
   * When its status category last changed: for a done issue, when it was done.
   * Sub-tasks here are finished without a resolution, so `resolvedAt` alone
   * says nothing about them.
   */
  categoryChangedAt?: string;
  assigneeAccountId?: string;
  assigneeName?: string;
  /** Jira's last change to it. Carrying an issue over does not move this. */
  updatedAt?: string;
}

export type JiraUnverifiedReason =
  | 'jira_rate_limited'
  | 'jira_failed'
  | 'jira_request_budget'
  | 'jira_time_budget'
  | 'jira_no_connection';

export interface JiraSprintSnapshot {
  issues: JiraSprintIssue[];
  /** False when any page was not read; the issue list is then a floor. */
  complete: boolean;
  unverified: { reason: JiraUnverifiedReason; detail: string }[];
  requests: number;
  /** SprintIQ's last successful Jira sync; a later change is not an error yet. */
  syncedThrough: string | null;
}

/** An issue as the drill-down shows it, read live and never stored. */
export interface JiraIssueDetail {
  key: string;
  summary: string;
  type: string;
  status: string;
  statusCategory: string | null;
  projectKey: string;
  parentKey?: string;
  assigneeName?: string;
  resolvedAt?: string;
  url: string;
}

const PAGE_SIZE = 100;
const SPRINT_FIELDS = [
  'issuetype',
  'assignee',
  'status',
  'project',
  'resolutiondate',
  'updated',
  'statuscategorychangedate',
];
const DETAIL_FIELDS = [...SPRINT_FIELDS, 'summary', 'parent'];
/** Jira project keys: letters, digits and underscores, starting with a letter. */
const PROJECT_KEY = /^[A-Z][A-Z0-9_]+$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

export function sprintVerifyJiraMaxRequests(): number {
  const raw = Number(process.env.SPRINT_VERIFY_JIRA_MAX_REQUESTS);
  return Number.isInteger(raw) && raw > 0 ? raw : 200;
}

@Injectable()
export class JiraSprintVerifyService {
  private readonly logger = new Logger(JiraSprintVerifyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: SecretsService,
    private readonly client: JiraClient,
  ) {}

  /**
   * The sprint's Sub-tasks and Bugs in the projects in scope, as Jira's own
   * `sprint = X` returns them — which includes issues carried over from or
   * to another sprint. Stops at the first 429, at the request budget, or at
   * the deadline, and says so.
   */
  async readSprint(input: {
    tenantId: string;
    connectionId: string;
    sprintExternalId: string;
    projects: string[];
    deadline: number;
  }): Promise<JiraSprintSnapshot> {
    const out: JiraSprintSnapshot = {
      issues: [],
      complete: false,
      unverified: [],
      requests: 0,
      syncedThrough: null,
    };
    const creds = await this.credentials(input.tenantId, input.connectionId);
    if (!creds) {
      out.unverified.push({
        reason: 'jira_no_connection',
        detail:
          'No active Jira connection with a stored credential holds this sprint.',
      });
      return out;
    }
    out.syncedThrough = creds.lastSyncAt?.toISOString() ?? null;
    if (!/^\d+$/.test(input.sprintExternalId)) {
      out.unverified.push({
        reason: 'jira_failed',
        detail: `"${input.sprintExternalId}" is not a Jira sprint id.`,
      });
      return out;
    }
    const projects = input.projects.filter((p) => PROJECT_KEY.test(p));
    const jql = [
      `sprint = ${input.sprintExternalId}`,
      projects.length > 0 ? `project in (${projects.join(', ')})` : null,
      'issuetype in (subTaskIssueTypes(), "Bug")',
    ]
      .filter(Boolean)
      .join(' AND ');
    const max = sprintVerifyJiraMaxRequests();
    let pageToken: string | undefined;
    for (;;) {
      if (Date.now() > input.deadline) {
        out.unverified.push({
          reason: 'jira_time_budget',
          detail:
            'The verification ran out of time (SPRINT_VERIFY_TIME_BUDGET_MS) before Jira was fully read.',
        });
        return out;
      }
      if (out.requests >= max) {
        out.unverified.push({
          reason: 'jira_request_budget',
          detail: `Stopped after ${max} Jira requests (SPRINT_VERIFY_JIRA_MAX_REQUESTS).`,
        });
        return out;
      }
      out.requests += 1;
      const page = await this.client.searchIssues(
        creds.siteUrl,
        creds.email,
        creds.apiToken,
        { jql, maxResults: PAGE_SIZE, fields: SPRINT_FIELDS, pageToken },
      );
      if (page.rateLimitedUntil) {
        out.unverified.push({
          reason: 'jira_rate_limited',
          detail: `Jira rate-limited the connection until ${page.rateLimitedUntil.toISOString()}.`,
        });
        return out;
      }
      if (page.failed) {
        out.unverified.push({
          reason: 'jira_failed',
          detail: `Jira did not answer the search "${jql}".`,
        });
        return out;
      }
      for (const issue of page.issues) {
        const mapped = toSprintIssue(issue);
        if (mapped) out.issues.push(mapped);
      }
      if (!page.nextPageToken) {
        out.complete = true;
        this.logger.log(
          `sprint verify jira tenant=${input.tenantId} sprint=${input.sprintExternalId} issues=${out.issues.length} requests=${out.requests}`,
        );
        return out;
      }
      pageToken = page.nextPageToken;
    }
  }

  /** One issue for the drill-down. Undefined when it cannot be read. */
  async describeIssue(
    tenantId: string,
    key: string,
  ): Promise<JiraIssueDetail | undefined> {
    if (!ISSUE_KEY.test(key)) return undefined;
    const connection = await this.prisma.connection.findFirst({
      where: { tenantId, sourceSystem: 'jira', status: 'active' },
      orderBy: { createdAt: 'asc' },
    });
    const creds = connection
      ? await this.credentialsOf(tenantId, connection)
      : undefined;
    if (!creds) return undefined;
    const page = await this.client.searchIssues(
      creds.siteUrl,
      creds.email,
      creds.apiToken,
      { jql: `key = ${key}`, maxResults: 1, fields: DETAIL_FIELDS },
    );
    const issue = page.issues[0];
    if (!issue) return undefined;
    const f = issue.fields as IssueFields;
    return {
      key: issue.key,
      summary: f.summary ?? '',
      type: f.issuetype?.name ?? '',
      status: f.status?.name ?? '',
      statusCategory: f.status?.statusCategory?.key ?? null,
      projectKey: f.project?.key ?? '',
      ...(f.parent?.key ? { parentKey: f.parent.key } : {}),
      ...(f.assignee?.displayName
        ? { assigneeName: f.assignee.displayName }
        : {}),
      ...(f.resolutiondate ? { resolvedAt: f.resolutiondate } : {}),
      url: `${creds.siteUrl.replace(/\/$/, '')}/browse/${issue.key}`,
    };
  }

  private async credentials(tenantId: string, connectionId: string) {
    const connection = await this.prisma.connection.findFirst({
      where: { id: connectionId, tenantId, sourceSystem: 'jira' },
    });
    return connection ? this.credentialsOf(tenantId, connection) : undefined;
  }

  private async credentialsOf(tenantId: string, connection: Connection) {
    const config = (connection.config ?? {}) as {
      siteUrl?: string;
      email?: string;
    };
    if (!config.siteUrl || !config.email) return undefined;
    const apiToken = await this.secrets.resolve(tenantId, connection.secretRef);
    if (!apiToken) return undefined;
    return {
      siteUrl: config.siteUrl,
      email: config.email,
      apiToken,
      lastSyncAt: connection.lastSyncAt,
    };
  }
}

interface IssueFields {
  summary?: string;
  issuetype?: { name?: string; subtask?: boolean };
  status?: { name?: string; statusCategory?: { key?: string } };
  project?: { key?: string };
  parent?: { key?: string };
  assignee?: { accountId?: string; displayName?: string } | null;
  resolutiondate?: string | null;
  statuscategorychangedate?: string | null;
  updated?: string;
}

/** The collector's type mapping (`TYPE_MAP`), narrowed to what the tile counts. */
export function toSprintIssue(
  issue: JiraSearchIssue,
): JiraSprintIssue | undefined {
  if (!issue.key) return undefined;
  const f = issue.fields as IssueFields;
  const type = f.issuetype?.subtask
    ? 'subtask'
    : f.issuetype?.name === 'Bug'
      ? 'bug'
      : 'other';
  return {
    key: issue.key,
    type,
    projectKey: f.project?.key ?? issue.key.split('-')[0],
    status: f.status?.name ?? 'unknown',
    statusCategory: f.status?.statusCategory?.key ?? null,
    ...(f.resolutiondate ? { resolvedAt: f.resolutiondate } : {}),
    ...(f.statuscategorychangedate
      ? { categoryChangedAt: f.statuscategorychangedate }
      : {}),
    ...(f.assignee?.accountId
      ? { assigneeAccountId: f.assignee.accountId }
      : {}),
    ...(f.assignee?.displayName
      ? { assigneeName: f.assignee.displayName }
      : {}),
    ...(f.updated ? { updatedAt: f.updated } : {}),
  };
}
