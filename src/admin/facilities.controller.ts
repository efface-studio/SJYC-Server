import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import type { User } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { CurrentUser, RequirePermission } from '../common/auth';
import { AppException } from '../common/app-exception';
import { apiInput, ZodPipe } from '../common/zod.pipe';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { programs, reportProgram } from '../reports/performance';
import { spaceFormSchema } from '../shared/domain/schemas';
import { clockKst, instantKst } from '../shared/domain/space';
import { todayKst } from '../shared/lib/format';
import { active, lockSpace, occupiedDuring, released } from '../spaces/occupancy';
import { toAdminSpace } from '../spaces/space.mapper';

const createSchema = spaceFormSchema.required({
  name: true,
  branch: true,
  category: true,
  floor: true,
  maxHours: true,
  reportProgram: true,
});
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const blockSchema = z
  .object({ date: z.iso.date(), startTime: time, endTime: time, reason: z.string().trim().min(1).max(120) })
  .refine(
    (v) => v.startTime < v.endTime && instantKst(v.date, v.endTime) > Date.now(),
    '차단 시간을 확인해 주세요.',
  );
const statusSchema = z.object({
  action: z.enum(['checkout', 'cancel']),
  reason: z.string().trim().min(1).max(150),
});
const range = z
  .object({ from: z.iso.date(), to: z.iso.date() })
  .refine((q) => q.from <= q.to, '조회 기간을 확인해 주세요.');
const conflict = (message: string) => new AppException('CONFLICT', message);
@Controller('admin')
@RequirePermission('space.manage')
export class FacilitiesController {
  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  @Get('spaces/report-programs')
  listPrograms() {
    return programs.map((p) => p.name);
  }

  @Post('spaces')
  create(
    @CurrentUser() actor: User,
    @Body(new ZodPipe(apiInput(createSchema))) data: z.infer<typeof createSchema>,
  ) {
    reportProgram(data.reportProgram);
    return this.db.$transaction(async (tx) => {
      const space = await tx.space.create({ data });
      await this.audit.record(
        actor,
        {
          action: 'space.create',
          targetType: 'space',
          targetId: space.id,
          summary: '공간 등록 · ' + space.branch + ' ' + space.name,
        },
        tx,
      );
      return toAdminSpace(space);
    });
  }

  @Delete('spaces/:id')
  remove(@CurrentUser() actor: User, @Param('id') id: string) {
    return this.db.$transaction(async (tx) => {
      const s = await lockSpace(tx, id);
      if (
        await tx.spaceReservation.findFirst({
          where: {
            spaceId: id,
            status: active,
            checkedOutAt: null,
            OR: [{ date: { gt: todayKst() } }, { date: todayKst(), endTime: { gt: clockKst() } }],
          },
        })
      )
        throw conflict('진행 중이거나 예정된 예약을 먼저 처리해 주세요.');
      await tx.space.update({ where: { id }, data: { retiredAt: new Date(), reservable: false } });
      await this.audit.record(
        actor,
        {
          action: 'space.remove',
          targetType: 'space',
          targetId: id,
          summary: '공간 삭제 · ' + s.name + ' (이전 이용 기록 보존)',
        },
        tx,
      );
      return { removed: true };
    });
  }

  @Get('spaces/:id/blocks')
  blocks(@Param('id') spaceId: string, @Query(new ZodPipe(range)) q: z.infer<typeof range>) {
    return this.db.spaceBlock.findMany({
      where: { spaceId, date: { gte: q.from, lte: q.to } },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
    });
  }

  @Post('spaces/:id/blocks')
  block(
    @CurrentUser() actor: User,
    @Param('id') spaceId: string,
    @Body(new ZodPipe(blockSchema)) data: z.infer<typeof blockSchema>,
  ) {
    return this.db.$transaction(async (tx) => {
      const space = await lockSpace(tx, spaceId);
      const overlap = {
        spaceId,
        date: data.date,
        startTime: { lt: data.endTime },
        endTime: { gt: data.startTime },
      };
      if (
        (await tx.spaceBlock.findFirst({ where: overlap })) ||
        (await tx.spaceReservation.findFirst({ where: { spaceId, ...occupiedDuring(data) } }))
      )
        throw conflict('겹치는 예약이나 이용불가 일정이 있습니다. 해당 일정을 먼저 확인해 주세요.');
      const block = await tx.spaceBlock.create({ data: { spaceId, ...data } });
      await this.audit.record(
        actor,
        {
          action: 'space.block',
          targetType: 'space',
          targetId: spaceId,
          summary: space.name + ' 이용불가 · ' + data.date + ' ' + data.startTime + '–' + data.endTime,
        },
        tx,
      );
      return block;
    });
  }

  @Delete('spaces/:id/blocks/:blockId')
  unblock(@CurrentUser() actor: User, @Param('id') spaceId: string, @Param('blockId') id: string) {
    return this.db.$transaction(async (tx) => {
      const space = await lockSpace(tx, spaceId);
      if (!(await tx.spaceBlock.deleteMany({ where: { id, spaceId } })).count)
        throw new AppException('NOT_FOUND');
      await this.audit.record(
        actor,
        {
          action: 'space.unblock',
          targetType: 'space',
          targetId: spaceId,
          summary: space.name + ' 이용불가 일정 해제',
        },
        tx,
      );
      return { removed: true };
    });
  }

  @Post('reservations/:id/status')
  manage(
    @CurrentUser() actor: User,
    @Param('id') id: string,
    @Body(new ZodPipe(statusSchema)) body: z.infer<typeof statusSchema>,
  ) {
    return this.db.$transaction(async (tx) => {
      const r = await tx.spaceReservation.findUnique({ where: { id } });
      if (!r) throw new AppException('NOT_FOUND');
      const s = await lockSpace(tx, r.spaceId);
      const cancel = body.action === 'cancel';
      if (instantKst(r.date, r.endTime) <= Date.now()) throw conflict('이미 종료된 일정입니다.');
      if (cancel && released(r)) throw conflict('입실 시간이 지나 현장 이용으로 전환되었습니다.');
      const result = await tx.spaceReservation.updateMany({
        where: { id, status: active, checkedOutAt: null, checkedInAt: cancel ? null : { not: null } },
        data: { ...(cancel ? { status: 'cancelled' } : { checkedOutAt: new Date() }), reason: body.reason },
      });
      if (!result.count) throw conflict('이미 처리된 일정입니다. 새로고침해 주세요.');
      const action = cancel ? '예약 취소' : '퇴실';
      await this.audit.record(
        actor,
        {
          action: 'reservation.' + body.action,
          targetType: 'reservation',
          targetId: id,
          summary: s.name + ' ' + action + ' · ' + body.reason,
        },
        tx,
      );
      await this.notifications.notify(
        {
          userId: r.userId,
          kind: 'reservation',
          title: '시설 이용 변경 · ' + action,
          body: s.name + ' · ' + body.reason,
          link: '/my#reservations',
        },
        tx,
      );
      return { updated: true };
    });
  }
}
