import { afterAll, beforeAll, it, expect, vi } from 'vitest';
import { randomUUID, randomBytes } from 'node:crypto';
import supertest from 'supertest';
import { createTestApp, type TestContext } from './app';
import { createUser, createProgram, createSpace, loginAgent, PASSWORD } from './fixtures';
import { resetEnvCache } from '../src/config/env';
let t: TestContext;
const setup = randomBytes(32).toString('hex');
beforeAll(async () => {
  process.env.KIOSK_SETUP_KEY = setup;
  resetEnvCache();
  t = await createTestApp();
});
afterAll(async () => {
  await t.app.close();
  delete process.env.KIOSK_SETUP_KEY;
  resetEnvCache();
});
async function terminal() {
  const station = supertest.agent(t.app.getHttpServer());
  await station.post('/api/v1/kiosk/pair').send({ key: setup }).expect(201);
  return station;
}
const desk = '/api/v1/kiosk/';
it('단말에서 전화번호와 비밀번호를 확인하고 웹 세션과 분리된 접수를 종료한다', async () => {
  const u = await createUser(t);
  await t.prisma.user.update({ where: { id: u.id }, data: { phone: '010-0000-8071' } });
  const station = await terminal(),
    credentials = { phone: '01000008071', password: PASSWORD };
  await t.http
    .post(desk + 'login')
    .send(credentials)
    .expect(403);
  await station
    .post(desk + 'login')
    .send({ ...credentials, password: 'incorrect' })
    .expect(400);
  const session = await station
    .post(desk + 'login')
    .send(credentials)
    .expect(201);
  const bearer = 'Bearer ' + session.body.data.token;
  await station.get('/api/v1/me/rentals').expect(401);
  const act = (body: object) =>
    station
      .post(desk + 'actions')
      .set('Authorization', bearer)
      .send(body);
  await act({ kind: 'enter', requestId: randomUUID() }).expect(201);
  await act({ kind: 'enter', requestId: randomUUID() }).expect(409);
  await act({ kind: 'leave', requestId: randomUUID() }).expect(201);
  const p = await createProgram(t);
  await act({ kind: 'enroll', id: p.id, agree: true, wait: false }).expect(201);
  const web = await loginAgent(t, u.email);
  const apps = await web.get('/api/v1/me/applications').expect(200);
  expect(apps.body.data.some((a: { programId: string }) => a.programId === p.id)).toBe(true);
  await station
    .post(desk + 'logout')
    .set('Authorization', bearer)
    .expect(201);
  await act({ kind: 'enter', requestId: randomUUID() }).expect(401);
});
it('세 채널에서 같은 대여를 확인하고 마지막 재고와 재시도를 일관되게 처리한다', async () => {
  const user = await createUser(t);
  await t.prisma.user.update({ where: { id: user.id }, data: { phone: '010-0000-8072' } });
  const web = await loginAgent(t, user.email),
    station = await terminal();
  const { body } = await station
    .post(desk + 'login')
    .send({ phone: '01000008072', password: PASSWORD })
    .expect(201);
  const token = 'Bearer ' + body.data.token;
  const product = await t.prisma.rentalItem.create({
    data: {
      name: '검증 물품',
      category: '게임',
      description: '',
      stock: 1,
      maxQuantity: 1,
      durationMinutes: 60,
      pickupMinutes: 15,
      pickup: '안내실',
      returnPlace: '안내실',
    },
  });
  const loan = { requestId: randomUUID(), itemId: product.id, quantity: 1, party: [] };
  const [a, b] = await Promise.all([
    web.post('/api/v1/me/rentals').send(loan),
    web.post('/api/v1/me/rentals').send(loan),
  ]);
  expect([a.status, b.status]).toEqual([201, 201]);
  expect(a.body.data.id).toBe(b.body.data.id);
  expect(a.body.data).not.toHaveProperty('userId');
  expect(b.body.data).not.toHaveProperty('guestKey');
  expect(b.body.data).not.toHaveProperty('requestId');
  expect(b.body.data.lines[0]).not.toHaveProperty('rentalId');
  const mine = await station
    .post(desk + 'mine')
    .set('Authorization', token)
    .send({ kind: 'rentals' })
    .expect(201);
  expect(mine.body.data[0].id).toBe(a.body.data.id);
  await station
    .post(desk + 'actions')
    .set('Authorization', token)
    .send({ kind: 'cancelRental', id: a.body.data.id })
    .expect(201);
  const races = await Promise.all(
    [1, 2].map(() => web.post('/api/v1/me/rentals').send({ ...loan, requestId: randomUUID() })),
  );
  expect(races.map((r) => r.status).sort()).toEqual([201, 409]);
  const id = races.find((r) => r.status === 201)!.body.data.id;
  await web
    .post('/api/v1/admin/rentals/' + id + '/handover')
    .send({ action: 'issue' })
    .expect(403);
  const admin = await createUser(t, { roles: ['admin'] });
  const staff = await loginAgent(t, admin.email);
  const path = '/api/v1/admin/rentals';
  await web.get(path + '?view=current').expect(403);
  await staff.get(path + '?view=invalid').expect(400);
  const currentLoans = await staff.get(path + '?view=current').expect(200);
  expect(currentLoans.body.data.items).toEqual([]);
  expect(currentLoans.body.data.loans).toContainEqual(expect.objectContaining({ id, status: 'pending' }));
  const inventory = await staff.get(path + '?view=inventory').expect(200);
  expect(inventory.body.data.loans).toEqual([]);
  expect(inventory.body.data.items).toContainEqual(expect.objectContaining({ id: product.id, available: 0 }));
  const combined = await staff.get(path).expect(200);
  expect(combined.body.data.items).toEqual(inventory.body.data.items);
  expect(combined.body.data.loans).toContainEqual(expect.objectContaining({ id }));
  await staff
    .put('/api/v1/admin/rentals/items/' + product.id)
    .send({ ...product, stock: 0 })
    .expect(409);
  const issues = await Promise.all(
    [1, 2].map(() => staff.post('/api/v1/admin/rentals/' + id + '/handover').send({ action: 'issue' })),
  );
  expect(issues.map((r) => r.status).sort()).toEqual([201, 409]);
  await web.post('/api/v1/me/rentals/' + id + '/cancel').expect(409);
  await staff
    .post('/api/v1/admin/rentals/' + id + '/handover')
    .send({ action: 'return' })
    .expect(201);
  const items = await web.get('/api/v1/rentals/items').expect(200);
  expect(items.body.data.find((i: { id: string }) => i.id === product.id).available).toBe(1);
  const history = await staff.get(path + '?view=history').expect(200);
  expect(history.body.data.items).toEqual([]);
  expect(history.body.data.loans).toContainEqual(expect.objectContaining({ id, status: 'returned' }));
  expect((await staff.get(path + '?view=current')).body.data.loans).not.toContainEqual(
    expect.objectContaining({ id }),
  );
  const events = await t.prisma.auditEvent.findMany({
    where: { targetId: id, targetType: 'rental' },
    orderBy: { action: 'asc' },
  });
  expect(events.map((e) => e.action)).toEqual(['rental.issue', 'rental.return']);
  expect(events.every((e) => e.actorId === admin.id)).toBe(true);
  expect(await t.prisma.auditEvent.count({ where: { targetId: product.id } })).toBe(0);
  const created = await staff
    .post('/api/v1/admin/rentals/items')
    .send({ ...product, name: '새 검증 물품' })
    .expect(201);
  await staff
    .put('/api/v1/admin/rentals/items/' + created.body.data.id)
    .send({ ...product, stock: 2 })
    .expect(200);
  expect(
    await t.prisma.auditEvent.count({
      where: { targetId: created.body.data.id, targetType: 'rental_item', actorId: admin.id },
    }),
  ).toBe(2);
});
it('비회원 대여는 본인 정보로만 찾고 미수령 신청은 재고를 돌려준다', async () => {
  const station = await terminal();
  const item = await t.prisma.rentalItem.create({
    data: {
      name: '공',
      category: '체육',
      description: '',
      stock: 1,
      maxQuantity: 1,
      durationMinutes: 60,
      pickupMinutes: 1,
      pickup: '안내실',
      returnPlace: '안내실',
    },
  });
  const guest = { name: '검증', birthDate: '2008-01-01', phone: '010-0000-0000' };
  const body = {
    kind: 'rent',
    guest: { ...guest, sex: '여' },
    loan: { requestId: randomUUID(), itemId: item.id, quantity: 1 },
  };
  const r = await station
    .post(desk + 'actions')
    .send(body)
    .expect(201);
  const wrong = await station
    .post(desk + 'mine')
    .send({ kind: 'rentals', guest: { ...guest, name: '다른이' } })
    .expect(201);
  expect(wrong.body.data).toHaveLength(0);
  await t.prisma.rental.update({
    where: { id: r.body.data.id },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  const mine = await station
    .post(desk + 'mine')
    .send({ kind: 'rentals', guest })
    .expect(201);
  expect(mine.body.data[0].status).toBe('expired');
  await station
    .post(desk + 'actions')
    .send({ ...body, loan: { ...body.loan, requestId: randomUUID() } })
    .expect(201);
});

it('현장 시간·횟수를 확인한 뒤 같은 회원의 겹치는 시간대를 차단하고 일괄 퇴실한다', async () => {
  const u = await createUser(t);
  await t.prisma.user.update({
    where: { id: u.id },
    data: { phone: '010-0000-8073', birthDate: new Date('2010-01-01') },
  });
  const station = await terminal(),
    space = await createSpace(t),
    other = await createSpace(t);
  const auth = await station
    .post(desk + 'login')
    .send({ phone: '01000008073', password: PASSWORD })
    .expect(201);
  const send = (body: object) =>
    station
      .post(desk + 'actions')
      .set('Authorization', 'Bearer ' + auth.body.data.token)
      .send(body);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-12-14T10:05:00+09:00'));
    const input = { id: space.id, starts: ['10:00', '11:00'], party: [] };
    const quote = await send({ kind: 'quote', ...input }).expect(201);
    expect(quote.body.data.cost).toBe(1);
    await send({ kind: 'reserve', ...input }).expect(201);
    await send({ kind: 'reserve', ...input, id: other.id }).expect(409);
    const mine = await t.prisma.spaceReservation.findMany({
      where: { userId: u.id },
      orderBy: { startTime: 'asc' },
    });
    expect(mine).toHaveLength(2);
    expect(mine[0]!.checkedInAt).not.toBeNull();
    await send({ kind: 'end', ids: [mine[0]!.id, 'unknown'] }).expect(409);
    await send({ kind: 'end', ids: mine.map((r) => r.id) }).expect(201);
    expect(
      (await t.prisma.spaceReservation.findUniqueOrThrow({ where: { id: mine[0]!.id } })).checkedOutAt,
    ).not.toBeNull();
    expect((await t.prisma.spaceReservation.findUniqueOrThrow({ where: { id: mine[1]!.id } })).status).toBe(
      'cancelled',
    );
  } finally {
    vi.useRealTimers();
  }
});
it('앱에서 신청을 취소하면 키오스크의 첫 대기자가 공통 신청 내역에 올라간다', async () => {
  const first = await createUser(t),
    next = await createUser(t),
    p = await createProgram(t, { capacity: 1 });
  await t.prisma.program.update({ where: { id: p.id }, data: { waitlistEnabled: true } });
  await t.prisma.user.update({ where: { id: next.id }, data: { phone: '010-0000-8074' } });
  const app = await loginAgent(t, first.email);
  const a = await app
    .post('/api/v1/programs/' + p.id + '/applications')
    .send({ phone: '010-0000-1212', note: '', agreePrivacy: 'on' })
    .expect(201);
  const station = await terminal();
  const auth = await station
    .post(desk + 'login')
    .send({ phone: '01000008074', password: PASSWORD })
    .expect(201);
  const wait = await station
    .post(desk + 'actions')
    .set('Authorization', 'Bearer ' + auth.body.data.token)
    .send({ kind: 'enroll', id: p.id, agree: true, wait: true })
    .expect(201);
  expect(wait.body.data.message).toContain('1번');
  const waitingUser = await loginAgent(t, next.email);
  const queued = await waitingUser.get('/api/v1/me/program-waits').expect(200);
  expect(queued.body.data[0].title).toBe(p.title);
  await app.post('/api/v1/me/program-waits/' + queued.body.data[0].id + '/cancel').expect(404);
  await waitingUser.post('/api/v1/me/program-waits/' + queued.body.data[0].id + '/cancel').expect(201);
  await station
    .post(desk + 'actions')
    .set('Authorization', 'Bearer ' + auth.body.data.token)
    .send({ kind: 'enroll', id: p.id, agree: true, wait: true })
    .expect(201);
  await app.post('/api/v1/me/applications/' + a.body.data.id + '/cancel').expect(201);
  const web = await loginAgent(t, next.email),
    list = await web.get('/api/v1/me/applications').expect(200);
  expect(list.body.data[0].programId).toBe(p.id);
  expect(await t.prisma.programWait.count({ where: { programId: p.id } })).toBe(0);
});
