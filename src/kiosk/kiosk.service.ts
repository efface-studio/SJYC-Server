import { env } from '../config/env';
import { Injectable } from '@nestjs/common';
import { Prisma, type User } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppException } from '../common/app-exception';
import { checkActivity } from '../operations/developer-controls';
import { partySize, type Party } from '../rentals/rental-input';
import { todayKst } from '../shared/lib/format';
import { buildSlots, clockKst as nowTime, instantKst as instant, overlaps } from '../shared/domain/space';
import { ageOn } from '../shared/domain/membership';
import { requireConfirmed } from '../users/membership';
import {
  active,
  actualData,
  checkWindow,
  lockSpace,
  plannedData,
  released,
  resolveParty,
} from '../spaces/occupancy';
import { ProgramsService, lockProgram } from '../programs/programs.service';
import { AttendanceService } from '../attendance/attendance.service';

const conflict = (message: string) => new AppException('CONFLICT', message);
@Injectable()
export class KioskService {
  constructor(
    private readonly db: PrismaService,
    private readonly programs: ProgramsService,
    private readonly attendance: AttendanceService,
  ) {}
  async visit(user: User, exit: boolean, requestId: string) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${user.id} FOR UPDATE`;
      const open = await tx.centerVisit.findFirst({
        where: { userId: user.id, day: todayKst(), exitedAt: null },
      });
      if (exit) {
        if (!open) throw conflict('오늘 입장 기록이 없습니다.');
        await tx.centerVisit.update({ where: { id: open.id }, data: { exitedAt: new Date() } });
      } else {
        if (open) throw conflict('이미 입장한 상태입니다.');
        await tx.centerVisit.create({ data: { userId: user.id, requestId, day: todayKst() } });
      }
      return { message: exit ? '퇴장했습니다. 다음에 또 만나요.' : '입장했습니다. 즐거운 시간 보내세요.' };
    });
  }
  async guestVisit(requestId: string, containsYouth: boolean, party: Party) {
    if (!partySize(party)) throw conflict('방문 인원을 입력해 주세요.');
    await this.db.centerVisit.createMany({
      data: [{ requestId, containsYouth, party, day: todayKst() }],
      skipDuplicates: true,
    });
    return { message: '방문 인원을 기록했습니다.' };
  }
  async board() {
    const day = todayKst(),
      time = nowTime();
    const spaces = await this.db.space.findMany({
      where: { retiredAt: null },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        blocks: { where: { date: day } },
        reservations: {
          where: { date: day, status: active, checkedOutAt: null },
          select: { date: true, startTime: true, endTime: true, checkedInAt: true },
        },
      },
    });
    return spaces.map((s) => ({
      id: s.id,
      name: s.name,
      branch: s.branch,
      maxHours: s.maxHours,
      floor: s.floor,
      description: s.description,
      capacity: s.capacity,
      slots: buildSlots(day, []).map((slot) => {
        const blocked = s.blocks.some((b) => overlaps(slot.start, slot.end, b.startTime, b.endTime));
        const r = s.reservations.find(
          (r) =>
            slot.start < r.endTime &&
            (r.startTime < slot.end || (r.checkedInAt && nowTime(r.checkedInAt) < slot.end)) &&
            !(slot.start <= time && released(r)),
        );
        const state =
          slot.end <= time
            ? '시간경과'
            : !s.reservable || blocked
              ? '이용불가'
              : r?.checkedInAt
                ? '이용중'
                : r
                  ? '예약'
                  : '이용가능';
        return { ...slot, state };
      }),
    }));
  }
  async reserve(user: User, spaceId: string, starts: string[], numbers: string[], quote = false) {
    await checkActivity(this.db, 'spaces');
    requireConfirmed(user);
    const day = todayKst(),
      age = ageOn(user.birthDate!.toISOString().slice(0, 10), day);
    if (age < 9 || age > 24) throw conflict('시설 현장 신청은 만 9~24세 청소년 회원이 이용할 수 있습니다.');
    return this.db.$transaction(async (tx) => {
      const s = await lockSpace(tx, spaceId);
      const party = await resolveParty(tx, user.id, numbers);
      const now = nowTime();
      const selected = buildSlots(day, []).filter((slot) => starts.includes(slot.start) && slot.end > now);
      if (
        !selected.length ||
        selected.length !== starts.length ||
        selected.some((slot, i) => i > 0 && selected[i - 1]?.end !== slot.start)
      )
        throw conflict('연속된 이용 가능 시간대를 선택해 주세요.');
      if (selected.length > s.maxHours)
        throw conflict('이 공간은 최대 ' + s.maxHours + '시간까지 이용할 수 있습니다.');
      const startTime = selected[0]!.start,
        endTime = selected.at(-1)!.end;
      const current = startTime <= now;
      const mine = await tx.spaceReservation.findMany({
        where: { date: day, status: active, userId: user.id, spaceId },
      });
      const used = mine.reduce(
        (sum, r) =>
          sum +
          (instant(day, r.endTime) - instant(day, r.startTime)) / 3600000 -
          Number(['linked', 'spent', 'single'].includes(r.kioskUse ?? '')),
        0,
      );
      const remaining = Math.max(0, env().KIOSK_DAILY_SPACE_HOURS - used);
      const free = Math.max(
        0,
        env().KIOSK_DAILY_WALK_INS - mine.filter((r) => r.kioskUse === 'single').length,
      );
      const exhausted =
        mine
          .filter((r) => r.checkedInAt && r.startTime <= now)
          .reduce(
            (total, r) =>
              total +
              (instant(day, r.endTime) - instant(day, r.startTime)) / 3600000 -
              Number(['linked', 'spent', 'single'].includes(r.kioskUse ?? '')),
            0,
          ) >= env().KIOSK_DAILY_SPACE_HOURS;
      const kioskUse = !current
        ? 'reservation'
        : selected.length > 1
          ? 'linked'
          : exhausted
            ? 'spent'
            : free
              ? 'single'
              : 'charged';
      const cost = selected.length - Number(['linked', 'spent', 'single'].includes(kioskUse));
      if (cost > remaining)
        throw conflict('남은 예약 가능 시간은 ' + remaining + '시간입니다. 시간대를 다시 선택해 주세요.');
      await checkWindow(tx, s, party, { date: day, startTime, endTime }, { onsite: current, preview: quote });
      if (!quote) {
        await tx.spaceReservation.create({
          data: {
            spaceId,
            userId: user.id,
            date: day,
            startTime,
            endTime,
            applicantName: user.name,
            phone: user.phone ?? '',
            purpose: '키오스크 현장 시설 이용',
            status: 'approved',
            headcount: party.length,
            kioskUse,
            planned: plannedData(user.id, party),
            ...(current ? actualData(s, party, day) : {}),
          },
        });
        if (current) await this.recordVisit(tx, user.id, day);
      }
      return {
        message:
          s.name +
          ' ' +
          startTime +
          '–' +
          endTime +
          (current ? ' 이용을 시작했습니다.' : ' 예약을 확정했습니다.'),
        remaining,
        free,
        cost,
        walkIn: current,
      };
    });
  }
  private async recordVisit(tx: Prisma.TransactionClient, userId: string, day: string) {
    if (!(await tx.centerVisit.findFirst({ where: { userId, day, exitedAt: null } })))
      await tx.centerVisit.create({ data: { userId, day, requestId: crypto.randomUUID() } });
  }
  async bookings(user: User, limited: boolean) {
    requireConfirmed(user);
    const rows = await this.db.spaceReservation.findMany({
      where: {
        userId: user.id,
        date: limited ? todayKst() : { gte: todayKst() },
        status: active,
        checkedOutAt: null,
      },
      include: { space: true, planned: { select: { user: { select: { name: true, memberNo: true } } } } },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
    });
    return rows
      .filter((r) => instant(r.date, r.endTime) > Date.now() && !released(r))
      .map((r) => ({
        id: r.id,
        label: r.space.branch + ' · ' + r.space.name,
        detail: r.date + ' ' + r.startTime + '–' + r.endTime,
        started: !!r.checkedInAt,
        canCancel: !limited,
        canStart: !r.checkedInAt && instant(r.date, r.startTime) - 1800000 <= Date.now(),
        planned: r.planned.map((p) => p.user.name[0] + '** · ***' + p.user.memberNo?.slice(-5)),
      }))
      .filter((r) => !limited || r.started || r.canStart);
  }
  async startBooking(userId: string, id: string, numbers: string[]) {
    await checkActivity(this.db, 'spaces');
    return this.db.$transaction(async (tx) => {
      const seed = await tx.spaceReservation.findFirst({ where: { id, userId } });
      if (!seed) throw new AppException('NOT_FOUND');
      const space = await lockSpace(tx, seed.spaceId);
      const party = await resolveParty(tx, userId, numbers);
      const r = await tx.spaceReservation.findFirst({
        where: { id, userId, status: active, checkedInAt: null, checkedOutAt: null },
      });
      if (!r || released(r) || instant(r.date, r.endTime) <= Date.now())
        throw conflict('입실 가능한 예약이 없습니다. 빈 공간은 현장 이용을 신청해 주세요.');
      if (instant(r.date, r.startTime) - 1800000 > Date.now())
        throw conflict('예약 시간 30분 전부터 이용할 수 있습니다.');
      if (instant(r.date, r.endTime) - instant(r.date, r.startTime) > space.maxHours * 3600000)
        throw conflict('최대 이용시간을 초과했습니다.');
      const startTime = nowTime() < r.startTime ? nowTime() : r.startTime;
      await checkWindow(tx, space, party, { ...r, startTime }, { bookingId: id });
      const saved = await tx.spaceReservation.update({
        where: { id, checkedInAt: null, checkedOutAt: null, status: active },
        data: { status: 'approved', ...actualData(space, party, r.date) },
      });
      await this.recordVisit(tx, userId, r.date);
      return { message: space.name + ' · ' + party.length + '명 이용을 시작했습니다.', id: saved.id };
    });
  }
  async finishBookings(userId: string, ids: string[], limited = false) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM "SpaceReservation" WHERE "userId"=${userId} AND id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
      );
      const rows = await tx.spaceReservation.findMany({
        where: { id: { in: ids }, userId, status: active, checkedOutAt: null },
      });
      if (
        rows.length !== ids.length ||
        rows.some(
          (r) => released(r) || (limited && !r.checkedInAt) || instant(r.date, r.endTime) <= Date.now(),
        )
      )
        throw conflict('처리할 수 없는 예약이 있습니다. 내역을 다시 확인해 주세요.');
      const now = new Date();
      const leave = rows.filter((r) => r.checkedInAt).map((r) => r.id);
      await tx.spaceReservation.updateMany({
        where: { id: { in: leave }, userId },
        data: { checkedOutAt: now },
      });
      await tx.spaceReservation.updateMany({
        where: { id: { in: ids.filter((id) => !leave.includes(id)) }, userId },
        data: { status: 'cancelled', checkedInAt: null },
      });
      const message = [
        leave.length && '퇴실 ' + leave.length + '건',
        ids.length > leave.length && '예약 취소 ' + (ids.length - leave.length) + '건',
      ]
        .filter(Boolean)
        .join(', ');
      return { message: message + '을 처리했습니다.' };
    });
  }
  private async checkProgramDesk(id: string) {
    await checkActivity(this.db, 'programs');
    const program = await this.db.program.findFirst({
      where: { id, status: 'published' },
      select: { category: { select: { group: true, name: true } } },
    });
    if (!program) throw new AppException('NOT_FOUND');
    if ((program.category.group + program.category.name).includes('교육문화'))
      throw conflict('교육문화 강좌는 1층 안내 데스크에서 신청해 주세요.');
  }
  async enroll(user: User, id: string, wait: boolean) {
    await this.checkProgramDesk(id);
    if (!wait) {
      await this.programs.apply(user, id, {
        phone: user.phone ?? '',
        note: '키오스크 회원 신청',
        agreePrivacy: 'on',
      });
      return { message: '프로그램 신청을 접수했습니다.' };
    }
    return this.db.$transaction(async (tx) => {
      const p = await lockProgram(tx, id);
      const now = new Date();
      if (
        !p?.waitlistEnabled ||
        p.status !== 'published' ||
        p.recruitStartsAt > now ||
        p.recruitEndsAt < now ||
        p.appliedCount < p.capacity
      )
        throw conflict('현재 대기 신청을 받지 않습니다.');
      if (
        await tx.programApplication.count({
          where: { programId: id, userId: user.id, status: { in: ['approved', 'submitted'] } },
        })
      )
        throw conflict('이미 신청한 프로그램입니다.');
      const entry = await tx.programWait.upsert({
        where: { programId_userId: { programId: id, userId: user.id } },
        create: { programId: id, userId: user.id },
        update: {},
      });
      const position = await tx.programWait.count({
        where: { programId: id, createdAt: { lte: entry.createdAt } },
      });
      return { message: '대기 ' + position + '번으로 접수했습니다.' };
    });
  }
  async onsite(id: string, party: Party, requestId: string) {
    await this.checkProgramDesk(id);
    const count = partySize(party);
    return this.db.$transaction(async (tx) => {
      const p = await lockProgram(tx, id);
      const now = new Date();
      if (await tx.onsiteGroup.findFirst({ where: { id: requestId, programId: id } }))
        return { message: '현장 신청을 접수했습니다.' };
      if (
        !p?.onsiteEnabled ||
        p.status !== 'published' ||
        p.startsAt > now ||
        p.endsAt <= now ||
        !count ||
        p.capacity - p.appliedCount < count
      )
        throw conflict('현장 신청 가능 시간과 남은 인원을 확인해 주세요.');
      await tx.onsiteGroup.create({ data: { id: requestId, programId: id, party, count } });
      await tx.program.update({ where: { id }, data: { appliedCount: { increment: count } } });
      return { message: count + '명의 현장 신청을 접수했습니다.' };
    });
  }
  async applications(userId: string) {
    const apps = (await this.programs.mine(userId))
      .filter((a) => a.cancellable)
      .map((a) => ({ id: a.id, label: a.programTitle, detail: '접수번호 ' + a.receiptNo }));
    const waits = await this.programs.waiting(userId);
    return [...apps, ...waits.map((w) => ({ id: 'wait-' + w.id, label: w.title, detail: '대기 신청' }))];
  }
  async cancelApplication(userId: string, id: string) {
    if (id.startsWith('wait-')) {
      await this.programs.cancelWait(userId, id.slice(5));
    } else await this.programs.cancel(userId, id);
    return { message: '프로그램 신청을 취소했습니다.' };
  }
  async sessions(userId: string) {
    const rows = await this.db.attendanceRecord.findMany({
      where: {
        userId,
        status: null,
        session: {
          targetType: 'program',
          date: todayKst(),
          checkInClosesAt: { gt: new Date() },
          checkInCode: { not: null },
        },
      },
      include: { session: true },
    });
    return rows.map((r) => ({ id: r.sessionId, label: r.session.targetName, detail: r.session.title }));
  }
  async attend(userId: string, id: string) {
    const s = await this.db.attendanceSession.findFirst({
      where: { id, targetType: 'program', date: todayKst(), records: { some: { userId, status: null } } },
    });
    if (!s?.checkInCode || !s.checkInClosesAt) throw conflict('출석할 수 있는 회차가 없습니다.');
    await this.attendance.checkIn(userId, s.checkInCode, {
      targetType: 'program',
      id,
      expires: s.checkInClosesAt,
    });
    return { message: '출석을 확인했습니다.' };
  }
}
