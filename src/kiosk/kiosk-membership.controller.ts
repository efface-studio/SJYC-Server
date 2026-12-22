import { Body, Controller, Header, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Public } from '../common/auth';
import { RateLimitService } from '../common/rate-limit';
import { AppException } from '../common/app-exception';
import { ZodPipe } from '../common/zod.pipe';
import { randomToken, hashToken } from '../auth/tokens';
import { KioskSession } from './kiosk-session';
import { RedisService } from '../redis/redis.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  checkGuardian,
  memberFields,
  memberName,
  memberNoSchema,
  realBirthDate,
} from '../shared/domain/membership';
import { membershipData, membershipResult, requireConfirmed } from '../users/membership';

const enroll = z
  .object({ ...memberFields, name: memberName, agreeTerms: z.literal(true), agreePrivacy: z.literal(true) })
  .superRefine(checkGuardian);
const lookup = z.discriminatedUnion('method', [
  z.object({ method: z.literal('qr'), code: z.string().regex(/^SJYC-M-[\w-]{43}$/) }),
  z.object({ method: z.literal('memberNo'), memberNo: memberNoSchema }),
  z.object({ method: z.literal('identity'), name: memberName, birthDate: realBirthDate }),
]);
const confirmation = z.object({ ticket: z.string().regex(/^[\w-]{43}$/), confirmed: z.literal(true) });

@Controller('kiosk/membership')
@Public()
export class KioskMembershipController {
  constructor(
    private readonly sessions: KioskSession,
    private readonly db: PrismaService,
    private readonly redis: RedisService,
    private readonly limiter: RateLimitService,
  ) {}

  @Post('signup')
  @Header('Cache-Control', 'no-store')
  async signup(@Req() req: Request, @Body(new ZodPipe(enroll)) body: z.infer<typeof enroll>) {
    const device = await this.sessions.device(req);
    if (await this.limiter.exceeded('kiosk:signup:' + device, 20, 600))
      throw new AppException('RATE_LIMITED');
    return this.db.$transaction(async (tx) => {
      const name = body.name.normalize();
      const key = hashToken(JSON.stringify([name, body.birthDate]));
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`;
      const matches = await tx.user.count({
        where: { name, birthDate: new Date(body.birthDate), status: { not: 'withdrawn' } },
      });
      if (matches)
        throw new AppException(
          'CONFLICT',
          '같은 정보로 등록된 회원이 있습니다. 센터 직원에게 확인해 주세요.',
        );
      const now = new Date().toISOString();
      const user = await tx.user.create({
        data: {
          ...(await membershipData(tx, body)),
          name,
          kioskOnly: true,
          // 외부 메일을 발송할 수 없는 내부 식별자. 계정·비밀번호 로그인에는 쓰지 않는다.
          email: randomToken().toLowerCase() + '@kiosk.invalid',
          consents: ['terms', 'privacy'].map((key) => ({ key, required: true, agreed: true, agreedAt: now })),
        },
      });
      return membershipResult(user);
    });
  }

  @Post('lookup')
  @Header('Cache-Control', 'no-store')
  async lookup(@Req() req: Request, @Body(new ZodPipe(lookup)) body: z.infer<typeof lookup>) {
    const device = await this.sessions.device(req);
    if (await this.limiter.exceeded('kiosk:lookup:' + device, 30, 60)) throw new AppException('RATE_LIMITED');
    const filter =
      body.method === 'qr'
        ? { id: await this.redeemQR(body.code) }
        : body.method === 'memberNo'
          ? { memberNo: body.memberNo }
          : { name: body.name.normalize(), birthDate: new Date(body.birthDate) };
    const matches = await this.db.user.findMany({ where: { ...filter, status: 'active' }, take: 2 });
    const user = matches[0];
    if (!user || matches.length !== 1)
      throw new AppException(
        'NOT_FOUND',
        '회원을 확인할 수 없습니다. 다른 방법으로 조회하거나 직원에게 문의해 주세요.',
      );
    requireConfirmed(user);
    const ticket = randomToken();
    await this.redis.set('kiosk:confirm:' + device + ':' + hashToken(ticket), user.id, 'EX', 60);
    return {
      ticket,
      maskedName: user.name[0] + '*'.repeat(Math.max(1, user.name.length - 1)),
      maskedNumber: '***' + user.memberNo?.slice(-5),
    };
  }
  // 재발급 전의 QR과 이미 한 번 조회한 QR은 다시 쓸 수 없다.
  private async redeemQR(code: string) {
    const digest = hashToken(code);
    const id = await this.redis.getdel('member-qr:' + digest);
    if (!id || (await this.redis.get('member-qr:current:' + id)) !== digest)
      throw new AppException('NOT_FOUND', '만료된 회원 QR입니다. 앱에서 새로 발급해 주세요.');
    return id;
  }

  @Post('confirm')
  @Header('Cache-Control', 'no-store')
  confirm(@Req() req: Request, @Body(new ZodPipe(confirmation)) body: z.infer<typeof confirmation>) {
    return this.sessions.confirmSpaceIdentity(req, body.ticket);
  }
}
