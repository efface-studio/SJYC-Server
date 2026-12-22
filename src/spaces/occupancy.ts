import { Prisma, type User, type Space, type SpaceReservation } from '@prisma/client';
import type { Tx } from '../prisma/prisma.service';
import { AppException } from '../common/app-exception';
import { ARRIVAL_GRACE_MS, clockKst, instantKst } from '../shared/domain/space';
import { programLabel } from '../reports/performance';
import { requireConfirmed } from '../users/membership';

export const active = { in: ['pending', 'approved'] satisfies SpaceReservation['status'][] };
type BookingWindow = Pick<SpaceReservation, 'date' | 'startTime' | 'endTime'>;
// 예약 시각은 변경하지 않는다. 조기 입실했다면 실제 입실 시각부터 이미 점유 중이다.
export function occupiedDuring(period: BookingWindow): Prisma.SpaceReservationWhereInput {
  return {
    date: period.date,
    endTime: { gt: period.startTime },
    checkedOutAt: null,
    status: active,
    OR: [
      { startTime: { lt: period.endTime } },
      { checkedInAt: { lt: new Date(instantKst(period.date, period.endTime)) } },
    ],
  };
}

export const released = (r: Pick<SpaceReservation, 'date' | 'startTime' | 'checkedInAt'>, now = Date.now()) =>
  !r.checkedInAt && instantKst(r.date, r.startTime) + ARRIVAL_GRACE_MS <= now;

export const noShowCancellation = (now = new Date()) => ({
  status: 'cancelled' as const,
  noShowAt: now,
  reason: '예약 시작 후 10분 미입실로 현장 이용 전환',
});

export async function lockSpace(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM "Space" WHERE id=${id} FOR UPDATE`;
  const space = await tx.space.findUnique({ where: { id, retiredAt: null } });
  if (!space) throw new AppException('NOT_FOUND');
  return space;
}

// 예약, 입실, 정정 모두 회원 ID 순서로 잠근 뒤 상태와 점유를 확인한다.
export async function lockedMembers(tx: Tx, numbers: string[], owner?: string) {
  const byNumber = { memberNo: { in: numbers } };
  const where = owner ? { OR: [{ id: owner }, byNumber] } : byNumber;
  const ids = (await tx.user.findMany({ where, select: { id: true } })).map((u) => u.id);
  if (!ids.length) return [];
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM "User" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
  );
  const members = await tx.user.findMany({ where: { ...where, id: { in: ids } } });
  if (members.length !== ids.length) throw new AppException('CONFLICT', '회원 정보를 다시 확인해 주세요.');
  return members;
}

export async function resolveParty(tx: Tx, owner: string, numbers: string[]) {
  const members = await lockedMembers(tx, numbers, owner);
  if (members.length !== 1 + numbers.length)
    throw new AppException('VALIDATION', '본인을 제외한 가입 완료 회원번호를 중복 없이 입력해 주세요.');
  for (const u of members) requireConfirmed(u);
  return members;
}

function participantFilters(ids: string[]): Prisma.SpaceReservationWhereInput[] {
  return [
    { userId: { in: ids } },
    { planned: { some: { userId: { in: ids } } }, checkedInAt: null },
    { attendees: { some: { userId: { in: ids } } } },
  ];
}

// 입실 중인 명단에 새로 합류하는 회원은 남은 이용 시간에 다른 예약이나 입실이 없어야 한다.
export async function checkAddedAttendees(
  tx: Tx,
  row: Pick<SpaceReservation, 'id' | 'date' | 'endTime' | 'checkedOutAt'>,
  ids: string[],
) {
  const now = new Date();
  if (!ids.length || row.checkedOutAt || instantKst(row.date, row.endTime) <= +now) return;
  const conflicts = await tx.spaceReservation.findMany({
    where: {
      id: { not: row.id },
      AND: [occupiedDuring({ date: row.date, startTime: clockKst(now), endTime: row.endTime })],
      OR: participantFilters(ids),
    },
    select: { date: true, startTime: true, checkedInAt: true },
  });
  if (conflicts.some((other) => !released(other, +now)))
    throw new AppException(
      'CONFLICT',
      '추가한 회원의 다른 예약 또는 이용 시간과 겹칩니다. 명단을 확인해 주세요.',
    );
}

export const plannedData = (owner: string, party: User[]) => ({
  create: party.filter((p) => p.id !== owner).map((p) => ({ userId: p.id })),
});

// 학년 구간은 실적 기준 연도와 출생 연도 차이로 구분하며 가입 연령(만 나이)과 별도로 계산한다.
export function ageGroup(birthDate: Date, date: string) {
  const years = Number(date.slice(0, 4)) - birthDate.getUTCFullYear();
  return years < 7
    ? '유아'
    : years < 13
      ? '초등'
      : years < 16
        ? '중등'
        : years < 19
          ? '고등'
          : years < 25
            ? '후기'
            : '성인';
}
export function actualData(space: Space, party: User[], date: string) {
  return {
    checkedInAt: new Date(),
    usedBranch: space.branch,
    usedCategory: space.category,
    usedSpaceName: space.name,
    usedReportProgram: programLabel(space.reportProgram),
    attendees: {
      create: party.map((u) => ({
        userId: u.id,
        ageGroup: ageGroup(u.birthDate!, date),
        sex: u.sex!,
        residence: u.residence!,
      })),
    },
  };
}

export async function checkWindow(
  tx: Tx,
  space: Space,
  party: User[],
  period: BookingWindow,
  options: { onsite?: boolean; bookingId?: string; preview?: boolean } = {},
) {
  const { date, startTime, endTime } = period;
  if (!space.reservable)
    throw new AppException('CONFLICT', '현재 이용할 수 없는 공간입니다.', { reason: 'RECRUIT_CLOSED' });
  const overlap = { date, startTime: { lt: endTime }, endTime: { gt: startTime } };
  const block = await tx.spaceBlock.findFirst({ where: { spaceId: space.id, ...overlap } });
  if (block) throw new AppException('CONFLICT', '이용불가 일정이 있습니다. 다른 시간을 선택해 주세요.');
  const ids = party.map((p) => p.id);
  const others = await tx.spaceReservation.findMany({
    where: {
      AND: [occupiedDuring(period)],
      id: options.bookingId ? { not: options.bookingId } : undefined,
      OR: [{ spaceId: space.id }, ...participantFilters(ids)],
    },
  });
  if (others.some((r) => !(options.onsite && released(r))))
    throw new AppException('CONFLICT', '공간 또는 이용자의 일정이 겹칩니다. 다른 시간을 선택해 주세요.', {
      reason: 'DUPLICATE',
    });
  if (!options.preview && others.length) {
    await tx.spaceReservation.updateMany({
      where: { id: { in: others.map((r) => r.id) }, spaceId: space.id, checkedInAt: null, status: active },
      data: noShowCancellation(),
    });
  }
}
