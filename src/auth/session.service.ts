import { checkContact, readContact } from './login-contact';
import { effectiveScope } from '../operations/developer-controls';
import { Injectable } from '@nestjs/common';
import type { User as UserRow } from '@prisma/client';
import type { Response } from 'express';
import { can, canEnterConsole } from '../shared/domain/permissions';
import { defersOperatorContact, hasVerifiedContact } from './operator-login';
import { AppException } from '../common/app-exception';
import { env, isProd } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { hashToken, randomToken } from './tokens';

export const SESSION_COOKIE = 'sjyc_session';

/** 세션의 회원 + 담당 동아리 ID (권한 판단에 쓴다) */
export type AuthUser = UserRow & { managedClubIds: string[]; permissionScope?: string[] };

export function isTemporaryMember(user: Pick<UserRow, 'temporarySignupAt' | 'roles'>) {
  return !!user.temporarySignupAt && user.roles.length === 1 && user.roles[0] === 'member';
}

export interface ResolvedSession {
  user: AuthUser;
  expiresAt: Date;
  renewed: boolean;
  audience: 'admin' | 'user';
}

@Injectable()
export class SessionService {
  constructor(private readonly prisma: PrismaService) {}

  private ttlMs(remembered = false) {
    return (remembered ? 30 * 24 : env().SESSION_TTL_HOURS) * 3_600_000;
  }

  async create(
    userId: string,
    userAgent?: string,
    operatorLogin = false,
  ): Promise<{ token: string; expiresAt: Date }> {
    const account = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { managedClubs: { select: { clubId: true } } },
    });
    if (account.guardianConsentAt && !account.guardianApprovedAt)
      throw new AppException('FORBIDDEN', '관리자 가입 승인 대기 중입니다.');
    if (account.status !== 'active') throw new AppException('FORBIDDEN');
    if (operatorLogin) {
      const permissionScope = await effectiveScope(this.prisma, account.id, account.roles);
      const actor = {
        ...account,
        permissionScope,
        managedClubIds: account.managedClubs.map((c) => c.clubId),
      };
      if (!canEnterConsole(actor)) throw new AppException('FORBIDDEN');
    }
    const { rule } = await readContact(this.prisma, operatorLogin ? 'admin' : 'user');
    checkContact(rule, account);
    // 사용자 앱에서 발급한 쿠키와 관리자 앱에서 발급한 쿠키를 구분한다.
    const token = (operatorLogin ? 'admin.' : 'user.') + randomToken();
    const expiresAt = new Date(Date.now() + this.ttlMs());
    await this.prisma.session.create({
      data: {
        tokenHash: hashToken(token),
        userId,
        expiresAt,
        operatorLogin: operatorLogin || defersOperatorContact(account),
        userAgent: userAgent?.slice(0, 200),
      },
    });
    return { token, expiresAt };
  }

  /** 유효한 세션이면 회원을 돌려준다. 활동 중인 회원만, 절반 이상 지났으면 만료를 연장한다 */
  async resolve(token: string, remember = false): Promise<ResolvedSession | null> {
    const s = await this.prisma.session.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { include: { managedClubs: { select: { clubId: true } } } } },
    });
    if (!s || s.expiresAt.getTime() <= Date.now() || s.user.status !== 'active') return null;
    if (s.user.guardianConsentAt && !s.user.guardianApprovedAt) return null;
    const audience = token.startsWith('user.') ? 'user' : s.operatorLogin ? 'admin' : 'user';
    if (!hasVerifiedContact(s.user) && !(await readContact(this.prisma, audience)).rule) {
      if (can(s.user, 'admin.access')) {
        if (!s.operatorLogin || !defersOperatorContact(s.user)) return null;
      } else if (s.user.temporarySignupAt && (!isTemporaryMember(s.user) || s.user.managedClubs.length > 0)) {
        return null;
      }
    }
    const { managedClubs, ...row } = s.user;
    const user: AuthUser = {
      ...row,
      permissionScope: await effectiveScope(this.prisma, row.id, row.roles),
      managedClubIds: managedClubs.map((m) => m.clubId),
    };
    const remembered = s.remembered || remember;
    const ttl = this.ttlMs(remembered);
    if (remembered === s.remembered && s.expiresAt.getTime() - Date.now() >= ttl / 2) {
      return { user, audience, expiresAt: s.expiresAt, renewed: false };
    }
    const now = new Date();
    if (s.expiresAt <= now) return null;
    const expiresAt = new Date(now.getTime() + ttl);
    const updated = await this.prisma.session.updateMany({
      where: { id: s.id, expiresAt: s.expiresAt, remembered: s.remembered },
      data: { expiresAt, remembered },
    });
    // 다른 요청이 먼저 갱신하거나 로그아웃한 경우 DB의 최신 상태를 따른다.
    if (!updated.count) return this.resolve(token, remember);
    return { user, audience, expiresAt, renewed: true };
  }

  async devices(userId: string, currentToken: string) {
    const now = new Date();
    const current = hashToken(currentToken);
    const rows = await this.prisma.session.findMany({
      where: { userId, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, tokenHash: true, userAgent: true, createdAt: true, expiresAt: true },
    });
    return rows.map(({ id, tokenHash, userAgent, createdAt, expiresAt }) => {
      const agent = userAgent ?? '';
      const label = /iPhone|iPad|CFNetwork|Darwin/i.test(agent)
        ? 'Apple 기기'
        : /Android|okhttp/i.test(agent)
          ? 'Android 기기'
          : /Macintosh/i.test(agent)
            ? 'Mac'
            : /Windows/i.test(agent)
              ? 'Windows'
              : '로그인 기기';
      return {
        id,
        label,
        current: tokenHash === current,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      };
    });
  }

  async revokeDevice(userId: string, id: string, currentToken: string) {
    await this.prisma.session.deleteMany({
      where: { userId, id, tokenHash: { not: hashToken(currentToken) } },
    });
  }

  async revoke(token: string): Promise<void> {
    await this.prisma.session.deleteMany({ where: { tokenHash: hashToken(token) } });
  }

  /** 비밀번호 재설정·탈퇴·정지 시 모든 기기에서 로그아웃 */
  async revokeAll(userId: string): Promise<void> {
    await this.prisma.session.deleteMany({ where: { userId } });
  }

  setCookie(res: Response, token: string, expiresAt: Date): void {
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd(),
      domain: env().COOKIE_DOMAIN,
      path: '/',
      expires: expiresAt,
    });
  }

  clearCookie(res: Response): void {
    res.clearCookie(SESSION_COOKIE, { path: '/', domain: env().COOKIE_DOMAIN });
  }
}
