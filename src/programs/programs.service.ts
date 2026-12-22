import type { ApplicationEditInput } from '../shared/domain/types';
import { Injectable } from '@nestjs/common';
import { Prisma, type User as UserRow } from '@prisma/client';
import { AppException } from '../common/app-exception';
import { PrismaService, type Tx } from '../prisma/prisma.service';
import { computeRecruitStatus } from '../shared/domain/program';
import type { ProgramApplyInput } from '../shared/domain/schemas';
import type {
  Page,
  Program,
  ProgramApplication,
  ProgramCategory,
  RecruitStatus,
} from '../shared/domain/types';
import { historyEntry, toApplication, toProgram } from './program.mapper';

export interface ProgramQuery {
  month?: string;
  q?: string;
  categoryId?: string;
  recruitStatus?: RecruitStatus;
  page: number;
  pageSize: number;
}

const ORDER: Record<RecruitStatus, number> = { open: 0, upcoming: 1, full: 2, closed: 3 };
const NOT_FOUND = () => new AppException('NOT_FOUND');

/** 같은 트랜잭션 안에서 프로그램 행을 잠근다 — 동시 신청·취소가 정원을 넘기지 못하게 */
export async function lockProgram(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM "Program" WHERE id = ${id} FOR UPDATE`;
  return tx.program.findUnique({ where: { id } });
}

/** 접수 번호 — DB 시퀀스로 서버가 발급한다 */
export async function nextReceiptNo(tx: Tx): Promise<string> {
  const [row] = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('program_application_receipt_seq') AS n`;
  const year = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric' }).format(
    new Date(),
  );
  return `SJYC-${year}-${String(row!.n).padStart(6, '0')}`;
}

