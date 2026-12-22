import { z } from 'zod';
import { todayKst } from '../lib/format';

export function ageOn(birth: string, day = todayKst()) {
  return Number(day.slice(0, 4)) - Number(birth.slice(0, 4)) - Number(day.slice(5) < birth.slice(5));
}

export const needsGuardian = (birth: string) => z.iso.date().safeParse(birth).success && ageOn(birth) < 14;
export const memberNoSchema = z.string().regex(/^\d{8}$/, '회원번호 8자리를 입력해 주세요.');
export const companionSchema = z
  .array(memberNoSchema)
  .max(299)
  .refine((values) => new Set(values).size === values.length, '같은 회원번호를 두 번 입력할 수 없습니다.');
export const readCompanions = (value: string) =>
  value
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
export const realBirthDate = z.iso
  .date({ error: '실제 이용자의 생년월일을 입력해 주세요.' })
  .refine((d) => d >= '1920-01-01' && d <= todayKst(), '생년월일을 확인해 주세요.');
export const memberName = z
  .string()
  .trim()
  .min(2)
  .max(40)
  .regex(/^[\p{L}\p{M}][\p{L}\p{M} .·'-]*$/u, '이름은 숫자 없이 문자로 입력해 주세요.');

export const memberFields = {
  birthDate: realBirthDate,
  sex: z.enum(['남', '여'], { error: '성별을 선택해 주세요.' }),
  residence: z.enum(['중구', '타지역'], { error: '중구 거주 여부를 선택해 주세요.' }),
  guardianName: z.string().trim().max(40).optional(),
  guardianRelation: z.string().trim().max(20).optional(),
  guardianConsent: z
    .union([z.literal('on'), z.boolean()])
    .optional()
    .transform((v) => v === true || v === 'on'),
};
export function checkGuardian(
  input: { birthDate: string; guardianName?: string; guardianRelation?: string; guardianConsent?: boolean },
  ctx: z.RefinementCtx,
) {
  if (!needsGuardian(input.birthDate)) return;
  if (!memberName.safeParse(input.guardianName).success)
    ctx.addIssue({ code: 'custom', path: ['guardianName'], message: '법정대리인의 성명을 입력해 주세요.' });
  if (!input.guardianRelation || !/^[\p{L}\p{M} ]+$/u.test(input.guardianRelation))
    ctx.addIssue({
      code: 'custom',
      path: ['guardianRelation'],
      message: '법정대리인과의 관계를 입력해 주세요.',
    });
  if (!input.guardianConsent)
    ctx.addIssue({
      code: 'custom',
      path: ['guardianConsent'],
      message: '만 14세 미만은 법정대리인 동의가 필요합니다.',
    });
}
export const memberProfileSchema = z.object(memberFields).superRefine(checkGuardian);
export type MemberProfile = z.infer<typeof memberProfileSchema>;
export interface MembershipResult {
  memberNo: string | null;
  pendingApproval: boolean;
}
export const membershipGuide =
  '만 14세 미만은 법정대리인이 직접 동의한 후 센터에서 증빙을 확인하고 승인해야 가입이 완료됩니다.';
