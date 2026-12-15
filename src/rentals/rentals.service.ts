import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { User } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { PrismaService, type Tx } from '../prisma/prisma.service';
import { AppException } from '../common/app-exception';
import type { LoanInput, ItemInput } from './rental-input';

export type Owner = { userId: string } | { guestKey: string };
const conflict = (message: string) => new AppException('CONFLICT', message);
type Operator = Pick<User, 'id' | 'name'>;
const receiptFields = {
  id: true,
  status: true,
  createdAt: true,
  expiresAt: true,
  dueAt: true,
  pickup: true,
  returnPlace: true,
  party: true,
  lines: {
    select: { itemId: true, name: true, quantity: true, primary: true },
    orderBy: { primary: 'desc' },
  },
} satisfies Prisma.RentalSelect;
function receipt(row: Prisma.RentalGetPayload<{ select: typeof receiptFields }>) {
  const { id, status, createdAt, expiresAt, dueAt, pickup, returnPlace, lines, party } = row;
  return {
    id,
    status: status === 'pending' && expiresAt && expiresAt <= new Date() ? 'expired' : status,
    createdAt,
    expiresAt,
    dueAt,
    pickup,
    returnPlace,
    party,
    lines,
  };
}
async function used(db: Tx, ids: string[], now: Date) {
  if (ids.length === 0) return new Map<string, number>();
  const counts = await db.rentalLine.groupBy({
    by: ['itemId'],
    where: {
      itemId: { in: ids },
      rental: { OR: [{ status: 'active' }, { status: 'pending', expiresAt: { gt: now } }] },
    },
    _sum: { quantity: true },
  });
  return new Map(counts.map((c) => [c.itemId, c._sum.quantity ?? 0]));
}
async function lockStock(tx: Tx, ids: string[]) {
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM "RentalItem" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
  );
}
@Injectable()
export class RentalsService {
  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
  ) {}
  async catalog(admin = false) {
    const items = await this.db.rentalItem.findMany({
      where: admin ? {} : { published: true },
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
    });
    const counts = await used(
      this.db,
      items.map((i) => i.id),
      new Date(),
    );
    return items.map((i) => ({ ...i, available: Math.max(0, i.stock - (counts.get(i.id) ?? 0)) }));
  }
  async list(owner?: Owner, view: 'current' | 'history' | 'all' = 'all') {
    const live: Prisma.RentalWhereInput = {
      OR: [{ status: 'active' }, { status: 'pending', expiresAt: { gt: new Date() } }],
    };
    const [active, history] = await Promise.all([
      view === 'history'
        ? []
        : this.db.rental.findMany({
            where: { ...owner, ...live },
            select: receiptFields,
            orderBy: { createdAt: 'desc' },
          }),
      view === 'current'
        ? []
        : this.db.rental.findMany({
            where: { ...owner, NOT: live },
            select: receiptFields,
            orderBy: { createdAt: 'desc' },
            take: 100,
          }),
    ]);
    return [...new Map([...active, ...history].map((row) => [row.id, receipt(row)])).values()];
  }
  async request(owner: Owner, input: LoanInput, guestSex?: '남' | '여') {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${input.requestId}))::text`;
      const existing = await tx.rental.findUnique({
        where: { requestId: input.requestId },
        select: { ...receiptFields, userId: true, guestKey: true },
      });
      if (existing) {
        if (!('userId' in owner ? existing.userId === owner.userId : existing.guestKey === owner.guestKey))
          throw conflict('다시 신청해 주세요.');
        return receipt(existing);
      }
      const ids = [input.itemId, ...(input.linkedId ? [input.linkedId] : [])];
      if (new Set(ids).size !== ids.length) throw conflict('연계 물품을 확인해 주세요.');
      await lockStock(tx, ids);
      const now = new Date();
      if (input.replaceId) {
        const previous = await tx.rental.updateMany({
          where: { ...owner, id: input.replaceId, status: 'pending', expiresAt: { gt: now } },
          data: { status: 'cancelled' },
        });
        if (!previous.count) throw conflict('신청 대기 중인 대여만 변경할 수 있습니다.');
      }
      const items = await tx.rentalItem.findMany({ where: { id: { in: ids }, published: true } });
      const primary = items.find((i) => i.id === input.itemId);
      if (
        !primary ||
        items.length !== ids.length ||
        (input.linkedId && !primary.linkedIds.includes(input.linkedId))
      )
        throw conflict('대여 가능한 물품을 다시 선택해 주세요.');
      if ('guestKey' in owner && items.some((i) => i.membersOnly))
        throw conflict('회원만 신청할 수 있는 물품입니다.');
      const counts = await used(tx, ids, now);
      const lines = items.map((item) => {
        const quantity = item.id === primary.id ? input.quantity : 1;
        if (quantity > item.maxQuantity || quantity > item.stock - (counts.get(item.id) ?? 0))
          throw conflict(item.name + '의 대여 가능 수량이 부족합니다.');
        return { itemId: item.id, quantity, name: item.name, primary: item.id === primary.id };
      });
      const immediate = items.every((item) => item.selfService);
      return receipt(
        await tx.rental.create({
          data: {
            ...owner,
            requestId: input.requestId,
            party: input.party,
            guestSex,
            pickup: primary.pickup,
            returnPlace: primary.returnPlace,
            durationMinutes: primary.durationMinutes,
            status: immediate ? 'active' : 'pending',
            dueAt: immediate ? new Date(+now + primary.durationMinutes * 60000) : null,
            expiresAt: immediate ? null : new Date(+now + primary.pickupMinutes * 60000),
            lines: { create: lines },
          },
          select: receiptFields,
        }),
      );
    });
  }
  async cancel(owner: Owner, id: string) {
    const r = await this.db.rental.updateMany({
      where: { ...owner, id, status: 'pending', expiresAt: { gt: new Date() } },
      data: { status: 'cancelled' },
    });
    if (!r.count) throw conflict('취소할 수 있는 대여 신청이 없습니다.');
    return { id };
  }
  async createItem(actor: Operator, input: ItemInput) {
    return this.db.$transaction(async (tx) => {
      const item = await tx.rentalItem.create({ data: input });
      await this.audit.record(
        actor,
        {
          action: 'rental.item.create',
          targetType: 'rental_item',
          targetId: item.id,
          summary: '대여 물품 등록',
        },
        tx,
      );
      return item;
    });
  }
  async updateItem(actor: Operator, id: string, input: ItemInput) {
    return this.db.$transaction(async (tx) => {
      await lockStock(tx, [id]);
      const counts = await used(tx, [id], new Date());
      if (input.stock < (counts.get(id) ?? 0))
        throw conflict('수령 대기 및 대여 중인 수량 이상으로 재고를 입력해 주세요.');
      const item = await tx.rentalItem.update({ where: { id }, data: input });
      await this.audit.record(
        actor,
        {
          action: 'rental.item.update',
          targetType: 'rental_item',
          targetId: id,
          summary: '대여 물품 정보 변경',
        },
        tx,
      );
      return item;
    });
  }
  async handover(actor: Operator, id: string, action: 'issue' | 'return') {
    return this.db.$transaction(async (tx) => {
      const row = await tx.rental.findUnique({
        where: { id },
        select: { durationMinutes: true, lines: { select: { itemId: true } } },
      });
      if (!row) throw new AppException('NOT_FOUND');
      await lockStock(
        tx,
        row.lines.map((line) => line.itemId),
      );
      const now = new Date();
      const issue = action === 'issue';
      const result = await tx.rental.updateMany({
        where: { id, status: issue ? 'pending' : 'active', ...(issue ? { expiresAt: { gt: now } } : {}) },
        data: issue
          ? { status: 'active', dueAt: new Date(+now + row.durationMinutes * 60000), expiresAt: null }
          : { status: 'returned' },
      });
      if (!result.count) throw conflict('대여 상태가 변경되었습니다. 목록을 다시 확인해 주세요.');
      await this.audit.record(
        actor,
        {
          action: 'rental.' + action,
          targetType: 'rental',
          targetId: id,
          summary: issue ? '대여 물품 수령 확인' : '대여 물품 반납 확인',
        },
        tx,
      );
      return { id };
    });
  }
}
