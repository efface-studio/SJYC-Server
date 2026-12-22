import type { User as UserRow } from '@prisma/client';
import type { ConsentRecord, User } from '../shared/domain/types';

/** DB 행 → 응답용 회원 (비밀번호 해시 등은 내보내지 않는다) */
export function toUser(
  u: UserRow & { managedClubIds?: string[]; permissionScope?: string[] },
  managedClubIds: string[] = u.managedClubIds ?? [],
): User {
  return {
    id: u.id,
    email: u.kioskOnly ? '' : u.email,
    memberNo: u.memberNo,
    pendingApproval: !!u.guardianConsentAt && !u.guardianApprovedAt,
    name: u.name,
    phone: u.phone,
    birthYear: u.birthYear,
    roles: u.roles,
    status: u.status,
    emailVerified: u.emailVerified,
    providers: u.providers,
    consents: u.consents as unknown as ConsentRecord[],
    createdAt: u.createdAt.toISOString(),
    managedClubIds,
    permissionScope: u.permissionScope,
  };
}

/** 생년월일 전체와 실적용 정보는 로그인한 회원에게만 내려준다. */
export function toSelf(u: Parameters<typeof toUser>[0]): User {
  return {
    ...toUser(u),
    birthDate: u.birthDate?.toISOString().slice(0, 10) ?? null,
    sex: u.sex,
    residence: u.residence,
  };
}
