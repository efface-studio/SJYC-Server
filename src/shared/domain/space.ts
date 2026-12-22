import type { SpaceReservation, TimeSlot } from './types';

/**
 * 공간 예약 시간 규칙 (가정 — 센터 운영 정책 확정 필요, docs/product-scope.md 참고)
 * - 예약 단위: 1시간, 오늘부터 30일 이내
 * - 예약 가능 시간: 평일 09–21시, 토요일 09–18시, 일요일·공휴일 예약 불가
 * 서버가 최종 판단하며, 이 함수는 mock 과 화면 안내가 같은 규칙을 쓰기 위한 기준이다.
 */
export const RESERVATION_HOURS: Record<number, readonly [number, number] | null> = {
  0: null,
  1: [9, 21],
  2: [9, 21],
  3: [9, 21],
  4: [9, 21],
  5: [9, 21],
  6: [9, 18],
};
export const RESERVATION_MAX_DAYS_AHEAD = 30;
export const RESERVATION_MAX_HOURS = 3;

const pad = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD 의 요일 (0=일) — 시간대와 무관하게 달력 날짜 기준 */
export function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y!, m! - 1, d! + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export const clockKst = (now = new Date()) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
export const instantKst = (day: string, time: string) => Date.parse(day + 'T' + time + ':00+09:00');

export const ARRIVAL_GRACE_MS = 10 * 60_000;

/** 일반 예약 상태와 방문 상태를 구분한다. 종료 작업이 실행되기 전에도 경계를 즉시 적용한다. */
export function reservationPhase(
  r: Pick<
    SpaceReservation,
    'status' | 'date' | 'startTime' | 'endTime' | 'checkedInAt' | 'checkedOutAt' | 'noShowAt'
  >,
  now = Date.now(),
) {
  if (r.noShowAt) return 'unclaimed';
  if (r.status !== 'approved') return r.status;
  if (r.checkedOutAt || (r.checkedInAt && instantKst(r.date, r.endTime) <= now)) return 'checkedOut';
  if (r.checkedInAt) return 'inUse';
  return instantKst(r.date, r.startTime) + ARRIVAL_GRACE_MS <= now ? 'unclaimed' : 'reserved';
}

/** 오늘 남은 시간부터 첫 예약 가능 요일을 찾는다. */
export function firstReservableDate(today: string, now = clockKst()): string {
  for (let i = 0; i <= 7; i += 1) {
    const d = addDays(today, i);
    if (buildSlots(d, []).some((slot) => i !== 0 || slot.start > now)) return d;
  }
  return addDays(today, 1);
}

export function overlaps(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function buildSlots(date: string, taken: { startTime: string; endTime: string }[]): TimeSlot[] {
  const hours = RESERVATION_HOURS[weekdayOf(date)];
  if (!hours) return [];
  const slots: TimeSlot[] = [];
  for (let h = hours[0]; h < hours[1]; h += 1) {
    const start = `${pad(h)}:00`;
    const end = `${pad(h + 1)}:00`;
    slots.push({ start, end, available: !taken.some((t) => overlaps(start, end, t.startTime, t.endTime)) });
  }
  return slots;
}

/** 예약 요청 검증. 문제가 없으면 null, 있으면 사용자 안내 문구 */
export function reservationWindowError(
  date: string,
  start: string,
  end: string,
  today: string,
  maxHours = RESERVATION_MAX_HOURS,
  now = clockKst(),
): string | null {
  if (date < today || (date === today && start <= now)) return '이미 지난 시간은 예약할 수 없습니다.';
  if (!/^([01]\d|2[0-3]):00$/.test(start) || !/^([01]\d|2[0-3]):00$/.test(end))
    return '정시부터 한 시간 단위로 예약해 주세요.';
  if (date > addDays(today, RESERVATION_MAX_DAYS_AHEAD)) {
    return `이용일은 ${RESERVATION_MAX_DAYS_AHEAD}일 이내로 선택해 주세요.`;
  }
  const hours = RESERVATION_HOURS[weekdayOf(date)];
  if (!hours) return '일요일에는 예약할 수 없습니다.';
  if (start < `${pad(hours[0])}:00` || end > `${pad(hours[1])}:00`) {
    return `해당 요일 예약 가능 시간은 ${pad(hours[0])}:00~${pad(hours[1])}:00 입니다.`;
  }
  if (start >= end) return '종료 시간은 시작 시간 이후여야 합니다.';
  const hoursUsed = Number(end.slice(0, 2)) - Number(start.slice(0, 2));
  if (hoursUsed > maxHours) return `한 번에 최대 ${maxHours}시간까지 예약할 수 있습니다.`;
  return null;
}
