import { z } from 'zod';
export const id = z.string().min(1).max(100);
const count = z.number().int().min(0).max(99);
export const partySchema = z
  .array(
    z.object({
      age: z.enum(['유아', '초등학생', '중학생', '고등학생', '학교밖청소년', '20~24세', '성인']),
      male: count,
      female: count,
    }),
  )
  .max(7)
  .refine((rows) => new Set(rows.map((r) => r.age)).size === rows.length, '연령대를 확인해 주세요.');
export type Party = z.infer<typeof partySchema>;
export const partySize = (party: Party) => party.reduce((sum, row) => sum + row.male + row.female, 0);
export const guestSchema = z.object({
  name: z.string().trim().min(1).max(40),
  birthDate: z.iso
    .date()
    .refine((day) => day <= new Date().toISOString().slice(0, 10), '생년월일을 확인해 주세요.'),
  phone: z
    .string()
    .regex(/^01\d-?\d{3,4}-?\d{4}$/)
    .transform((v) => v.replace(/-/g, '')),
});
export const guestApplicantSchema = guestSchema.extend({ sex: z.enum(['남', '여']) });
export const loanSchema = z.object({
  requestId: z.uuid(),
  itemId: id,
  quantity: z.number().int().min(1).max(99),
  linkedId: id.optional(),
  party: partySchema.default([]),
  replaceId: id.optional(),
});
export type LoanInput = z.infer<typeof loanSchema>;
export const itemSchema = z.object({
  name: z.string().trim().min(1).max(100),
  category: z.string().trim().min(1).max(60),
  description: z.string().trim().max(1200),
  stock: z.number().int().min(0).max(999),
  maxQuantity: z.number().int().min(1).max(99),
  durationMinutes: z.number().int().min(1).max(1440),
  pickupMinutes: z.number().int().min(1).max(1440),
  pickup: z.string().trim().min(1).max(100),
  returnPlace: z.string().trim().min(1).max(100),
  linkedIds: z.array(id).max(30).default([]),
  published: z.boolean(),
  membersOnly: z.boolean(),
  selfService: z.boolean(),
});
export type ItemInput = z.infer<typeof itemSchema>;
