import { NotificationsService } from '../notifications/notifications.service';
import { Injectable } from '@nestjs/common';
import type { User as UserRow } from '@prisma/client';
import { AppException } from '../common/app-exception';
import { PrismaService } from '../prisma/prisma.service';
import type { ReservationInput } from '../shared/domain/schemas';
import { checkWindow, lockSpace, plannedData, resolveParty } from './occupancy';
import { buildSlots, clockKst, reservationWindowError } from '../shared/domain/space';
import type { Space, SpaceReservation, TimeSlot } from '../shared/domain/types';
import { todayKst } from '../shared/lib/format';
import { toReservation, toSpace } from './space.mapper';

const NOT_FOUND = () => new AppException('NOT_FOUND');
/** 겹침을 판단할 때 자리를 차지하는 상태 */
export const ACTIVE_RESERVATION = ['pending', 'approved'] as const;

@Injectable()
export class SpacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(): Promise<Space[]> {
    const rows = await this.prisma.space.findMany({
      where: { retiredAt: null },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return rows.map(toSpace);
  }

  async get(id: string): Promise<Space> {
    const s = await this.prisma.space.findUnique({ where: { id, retiredAt: null } });
    if (!s) throw NOT_FOUND();
    return toSpace(s);
  }

  async availability(id: string, date: string): Promise<TimeSlot[]> {
    const space = await this.get(id);
    const taken = await this.prisma.spaceReservation.findMany({
      where: { spaceId: id, date, checkedOutAt: null, status: { in: [...ACTIVE_RESERVATION] } },
      select: { startTime: true, endTime: true },
    });
    const blocks = await this.prisma.spaceBlock.findMany({ where: { spaceId: id, date } });
    const today = todayKst(),
      now = clockKst();
    return buildSlots(date, [...taken, ...blocks]).map((s) => ({
      ...s,
      available: space.reservable && s.available && (date > today || (date === today && s.start > now)),
    }));
  }

  async reserve(user: UserRow, id: string, input: ReservationInput): Promise<SpaceReservation> {
    return this.prisma.$transaction(async (tx) => {
      const s = await lockSpace(tx, id);
      const party = await resolveParty(tx, user.id, input.companionNos ?? []);
      const windowError = reservationWindowError(
        input.date,
        input.startTime,
        input.endTime,
        todayKst(),
        s.maxHours,
      );
      if (windowError)
        throw new AppException('VALIDATION', windowError, { fieldErrors: { date: windowError } });
      await checkWindow(tx, s, party, input);
      const r = await tx.spaceReservation.create({
        data: {
          spaceId: id,
          userId: user.id,
          applicantName: user.name,
          phone: input.phone.replace(/-/g, ''),
          date: input.date,
          startTime: input.startTime,
          endTime: input.endTime,
          headcount: party.length,
          status: 'approved',
          planned: plannedData(user.id, party),
          purpose: input.purpose,
        },
        include: { space: true, _count: { select: { attendees: true } } },
      });
      await this.notifications.notify(
        {
          userId: user.id,
          kind: 'reservation',
          title: '공간 예약이 확정되었습니다',
          body:
            s.branch +
            ' · ' +
            s.name +
            ' · ' +
            r.date +
            ' ' +
            r.startTime +
            '–' +
            r.endTime +
            ' · 방문 시 키오스크에서 입실해 주세요.',
          link: '/my#reservations',
        },
        tx,
      );
      return toReservation(r);
    });
  }

  async mine(userId: string): Promise<SpaceReservation[]> {
    const rows = await this.prisma.spaceReservation.findMany({
      where: { userId },
      include: { space: true, _count: { select: { attendees: true } } },
      orderBy: [{ date: 'desc' }, { startTime: 'desc' }],
    });
    return rows.map(toReservation);
  }

  async cancel(userId: string, id: string): Promise<SpaceReservation> {
    const r = await this.prisma.spaceReservation.findUnique({
      where: { id },
      include: { space: true, _count: { select: { attendees: true } } },
    });
    if (!r || r.userId !== userId) throw NOT_FOUND();
    // 상태 조건을 걸어 갱신 — 그 사이 관리자가 처리했으면 0건이 된다
    const { count } = await this.prisma.spaceReservation.updateMany({
      where: { id, status: { in: [...ACTIVE_RESERVATION] }, date: { gt: todayKst() } },
      data: { status: 'cancelled' },
    });
    if (count === 0) {
      throw new AppException('CONFLICT', '이미 지난 예약이거나 처리된 예약은 취소할 수 없습니다.', {
        reason: 'INVALID_STATE',
      });
    }
    return toReservation({ ...r, status: 'cancelled' });
  }
}
