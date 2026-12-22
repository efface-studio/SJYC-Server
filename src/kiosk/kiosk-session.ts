import { requireConfirmed } from '../users/membership';
import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { AuthService } from '../auth/auth.service';
import { hashToken, randomToken } from '../auth/tokens';
import { AppException } from '../common/app-exception';
import { clientIp, RateLimitService } from '../common/rate-limit';
import { env, isProd } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import type { z } from 'zod';
import type { guestSchema } from '../rentals/rental-input';

const cookie = 'sjyc_kiosk_device';
@Injectable()
export class KioskSession {
  constructor(
    private readonly redis: RedisService,
    private readonly db: PrismaService,
    private readonly auth: AuthService,
    private readonly limiter: RateLimitService,
  ) {}
  async pair(req: Request, res: Response, key: string) {
    if (await this.limiter.exceeded('kiosk:pair:' + clientIp(req), 10, 900))
      throw new AppException('RATE_LIMITED');
    const configured = env().KIOSK_SETUP_KEY;
    if (!configured || !timingSafeEqual(Buffer.from(hashToken(key)), Buffer.from(hashToken(configured))))
      throw new AppException('FORBIDDEN', '단말기 등록 키를 확인해 주세요.');
    const token = randomToken();
    const seconds = 30 * 86400;
    await this.redis.set('kiosk:device:' + hashToken(token), '1', 'EX', seconds);
    res.cookie(cookie, token, {
      httpOnly: true,
      secure: isProd(),
      sameSite: 'strict',
      path: '/api/v1/kiosk',
      maxAge: seconds * 1000,
    });
    return { paired: true };
  }
  async device(req: Request) {
    const token = req.cookies?.[cookie];
    if (typeof token !== 'string' || !(await this.redis.exists('kiosk:device:' + hashToken(token))))
      throw new AppException('FORBIDDEN', '센터 직원에게 단말기 등록을 요청해 주세요.');
    return hashToken(token);
  }
  private key(req: Request, device: string) {
    const token = (req.get('authorization') ?? '').replace(/^Bearer /, '');
    return 'kiosk:member:' + device + ':' + hashToken(token);
  }
  async login(req: Request, phone: string, password: string) {
    const device = await this.device(req);
    const user = await this.auth.verifyKioskLogin(phone, password, clientIp(req));
    const token = randomToken();
    await this.redis.set('kiosk:member:' + device + ':' + hashToken(token), user.id, 'EX', 120);
    return { token, name: user.name };
  }
  async confirmSpaceIdentity(req: Request, ticket: string) {
    const device = await this.device(req);
    const userId = await this.redis.getdel('kiosk:confirm:' + device + ':' + hashToken(ticket));
    if (!userId)
      throw new AppException('UNAUTHENTICATED', '본인 확인 시간이 지났습니다. 다시 조회해 주세요.');
    const user = await this.db.user.findUniqueOrThrow({ where: { id: userId } });
    requireConfirmed(user);
    const token = randomToken();
    await this.redis.set('kiosk:space:' + device + ':' + hashToken(token), user.id, 'EX', 120);
    return { token, name: user.name.slice(0, 1) + '**', spaceOnly: true };
  }
  async spaceOnly(req: Request) {
    const device = await this.device(req);
    return !(await this.redis.exists(this.key(req, device)));
  }
  async member(req: Request, allowSpaceOnly = false) {
    const device = await this.device(req);
    const key = this.key(req, device);
    const userId =
      (await this.redis.getex(key, 'EX', 120)) ||
      (allowSpaceOnly
        ? await this.redis.getex(key.replace('kiosk:member:', 'kiosk:space:'), 'EX', 120)
        : null);
    const user = userId && (await this.db.user.findFirst({ where: { id: userId, status: 'active' } }));
    if (!user || (user.guardianConsentAt && !user.guardianApprovedAt))
      throw new AppException('UNAUTHENTICATED', '이용 시간이 끝났습니다. 다시 로그인해 주세요.');
    return user;
  }
  async logout(req: Request) {
    const device = await this.device(req);
    const key = this.key(req, device);
    await this.redis.del(key, key.replace('kiosk:member:', 'kiosk:space:'));
    return { closed: true };
  }
  async owner(req: Request, guest?: z.infer<typeof guestSchema>) {
    if (!guest) return { userId: (await this.member(req)).id };
    const device = await this.device(req);
    if (await this.limiter.exceeded('kiosk:guest:' + device, 60, 600)) throw new AppException('RATE_LIMITED');
    const key = await this.db.siteSettings.upsert({
      where: { id: 'kiosk:guest-key' },
      create: { id: 'kiosk:guest-key', values: randomToken(), version: 1 },
      update: {},
    });
    return {
      guestKey: createHmac('sha256', String(key.values))
        .update(JSON.stringify([guest.name.normalize(), guest.birthDate, guest.phone]))
        .digest('hex'),
    };
  }
}
