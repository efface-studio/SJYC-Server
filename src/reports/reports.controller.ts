import { Body, Controller, Get, Header, Param, Patch, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { User } from '@prisma/client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AppException } from '../common/app-exception';
import { CurrentUser, RequirePermission } from '../common/auth';
import { RateLimitService } from '../common/rate-limit';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { can } from '../shared/domain/permissions';
import { memberNoSchema } from '../shared/domain/membership';
import { todayKst } from '../shared/lib/format';
import { checkAddedAttendees, lockedMembers } from '../spaces/occupancy';
import { requireConfirmed } from '../users/membership';
import { bands, csv, entries, reportProgram, summarize } from './performance';
import { configured } from './templates';
import { dailyWorkbook, integratedWorkbook } from './xlsx';

const day = z.iso.date().refine((d) => d >= '1900-03-01' && d <= '9999-12-31');
const period = z
  .object({ from: day, to: day, branch: z.string().trim().max(60).optional() })
  .refine(
    (q) => q.from <= q.to && Date.parse(q.to) - Date.parse(q.from) < 366 * 86400000,
    '조회 기간은 최대 1년입니다.',
  );
const exportQuery = period.safeExtend({ format: z.enum(['csv', 'daily', 'integrated']) });
const person = z.object({
  memberNo: memberNoSchema,
  ageGroup: z.enum(bands),
  sex: z.enum(['남', '여']),
  residence: z.enum(['중구', '타지역']),
});
const correction = z
  .object({
    revision: z.number().int().min(0),
    reason: z.string().trim().min(2).max(150),
    program: z.string().trim().min(1).max(120),
    people: z.array(person).max(300),
    void: z.boolean(),
  })
  .refine((q) => q.void || q.people.length > 0, '실제 이용자 또는 실적 무효 여부를 확인해 주세요.')
  .refine((q) => new Set(q.people.map((p) => p.memberNo)).size === q.people.length, '중복된 회원번호입니다.');
const selection = {
  id: true,
  revision: true,
  date: true,
  checkedInAt: true,
  checkedOutAt: true,
  usedBranch: true,
  usedCategory: true,
  usedSpaceName: true,
  usedReportProgram: true,
  spaceId: true,
  attendees: { select: { userId: true, ageGroup: true, sex: true, residence: true } },
} as const;
const unavailable = () =>
  new AppException('CONFLICT', '다른 관리자가 수정했습니다. 최신 실적을 다시 확인해 주세요.');

@Controller('admin/usage')
@RequirePermission('space.manage')
export class ReportsController {
  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
  ) {}

  private rows(q: z.infer<typeof period>) {
    return this.db.spaceReservation.findMany({
      where: {
        date: { gte: q.from, lte: q.to },
        usedBranch: q.branch || undefined,
        checkedInAt: { not: null },
        voidedAt: null,
        attendees: { some: {} },
      },
      select: selection,
      orderBy: [{ date: 'desc' }, { checkedInAt: 'desc' }, { id: 'asc' }],
    });
  }
  @Get()
  @Header('Cache-Control', 'no-store')
  async stats(@Query(new ZodPipe(period)) q: z.infer<typeof period>) {
    const rows = await this.rows(q);
    return {
      templatesAvailable: configured,
      groups: summarize(rows),
      records: rows.map(({ attendees, ...r }) => ({ ...r, count: attendees.length })),
    };
  }

  @Get('export')
  @Header('Cache-Control', 'no-store')
  async download(
    @CurrentUser() actor: User,
    @Query(new ZodPipe(exportQuery)) q: z.infer<typeof exportQuery>,
    @Res() res: Response,
  ) {
    const { format, to } = q;
    const isCsv = format === 'csv';
    if (!isCsv && (await this.limits.exceeded('usage:export:' + actor.id, 12, 60)))
      throw new AppException('RATE_LIMITED');
    const year = to.slice(0, 4),
      month = to.slice(0, 7);
    const end =
      format === 'daily'
        ? new Date(Date.UTC(Number(year), Number(to.slice(5, 7)), 0)).toISOString().slice(0, 10)
        : to;
    const rows = await this.rows({ ...q, from: isCsv ? q.from : year + '-01-01', to: end });
    const data = isCsv
      ? csv(rows)
      : format === 'daily'
        ? await dailyWorkbook(month, entries(rows))
        : await integratedWorkbook(to, entries(rows));
    const name = isCsv
      ? '시설이용실적_' + q.from + '_' + to + '.csv'
      : format === 'daily'
        ? month + ' 전체실적.xlsx'
        : '중구청소년센터_' + to + '_통합실적관리.xlsx';
    await this.audit.record(actor, {
      action: 'usage.export',
      targetType: 'space',
      targetId: 'report',
      summary: name + ' · ' + rows.length + '건',
    });
    res.setHeader(
      'Content-Type',
      isCsv ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name));
    res.send(data);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  async detail(@CurrentUser() actor: User, @Param('id') id: string) {
    if (!can(actor, 'member.manage')) throw new AppException('FORBIDDEN');
    const row = await this.db.spaceReservation.findFirst({
      where: { id, voidedAt: null, checkedInAt: { not: null }, attendees: { some: {} } },
      select: {
        revision: true,
        date: true,
        usedBranch: true,
        usedSpaceName: true,
        usedReportProgram: true,
        attendees: {
          select: { ageGroup: true, residence: true, sex: true, user: { select: { memberNo: true } } },
        },
      },
    });
    if (!row) throw new AppException('NOT_FOUND');
    return {
      revision: row.revision,
      date: row.date,
      branch: row.usedBranch,
      space: row.usedSpaceName,
      program: row.usedReportProgram,
      people: row.attendees.map(({ user, ...p }) => ({ ...p, memberNo: user.memberNo })),
    };
  }

  @Patch(':id')
  async correct(
    @CurrentUser() actor: User,
    @Param('id') id: string,
    @Body(new ZodPipe(correction)) input: z.infer<typeof correction>,
  ) {
    if (!can(actor, 'member.manage')) throw new AppException('FORBIDDEN');
    reportProgram(input.program);
    return this.db.$transaction(async (tx) => {
      const row = await tx.spaceReservation.findFirst({
        where: { id, checkedInAt: { not: null }, voidedAt: null, attendees: { some: {} } },
        select: { ...selection, endTime: true },
      });
      if (!row || row.revision !== input.revision) throw unavailable();
      const members = input.void
        ? []
        : await lockedMembers(
            tx,
            input.people.map((p) => p.memberNo),
          );
      const previous = new Set(row.attendees.map((p) => p.userId));
      const added: string[] = [];
      const after = input.void
        ? []
        : input.people.map(({ memberNo, ...person }) => {
            const found = members.find((u) => u.memberNo === memberNo);
            if (!found) throw new AppException('VALIDATION', '회원번호를 확인해 주세요.');
            if (!previous.has(found.id)) {
              requireConfirmed(found);
              added.push(found.id);
            }
            return { ...person, userId: found.id };
          });
      await checkAddedAttendees(tx, row, added);
      const changed = await tx.spaceReservation.updateMany({
        where: { id, revision: input.revision, voidedAt: null },
        data: {
          revision: { increment: 1 },
          usedReportProgram: input.program,
          voidedAt: input.void ? new Date() : null,
        },
      });
      if (changed.count !== 1) throw unavailable();
      if (!input.void)
        await tx.spaceReservation.update({
          where: { id },
          data: { attendees: { deleteMany: {}, create: after } },
        });
      await this.audit.record(
        actor,
        {
          action: input.void ? 'usage.void' : 'usage.correct',
          targetType: 'reservation',
          targetId: id,
          summary:
            todayKst() +
            ' 실적 정정 · ' +
            row.attendees.length +
            '명 → ' +
            after.length +
            '명 · ' +
            input.reason,
        },
        tx,
        {
          before: JSON.stringify({ program: row.usedReportProgram, people: row.attendees }),
          after: JSON.stringify({ program: input.program, people: after, void: input.void }),
        },
      );
      return { updated: true, count: after.length };
    });
  }
}