/** 프로그램 행 잠금을 보유한 트랜잭션에서 취소된 한 자리를 접수 순서대로 배정한다. */
export async function releaseSeat(tx: Tx, programId: string) {
  const p = await tx.program.update({ where: { id: programId }, data: { appliedCount: { decrement: 1 } } });
  if (p.status !== 'published' || p.recruitEndsAt < new Date() || p.appliedCount >= p.capacity) return;
  const next = await tx.programWait.findFirst({
    where: {
      programId,
      user: {
        status: 'active',
        applications: { none: { programId, status: { in: ['submitted', 'approved'] } } },
      },
    },
    include: { user: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (!next) return;
  await tx.programApplication.create({
    data: {
      programId,
      userId: next.userId,
      receiptNo: await nextReceiptNo(tx),
      applicantName: next.user.name,
      phone: next.user.phone ?? '',
      note: '키오스크 대기 접수',
      history: [{ ...historyEntry('submitted', 'applicant') }],
    },
  });
  await tx.programWait.delete({ where: { id: next.id } });
  await tx.program.update({ where: { id: programId }, data: { appliedCount: { increment: 1 } } });
}
@Injectable()
export class ProgramsService {
  constructor(private readonly prisma: PrismaService) {}

  async categories(): Promise<ProgramCategory[]> {
    const rows = await this.prisma.programCategory.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return rows.map(({ id, name, group }) => ({ id, name, group }));
  }

  /**
   * 게시된 프로그램 — 모집 중 → 예정 → 마감 순, 같은 상태는 모집 마감일 순.
   * ponytail: 모집 상태가 시각·정원으로 계산되는 값이라 메모리에서 거른다. 프로그램이 수천 개를 넘으면 상태를 열로 두고 DB 에서 거른다.
   */
  async list(q: ProgramQuery): Promise<Page<Program>> {
    const text = q.q?.trim();
    const calendar: Prisma.ProgramWhereInput[] = [];
    if (q.month) {
      const start = new Date(q.month + '-01T00:00:00+09:00');
      const end = new Date(q.month + '-01T00:00:00Z');
      end.setUTCMonth(end.getUTCMonth() + 1);
      end.setUTCHours(-9);
      calendar.push({
        OR: [{ recruitEndsAt: { gte: start, lt: end } }, { startsAt: { lt: end }, endsAt: { gte: start } }],
      });
    }
    const rows = await this.prisma.program.findMany({
      where: {
        status: 'published',
        AND: calendar,
        ...(q.categoryId ? { categoryId: q.categoryId } : {}),
        ...(text
          ? {
              OR: [
                { title: { contains: text, mode: 'insensitive' } },
                { summary: { contains: text, mode: 'insensitive' } },
                { target: { contains: text, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
    });
    const now = new Date();
    const list = rows
      .map((p) => toProgram(p, now))
      .filter((p) => !q.recruitStatus || p.recruitStatus === q.recruitStatus)
      .sort(
        (a, b) =>
          ORDER[a.recruitStatus] - ORDER[b.recruitStatus] ||
          Date.parse(a.recruitEndsAt) - Date.parse(b.recruitEndsAt) ||
          a.id.localeCompare(b.id),
      );
    const start = (q.page - 1) * q.pageSize;
    return {
      items: list.slice(start, start + q.pageSize),
      total: list.length,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  async get(id: string): Promise<Program> {
    const p = await this.prisma.program.findUnique({ where: { id } });
    if (!p || p.status !== 'published') throw NOT_FOUND();
    return toProgram(p);
  }

  async apply(user: UserRow, id: string, input: ProgramApplyInput): Promise<ProgramApplication> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const p = await lockProgram(tx, id);
        if (!p) throw NOT_FOUND();
        const status = computeRecruitStatus(toProgram(p), new Date());
        if (p.status !== 'published' || status === 'upcoming' || status === 'closed') {
          throw new AppException('CONFLICT', '모집 기간이 아닙니다.', { reason: 'RECRUIT_CLOSED' });
        }
        const active = await tx.programApplication.findFirst({
          where: { programId: id, userId: user.id, status: { in: ['submitted', 'approved'] } },
        });
        if (active) throw duplicate();
        if (status === 'full') {
          throw new AppException('CONFLICT', '정원이 마감되었습니다.', { reason: 'CAPACITY_FULL' });
        }
        const a = await tx.programApplication.create({
          data: {
            receiptNo: await nextReceiptNo(tx),
            programId: id,
            userId: user.id,
            applicantName: user.name,
            phone: input.phone,
            note: input.note,
            history: [historyEntry('submitted', 'applicant')] as unknown as Prisma.InputJsonValue,
          },
          include: { program: true },
        });
        await tx.program.update({ where: { id }, data: { appliedCount: { increment: 1 } } });
        await tx.programWait.deleteMany({ where: { userId: user.id, programId: id } });
        return toApplication(a);
      });
    } catch (e) {
      // 부분 고유 인덱스(활동 중 신청 1건) 위반 — 동시에 두 번 누른 경우
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw duplicate();
      throw e;
    }
  }

  async editApplication(userId: string, id: string, input: ApplicationEditInput) {
    return this.prisma.$transaction(async (tx) => {
      // 같은 신청의 수정 순서를 직렬화한다. 소유자가 아닌 경우 행을 잠그지 않는다.
      await tx.$queryRaw`SELECT id FROM "ProgramApplication" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
      const row = await tx.programApplication.findFirst({
        where: { id, userId },
        include: { program: true },
      });
      if (!row) throw NOT_FOUND();
      const current = toApplication(row);
      if (current.note === input.value) return current;
      const edits = current.contentEdits ?? [];
      if (edits.length !== input.revision) {
        throw new AppException('CONFLICT', '신청 내용이 변경되었습니다. 다시 확인해 주세요.');
      }
      const updated = await tx.programApplication.update({
        where: { id },
        data: {
          note: input.value,
          contentEdits: [
            ...edits,
            { previous: current.note, next: input.value, at: new Date().toISOString() },
          ],
        },
        include: { program: true },
      });
      return toApplication(updated);
    });
  }

  async waiting(userId: string) {
    const waits = await this.prisma.programWait.findMany({
      where: { userId },
      select: { id: true, program: { select: { title: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return waits.map((row) => ({ id: row.id, title: row.program.title }));
  }

  async cancelWait(userId: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const wait = await tx.programWait.findFirst({ where: { id, userId }, select: { programId: true } });
      if (!wait) throw NOT_FOUND();
      await lockProgram(tx, wait.programId);
      const result = await tx.programWait.deleteMany({ where: { id, userId } });
      if (!result.count)
        throw new AppException('CONFLICT', '대기 상태가 변경되었습니다. 신청 내역을 확인해 주세요.');
      return { id };
    });
  }

  async mine(userId: string): Promise<ProgramApplication[]> {
    const rows = await this.prisma.programApplication.findMany({
      where: { userId },
      include: { program: true },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toApplication);
  }

  /** 본인 신청만 — 다른 사람의 신청은 존재 여부도 알려주지 않는다 */
  async mineOne(userId: string, id: string): Promise<ProgramApplication> {
    const a = await this.prisma.programApplication.findUnique({ where: { id }, include: { program: true } });
    if (!a || a.userId !== userId) throw NOT_FOUND();
    return toApplication(a);
  }

  async cancel(userId: string, id: string): Promise<ProgramApplication> {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.programApplication.findUnique({
        where: { id },
        select: { userId: true, programId: true },
      });
      if (!found || found.userId !== userId) throw NOT_FOUND();
      await lockProgram(tx, found.programId);
      const a = await tx.programApplication.findUniqueOrThrow({ where: { id }, include: { program: true } });
      if (!toApplication(a).cancellable) {
        throw new AppException('CONFLICT', '취소 가능 기간이 지났거나 이미 처리된 신청입니다.', {
          reason: 'CANCEL_DEADLINE_PASSED',
        });
      }
      const updated = await tx.programApplication.update({
        where: { id },
        data: {
          status: 'cancelled',
          history: [
            ...(a.history as unknown as object[]),
            historyEntry('cancelled', 'applicant'),
          ] as unknown as Prisma.InputJsonValue,
        },
        include: { program: true },
      });
      await releaseSeat(tx, a.programId);
      return toApplication(updated);
    });
  }
}

const duplicate = () =>
  new AppException('CONFLICT', '이미 신청한 프로그램입니다. 마이페이지에서 신청 상태를 확인해 주세요.', {
    reason: 'DUPLICATE',
  });
