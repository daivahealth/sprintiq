import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { Role } from '../../common/auth/role.enum';
import { Roles } from '../../common/auth/roles.decorator';
import { newId } from '../../common/id';
import { AuthUser } from '../../common/tenancy/tenant-context.service';
import { PrismaService } from '../../database/prisma.service';
import { personNameKey } from '../../metrics/sprint-health-people';
import { SprintHealthPeopleService } from '../../metrics/sprint-health-people.service';

/** Longest name accepted — a resource sheet's name, not a paragraph. */
const NAME_MAX = 120;
/** Most names one paste may add. */
const BULK_MAX = 500;

class AddPeopleDto {
  @IsArray()
  @ArrayMaxSize(BULK_MAX)
  @IsString({ each: true })
  @MaxLength(NAME_MAX, { each: true })
  names!: string[];
}

class UpdatePersonDto {
  @IsOptional()
  @IsString()
  @MaxLength(NAME_MAX)
  name?: string;

  /** A Jira account id to pin, or `null` to go back to matching by name. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  jiraAccountId?: string | null;
}

/** Trims and collapses inner whitespace; the stored name is what is shown. */
export function cleanName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Sprint Health → People (2026-12-02, ADR-0014 amendment): Sprint Health's own
 * editable list of people — who the admin-only Efforts page shows.
 *
 * Separate from the digest's tracked roster (`TrackedDevelopersController`) on
 * purpose: who a daily commit digest evaluates and whose Jira hours Sprint
 * Health shows are different decisions, and editing one must not change the
 * other.
 *
 * Entries are names; each is matched to Jira at read time
 * (`SprintHealthPeopleService`). The list answers with that match, so an admin
 * sees which names Efforts can show and which need an account pinned.
 *
 * Admin-only. Every mutation is audited by the global `AuditInterceptor`;
 * removal is soft so it stays on record.
 */
@Controller('dashboards/sprint-health/people')
export class SprintHealthPeopleController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly people: SprintHealthPeopleService,
  ) {}

  /** The live list, A–Z by name, each with its Jira match. */
  @Roles(Role.ADMIN)
  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const items = (await this.people.resolve(user.tenantId)).sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
    return {
      items,
      count: items.length,
      computedAt: new Date().toISOString(),
    };
  }

  /**
   * Every Jira account SprintIQ has seen with an account id, A–Z — the
   * choices for pinning an entry. Names and ids only; no figures.
   */
  @Roles(Role.ADMIN)
  @Get('jira-accounts')
  async jiraAccounts(@CurrentUser() user: AuthUser) {
    const accounts = (await this.people.directory(user.tenantId))
      .filter((a) => a.accountId)
      .map((a) => ({
        accountId: a.accountId as string,
        name: a.names[0] ?? (a.accountId as string),
      }))
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) ||
          a.accountId.localeCompare(b.accountId),
      );
    return { accounts };
  }

  /**
   * Add names — one or a pasted list. A name already on the list (same
   * normalized key) is skipped; one removed earlier is put back.
   */
  @Roles(Role.ADMIN)
  @Post()
  async add(@CurrentUser() user: AuthUser, @Body() dto: AddPeopleDto) {
    const wanted = new Map<string, string>();
    const skipped: { name: string; reason: string }[] = [];
    for (const raw of dto.names) {
      const name = cleanName(raw);
      if (!name) {
        continue;
      }
      const nameKey = personNameKey(name);
      if (!nameKey) {
        skipped.push({ name, reason: 'no letters or digits' });
      } else if (wanted.has(nameKey)) {
        skipped.push({ name, reason: 'repeated in this list' });
      } else {
        wanted.set(nameKey, name);
      }
    }

    const existing = await this.prisma.sprintHealthPerson.findMany({
      where: { tenantId: user.tenantId, nameKey: { in: [...wanted.keys()] } },
      select: { id: true, nameKey: true, active: true },
    });
    const byKey = new Map(existing.map((row) => [row.nameKey, row]));

    let added = 0;
    let restored = 0;
    for (const [nameKey, name] of wanted) {
      const row = byKey.get(nameKey);
      if (row?.active) {
        skipped.push({ name, reason: 'already on the list' });
      } else if (row) {
        await this.prisma.sprintHealthPerson.updateMany({
          where: { id: row.id, tenantId: user.tenantId },
          data: { active: true, name },
        });
        restored++;
      } else {
        await this.prisma.sprintHealthPerson.create({
          data: {
            id: newId(),
            tenantId: user.tenantId,
            name,
            nameKey,
            createdByUserId: user.userId,
          },
        });
        added++;
      }
    }
    return { added, restored, skipped };
  }

  /** Rename an entry, or pin it to a Jira account (`null` unpins). */
  @Roles(Role.ADMIN)
  @Patch(':id')
  async update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: UpdatePersonDto,
  ) {
    const data: {
      name?: string;
      nameKey?: string;
      jiraAccountId?: string | null;
    } = {};
    if (dto.name !== undefined) {
      if (typeof dto.name !== 'string') {
        throw new BadRequestException('A name needs letters or digits.');
      }
      const name = cleanName(dto.name);
      const nameKey = personNameKey(name);
      if (!nameKey) {
        throw new BadRequestException('A name needs letters or digits.');
      }
      const clash = await this.prisma.sprintHealthPerson.findFirst({
        where: { tenantId: user.tenantId, nameKey, id: { not: id } },
        select: { active: true },
      });
      if (clash) {
        throw new ConflictException(
          clash.active
            ? 'That name is already on the list.'
            : 'That name was removed from the list earlier — add it again instead.',
        );
      }
      data.name = name;
      data.nameKey = nameKey;
    }
    if (dto.jiraAccountId !== undefined) {
      data.jiraAccountId = dto.jiraAccountId?.trim() || null;
    }
    const result = await this.prisma.sprintHealthPerson.updateMany({
      where: { id, tenantId: user.tenantId, active: true },
      data,
    });
    if (result.count === 0) {
      throw new NotFoundException('No such person on the list.');
    }
    return { id, ...data };
  }

  /** Take someone off the list. Soft — the row stays on record. */
  @Roles(Role.ADMIN)
  @Delete(':id')
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const result = await this.prisma.sprintHealthPerson.updateMany({
      where: { id, tenantId: user.tenantId, active: true },
      data: { active: false },
    });
    if (result.count === 0) {
      throw new NotFoundException('No such person on the list.');
    }
    return { id, active: false };
  }
}
