import { Body, Controller, Get, Header, Param, Post, Put } from '@nestjs/common';
import type { User } from '@prisma/client';
import { z } from 'zod';
import { CurrentUser, RequirePermission } from '../common/auth';
import { ZodPipe } from '../common/zod.pipe';
import { AppException } from '../common/app-exception';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { RedisService } from '../redis/redis.service';
import { RateLimitService } from '../common/rate-limit';
import { hashToken, randomToken } from '../auth/tokens';
import { memberProfileSchema, type MemberProfile } from '../shared/domain/membership';
import { canManageUser } from '../shared/domain/permissions';
import {
  issueMemberNo,
  membershipData,
  membershipResult,
  requireConfirmed,
  awaitingApproval,
} from './membership';

const evidence = z.object({ verified: z.literal(true), method: z.enum(['서면 동의서', '방문 확인']) });
@Controller()
export class MembershipController {
  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    private readonly limiter: RateLimitService,
  ) {}

  @Put('me/membership')
  async complete(@CurrentUser() me: User, @Body(new ZodPipe(memberProfileSchema)) profile: MemberProfile) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${me.id} FOR UPDATE`;
      const row = await tx.user.findUniqueOrThrow({ where: { id: me.id } });
      if (row.status !== 'active' || awaitingApproval(row)) throw new AppException('FORBIDDEN');
      if (row.sex && row.residence && row.birthDate)
        throw new AppException('CONFLICT', '이미 등록한 이용자 정보는 센터에서 확인 후 변경할 수 있습니다.');
      if (row.birthDate && row.birthDate.toISOString().slice(0, 10) !== profile.birthDate)
        throw new AppException('VALIDATION', '기존 생년월일과 다릅니다. 센터에 문의해 주세요.');
      const data = await membershipData(tx, profile, row);
      const saved = await tx.user.update({ where: { id: me.id }, data });
      if (awaitingApproval(saved)) await tx.session.deleteMany({ where: { userId: me.id } });
      return membershipResult(saved);
    });
  }

  @Post('me/membership/qr')
  @Header('Cache-Control', 'no-store')
  async qr(@CurrentUser() me: User) {
    requireConfirmed(me);
    if (await this.limiter.exceeded('qr:' + me.id, 12, 60)) throw new AppException('RATE_LIMITED');
    const code = 'SJYC-M-' + randomToken();
    const digest = hashToken(code);
    await this.redis
      .multi()
      .set('member-qr:' + digest, me.id, 'EX', 90)
      .set('member-qr:current:' + me.id, digest, 'EX', 90)
      .exec();
    return { code, expiresAt: new Date(Date.now() + 90000).toISOString() };
  }

  @RequirePermission('member.manage')
  @Get('admin/membership/pending')
  @Header('Cache-Control', 'no-store')
  async pending() {
    return this.db.user.findMany({
      where: { status: 'active', guardianConsentAt: { not: null }, guardianApprovedAt: null, memberNo: null },
      orderBy: { guardianConsentAt: 'asc' },
      select: {
        id: true,
        name: true,
        birthDate: true,
        guardianName: true,
        guardianRelation: true,
        guardianConsentAt: true,
        kioskOnly: true,
      },
    });
  }

  @RequirePermission('member.manage')
  @Post('admin/membership/:id/approve')
  async approve(
    @CurrentUser() actor: User,
    @Param('id') id: string,
    @Body(new ZodPipe(evidence)) body: z.infer<typeof evidence>,
  ) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${id} FOR UPDATE`;
      const row = await tx.user.findUnique({ where: { id } });
      if (!row || !canManageUser(actor, row) || actor.id === row.id) throw new AppException('FORBIDDEN');
      if (
        row.status !== 'active' ||
        !awaitingApproval(row) ||
        row.memberNo ||
        !row.guardianName ||
        !row.guardianRelation ||
        !row.birthDate ||
        !row.sex ||
        !row.residence
      )
        throw new AppException('CONFLICT', '승인 대기 중인 가입 신청만 처리할 수 있습니다.');
      const memberNo = await issueMemberNo(tx);
      await tx.user.update({
        where: { id },
        data: { memberNo, guardianApprovedAt: new Date(), guardianApprovedBy: actor.id },
      });
      await this.audit.record(
        actor,
        {
          action: 'membership.approve',
          targetType: 'user',
          targetId: id,
          summary: '가입 승인 · 법정대리인 증빙 확인 (' + body.method + ')',
        },
        tx,
      );
      return { memberNo };
    });
  }
}
