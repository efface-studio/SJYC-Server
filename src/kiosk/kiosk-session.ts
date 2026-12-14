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
  async member(req: Request) {
    const device = await this.device(req);
    const userId = await this.redis.getex(this.key(req, device), 'EX', 120);
    const user = userId && (await this.db.user.findFirst({ where: { id: userId, status: 'active' } }));
    if (!user) throw new AppException('UNAUTHENTICATED', '이용 시간이 끝났습니다. 다시 로그인해 주세요.');
    return user;
  }
  async logout(req: Request) {
    const device = await this.device(req);
    await this.redis.del(this.key(req, device));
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
