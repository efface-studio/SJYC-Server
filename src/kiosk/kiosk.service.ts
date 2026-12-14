import { env } from '../config/env';
import { Injectable } from '@nestjs/common';
import { Prisma, type User } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppException } from '../common/app-exception';
import { checkActivity } from '../operations/developer-controls';
import { partySize, type Party } from '../rentals/rental-input';
import { todayKst } from '../shared/lib/format';
import { buildSlots } from '../shared/domain/space';
import { ProgramsService, lockProgram } from '../programs/programs.service';
import { AttendanceService } from '../attendance/attendance.service';

const conflict = (message: string) => new AppException('CONFLICT', message);
const nowTime = () =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date());
const active = { in: ['pending', 'approved'] as ('pending' | 'approved')[] };
const instant = (day: string, time: string) => Date.parse(day + 'T' + time + ':00+09:00');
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
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        reservations: {
          where: { date: day, status: active, checkedOutAt: null },
          select: { startTime: true, endTime: true, checkedInAt: true },
        },
      },
    });
    return spaces.map((s) => ({
      id: s.id,
      name: s.name,
      floor: s.floor,
      description: s.description,
      capacity: s.capacity,
      slots: buildSlots(day, []).map((slot) => {
        const r = s.reservations.find((r) => r.startTime < slot.end && r.endTime > slot.start);
        const state =
          slot.end <= time
            ? '시간경과'
            : !s.reservable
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
  async reserve(user: User, spaceId: string, starts: string[], party: Party, quote = false) {
    await checkActivity(this.db, 'spaces');
    const day = todayKst(),
      year = Number(day.slice(0, 4));
    const age = user.birthDate
      ? year -
        user.birthDate.getUTCFullYear() -
        (day.slice(5) < user.birthDate.toISOString().slice(5, 10) ? 1 : 0)
      : user.birthYear
        ? year - user.birthYear
        : null;
    if (age === null || age < 9 || age > 24)
      throw conflict(
        '시설 현장 신청은 만 9~24세 청소년 회원이 이용할 수 있습니다. 생년월일을 확인해 주세요.',
      );
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${user.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "Space" WHERE id=${spaceId} FOR UPDATE`;
      const s = await tx.space.findUnique({ where: { id: spaceId } });
      const headcount = 1 + partySize(party),
        now = nowTime();
      if (!s?.reservable || headcount > s.capacity)
        throw conflict('공간 이용 가능 여부와 수용 인원을 확인해 주세요.');
      const records = await tx.spaceReservation.findMany({
        where: { date: day, status: active, OR: [{ spaceId }, { userId: user.id }] },
      });
      const mine = records.filter((r) => r.userId === user.id && r.spaceId === spaceId);
      const hours = (r: (typeof mine)[number]) =>
        r.kioskUse && !['reservation', 'charged'].includes(r.kioskUse)
          ? 0
          : (instant(day, r.endTime) - instant(day, r.startTime)) / 3600000;
      const remaining = Math.max(
        0,
        env().KIOSK_DAILY_SPACE_HOURS - mine.reduce((sum, r) => sum + hours(r), 0),
      );
      const free = Math.max(
        0,
        env().KIOSK_DAILY_WALK_INS - mine.filter((r) => r.kioskUse === 'single').length,
      );
      const exhausted =
        mine.filter((r) => r.checkedInAt && r.startTime <= now).reduce((sum, r) => sum + hours(r), 0) >=
        env().KIOSK_DAILY_SPACE_HOURS;
      const slots = buildSlots(
        day,
        records.filter((r) => !r.checkedOutAt),
      );
      const selected = slots.filter(
        (slot) => starts.includes(slot.start) && slot.available && slot.end > now,
      );
      if (selected.length !== starts.length)
        throw conflict('이미 이용 중이거나 신청할 수 없는 시간이 있습니다. 시간을 다시 선택해 주세요.');
      const entries = selected.map((slot) => {
        const current = slot.start <= now;
        const linked = selected.some((other) => other.start === slot.end);
        const kind = !current
          ? 'reservation'
          : linked
            ? 'linked'
            : exhausted
              ? 'spent'
              : free
                ? 'single'
                : 'charged';
        return {
          spaceId,
          userId: user.id,
          date: day,
          applicantName: user.name,
          phone: user.phone ?? '',
          purpose: '키오스크 현장 시설 이용',
          status: 'approved' as const,
          headcount,
          startTime: slot.start,
          endTime: slot.end,
          companions: party,
          kioskUse: kind,
          checkedInAt: current ? new Date() : null,
        };
      });
      const cost = entries.filter((e) => ['reservation', 'charged'].includes(e.kioskUse)).length;
      if (cost > remaining)
        throw conflict('남은 예약 가능 시간은 ' + remaining + '시간입니다. 시간대를 다시 선택해 주세요.');
      const message = s.name + ' ' + starts.slice().sort().join(', ') + ' 이용을 신청했습니다.';
      if (!quote) {
        await tx.spaceReservation.createMany({ data: entries });
        if (
          entries.some((e) => e.checkedInAt) &&
          !(await tx.centerVisit.findFirst({ where: { userId: user.id, day, exitedAt: null } }))
        ) {
          await tx.centerVisit.create({ data: { userId: user.id, day, requestId: crypto.randomUUID() } });
        }
      }
      return { message, remaining, free, cost, walkIn: entries.some((e) => e.checkedInAt) };
    });
  }
  async bookings(userId: string) {
    const rows = await this.db.spaceReservation.findMany({
      where: { userId, date: { gte: todayKst() }, status: active, checkedOutAt: null },
      include: { space: true },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
    });
    return rows
      .filter((r) => instant(r.date, r.endTime) > Date.now())
      .map((r) => ({
        id: r.id,
        label: r.space.name,
        detail: r.date + ' ' + r.startTime + '–' + r.endTime,
        started: !!r.checkedInAt && instant(r.date, r.startTime) <= Date.now(),
        canStart:
          r.status === 'approved' && !r.checkedInAt && instant(r.date, r.startTime) - 1800000 <= Date.now(),
      }));
  }
  async startBooking(userId: string, id: string) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${userId} FOR UPDATE`;
      const seed = await tx.spaceReservation.findFirst({ where: { id, userId } });
      if (!seed) throw new AppException('NOT_FOUND');
      await tx.$queryRaw`SELECT id FROM "Space" WHERE id=${seed.spaceId} FOR UPDATE`;
      const r = await tx.spaceReservation.findFirst({
        where: { id, userId, status: 'approved', checkedInAt: null, checkedOutAt: null },
      });
      if (!r || instant(r.date, r.endTime) <= Date.now()) throw conflict('처리 가능한 예약이 없습니다.');

      if (r.status !== 'approved' || r.checkedInAt || instant(r.date, r.startTime) - 1800000 > Date.now())
        throw conflict('확정된 예약 시간 30분 전부터 이용할 수 있습니다.');
      const later = await tx.spaceReservation.findMany({
        where: {
          userId,
          spaceId: r.spaceId,
          date: r.date,
          status: 'approved',
          checkedInAt: null,
          checkedOutAt: null,
          startTime: { gte: r.endTime },
        },
        orderBy: { startTime: 'asc' },
      });
      const ids = [id];
      let end = r.endTime;
      for (const next of later) {
        if (next.startTime !== end) break;
        ids.push(next.id);
        end = next.endTime;
      }
      const saved = await tx.spaceReservation.updateMany({
        where: { id: { in: ids }, userId, status: 'approved', checkedInAt: null, checkedOutAt: null },
        data: { checkedInAt: new Date() },
      });
      if (saved.count !== ids.length) throw conflict('예약 상태가 변경되었습니다.');

      if (!(await tx.centerVisit.findFirst({ where: { userId, day: todayKst(), exitedAt: null } })))
        await tx.centerVisit.create({ data: { userId, day: todayKst(), requestId: crypto.randomUUID() } });
      return { message: '시설 이용을 시작했습니다.' };
    });
  }
  async finishBookings(userId: string, ids: string[]) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM "SpaceReservation" WHERE "userId"=${userId} AND id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
      );
      const rows = await tx.spaceReservation.findMany({
        where: { id: { in: ids }, userId, status: active, checkedOutAt: null },
      });
      if (rows.length !== ids.length || rows.some((r) => instant(r.date, r.endTime) <= Date.now()))
        throw conflict('처리할 수 없는 예약이 있습니다. 내역을 다시 확인해 주세요.');
      const now = new Date();
      const leave = rows
        .filter((r) => r.checkedInAt && instant(r.date, r.startTime) <= +now)
        .map((r) => r.id);
      await tx.spaceReservation.updateMany({
        where: { id: { in: leave }, userId },
        data: { checkedOutAt: now },
      });
      await tx.spaceReservation.updateMany({
        where: { id: { in: ids.filter((id) => !leave.includes(id)) }, userId },
        data: { status: 'cancelled', checkedInAt: null },
      });
      return { message: '선택한 ' + ids.length + '건의 취소·퇴실을 완료했습니다.' };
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
