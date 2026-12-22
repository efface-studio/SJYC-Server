import type { User } from '@prisma/client';
import type { Tx } from '../prisma/prisma.service';
import { AppException } from '../common/app-exception';
import { memberProfileSchema, needsGuardian, type MemberProfile } from '../shared/domain/membership';
import { todayKst } from '../shared/lib/format';

export const awaitingApproval = (u: Pick<User, 'guardianConsentAt' | 'guardianApprovedAt'>) =>
  !!u.guardianConsentAt && !u.guardianApprovedAt;
export function requireConfirmed(u: User) {
  if (u.status !== 'active' || awaitingApproval(u))
    throw new AppException(
      'FORBIDDEN',
      '가입 승인 후 이용할 수 있습니다. 관리자에게 법정대리인 동의 확인을 요청해 주세요.',
    );
  if (!u.memberNo || !u.birthDate || !u.sex || !u.residence)
    throw new AppException('FORBIDDEN', '내 정보에서 실제 이용자 정보를 먼저 등록해 주세요.');
}

export async function issueMemberNo(tx: Tx, year = Number(todayKst().slice(0, 4))) {
  // DB의 원자적 upsert로 동시 승인·가입에서도 같은 일련번호를 사용하지 않는다.
  const counter = await tx.memberNumberCounter.upsert({
    where: { year },
    create: { year, last: 1 },
    update: { last: { increment: 1 } },
  });
  if (counter.last > 99999)
    throw new AppException(
      'CONFLICT',
      '올해 발급 가능한 회원번호를 모두 사용했습니다. 센터에 문의해 주세요.',
    );
  return String(counter.last).padStart(5, '0') + String(year).slice(-3);
}

export async function membershipData(tx: Tx, raw: MemberProfile, existing?: User | null) {
  const profile = memberProfileSchema.safeParse(raw);
  if (!profile.success) throw new AppException('VALIDATION', profile.error.issues[0]?.message);
  const { birthDate, sex, residence, guardianName, guardianRelation } = profile.data;
  const minor = needsGuardian(birthDate);
  const year = existing
    ? Number(new Date(+existing.createdAt + 9 * 3600000).toISOString().slice(0, 4))
    : undefined;
  return {
    birthDate: new Date(birthDate),
    birthYear: Number(birthDate.slice(0, 4)),
    sex,
    residence,
    guardianName: minor ? guardianName : null,
    guardianRelation: minor ? guardianRelation : null,
    guardianConsentAt: minor ? new Date() : null,
    memberNo: minor ? null : (existing?.memberNo ?? (await issueMemberNo(tx, year))),
  };
}

export const membershipResult = (
  user: Pick<User, 'memberNo' | 'guardianConsentAt' | 'guardianApprovedAt'>,
) => ({
  memberNo: user.memberNo,
  pendingApproval: awaitingApproval(user),
});
