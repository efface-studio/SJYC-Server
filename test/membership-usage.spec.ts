import { CloseUsage } from '../src/spaces/close-usage';
import { configured } from '../src/reports/templates';
import { randomBytes } from 'node:crypto';
import supertest from 'supertest';
import { vi } from 'vitest';
import { resetEnvCache } from '../src/config/env';
import { createTestApp, clearRateLimits, type TestContext } from './app';
import { createUser, createSpace, loginAgent, signedIn, uniqueEmail, PASSWORD } from './fixtures';

let t: TestContext;
const desk = '/api/v1/kiosk/';
const membership = desk + 'membership/';
const setup = randomBytes(32).toString('hex');
const today = '2026-12-14';
const profile = {
  name: '김이용',
  birthDate: '2012-12-14',
  sex: '여',
  residence: '중구',
  agreeTerms: true,
  agreePrivacy: true,
};
const child = {
  ...profile,
  name: '서청소년',
  birthDate: '2012-12-15',
  guardianRelation: '모',
  guardianName: '김보호',
  guardianConsent: true,
};
const time = (hour: string) => vi.setSystemTime(new Date(today + 'T' + hour + '+09:00'));
beforeAll(async () => {
  process.env.KIOSK_SETUP_KEY = setup;
  resetEnvCache();
  t = await createTestApp();
});
beforeEach(async () => {
  await clearRateLimits(t);
  vi.useFakeTimers({ toFake: ['Date'] });
  time('10:05:00');
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  await t.app.close();
  delete process.env.KIOSK_SETUP_KEY;
  resetEnvCache();
});
async function pair() {
  const kiosk = supertest.agent(t.app.getHttpServer());
  await kiosk
    .post(desk + 'pair')
    .send({ key: setup })
    .expect(201);
  return kiosk;
}
async function identify(memberNo: string) {
  const kiosk = await pair();
  const found = await kiosk
    .post(membership + 'lookup')
    .send({ method: 'memberNo', memberNo })
    .expect(201);
  const ticket = found.body.data.ticket;
  const session = await kiosk
    .post(membership + 'confirm')
    .send({ ticket, confirmed: true })
    .expect(201);
  const bearer = 'Bearer ' + session.body.data.token;
  return {
    action: (body: object) =>
      kiosk
        .post(desk + 'actions')
        .set('Authorization', bearer)
        .send(body),
    bookings: () =>
      kiosk
        .post(desk + 'mine')
        .set('Authorization', bearer)
        .send({ kind: 'bookings' }),
  };
}
function book(id: string) {
  return '/api/v1/spaces/' + id + '/reservations';
}
function request(numbers: string[] = []) {
  return {
    date: today,
    startTime: '11:00',
    endTime: '12:00',
    companionNos: numbers,
    headcount: numbers.length + 1,
    phone: '01012345678',
    purpose: '모임 및 발표 연습',
    agreePrivacy: 'on',
  };
}
const report = '/api/v1/admin/usage';
const range = { from: today, to: today };

it('생일 당일부터 본인 동의로 가입하며 키오스크에서도 미동의 정보는 저장하지 않는다', async () => {
  await t.http
    .post(membership + 'signup')
    .send(profile)
    .expect(403);
  const kiosk = await pair();
  await kiosk
    .post(membership + 'signup')
    .send({ ...profile, agreePrivacy: false })
    .expect(400);
  await kiosk
    .post(membership + 'signup')
    .send({ ...child, guardianConsent: false })
    .expect(400);
  expect(await t.prisma.user.count({ where: { name: child.name } })).toBe(0);
  const response = await kiosk
    .post(membership + 'signup')
    .send(profile)
    .expect(201);
  expect(response.body.data).toMatchObject({
    memberNo: expect.stringMatching(/^\d{5}026$/),
    pendingApproval: false,
  });
  await kiosk
    .post(membership + 'signup')
    .send(profile)
    .expect(409);
  await kiosk
    .post(membership + 'lookup')
    .send({ method: 'identity', name: '김1234567', birthDate: profile.birthDate })
    .expect(400);
  await kiosk
    .post(membership + 'lookup')
    .send({ method: 'memberNo', memberNo: '123456789' })
    .expect(400);
  const lookup = await kiosk
    .post(membership + 'lookup')
    .send({ method: 'identity', name: profile.name, birthDate: profile.birthDate })
    .expect(201);
  expect(lookup.body.data.maskedName).not.toBe(profile.name);
  expect(lookup.body.data.maskedNumber).not.toBe(response.body.data.memberNo);
  expect(lookup.body.data.birthDate).toBeUndefined();
});

it('미성년 키오스크 가입은 증빙 없이 확정할 수 없고 동시 승인에도 한 번만 발급한다', async () => {
  const kiosk = await pair();
  const started = await kiosk
    .post(membership + 'signup')
    .send(child)
    .expect(201);
  expect(started.body.data).toEqual({ memberNo: null, pendingApproval: true });
  const lookup = { method: 'identity', name: child.name, birthDate: child.birthDate };
  await kiosk
    .post(membership + 'lookup')
    .send(lookup)
    .expect(403);
  const { agent: operator } = await signedIn(t, ['staff']);
  const { agent: admin } = await signedIn(t, ['admin']);
  const url = '/api/v1/admin/membership/';
  await operator.get(url + 'pending').expect(403);
  const pending = await admin.get(url + 'pending').expect(200);
  const row = pending.body.data.find((p: { name: string }) => p.name === child.name);
  expect(row).toMatchObject({ guardianName: child.guardianName, kioskOnly: true });
  const members = '/api/v1/admin/members';
  const actions = members + '/' + row.id + '/actions';
  const search = async (status: string) =>
    (await admin.get(members).query({ q: child.name, status }).expect(200)).body.data;
  expect((await search('awaiting')).items).toContainEqual(
    expect.objectContaining({ id: row.id, pendingApproval: true, email: '' }),
  );
  expect((await search('active')).total).toBe(0);
  await admin.post(actions).send({ action: 'enroll', programId: 'test' }).expect(409);
  const approve = url + row.id + '/approve';
  await admin.post(approve).send({ verified: false, method: '방문 확인' }).expect(400);
  const results = await Promise.all(
    [1, 2].map(() => admin.post(approve).send({ verified: true, method: '방문 확인' })),
  );
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  expect((await search('awaiting')).total).toBe(0);
  const activated = await search('active');
  expect(activated.items[0]).toMatchObject({
    id: row.id,
    pendingApproval: false,
    memberNo: expect.stringMatching(/^\d{8}$/),
  });
  const foundByNumber = await admin.get(members).query({ q: activated.items[0].memberNo }).expect(200);
  expect(foundByNumber.body.data.items[0].id).toBe(row.id);
  await admin.post(actions).send({ action: 'reset-password' }).expect(409);
  expect(await t.prisma.authToken.count({ where: { userId: row.id } })).toBe(0);
  await kiosk
    .post(membership + 'lookup')
    .send(lookup)
    .expect(201);
  expect(await t.prisma.auditEvent.count({ where: { action: 'membership.approve', targetId: row.id } })).toBe(
    1,
  );
});

it('문자 인증을 마친 만 14세 미만 회원은 증빙 승인 이후에만 로그인한다', async () => {
  const client = supertest.agent(t.app.getHttpServer());
  const form = {
    ...child,
    name: '윤가입',
    birthYear: 2012,
    email: uniqueEmail(),
    password: PASSWORD,
    passwordConfirm: PASSWORD,
    phone: '010-0101-2012',
  };
  await client
    .post('/api/v1/auth/signup')
    .send({ ...form, guardianConsent: false })
    .expect(400);
  await client.post('/api/v1/auth/signup').send(form).expect(201);
  const result = await client
    .post('/api/v1/auth/phone-verification/confirm')
    .send({ code: t.sms.sent.at(-1)!.code })
    .expect(200);
  expect(result.body.data).toMatchObject({ pendingApproval: true, memberNo: null, signedIn: false });
  const user = await t.prisma.user.findUniqueOrThrow({ where: { email: form.email } });
  await client.post('/api/v1/auth/login').send({ email: form.email, password: PASSWORD }).expect(403);
  const { agent } = await signedIn(t, ['admin']);
  await agent
    .post('/api/v1/admin/membership/' + user.id + '/approve')
    .send({ method: '서면 동의서', verified: true })
    .expect(201);
  const me = await loginAgent(t, user.email);
  const session = await me.get('/api/v1/auth/session').expect(200);
  expect(session.body.data.user.memberNo).toMatch(/^\d{5}026$/);
  expect(session.body.data.user.birthDate).toBe(form.birthDate);
  const member = await agent.get('/api/v1/admin/members/' + user.id).expect(200);
  expect(member.body.data.memberNo).toBe(session.body.data.user.memberNo);
  for (const key of ['birthDate', 'guardianName', 'sex', 'residence'])
    expect(member.body.data).not.toHaveProperty(key);
});

it('기존 회원은 누락된 이용자 정보만 보완하며 기존 회원번호와 생년월일을 유지한다', async () => {
  const { agent, user } = await signedIn(t);
  await t.prisma.user.update({ where: { id: user.id }, data: { sex: null, residence: null } });
  const room = await createSpace(t);
  await agent.post(book(room.id)).send(request()).expect(403);
  await agent.post('/api/v1/me/membership/qr').expect(403);
  const url = '/api/v1/me/membership';
  await agent.put(url).send(profile).expect(400);
  const mine = { ...profile, birthDate: user.birthDate!.toISOString().slice(0, 10) };
  const response = await agent.put(url).send(mine).expect(200);
  expect(response.body.data).toMatchObject({ memberNo: user.memberNo, pendingApproval: false });
  await agent
    .put(url)
    .send({ ...mine, residence: '타지역' })
    .expect(409);
  const session = await agent.get('/api/v1/auth/session').expect(200);
  expect(session.body.data.user).toMatchObject({
    memberNo: user.memberNo,
    birthDate: mine.birthDate,
    sex: mine.sex,
    residence: mine.residence,
  });
  await agent.post(book(room.id)).send(request()).expect(201);
});

it('기존 아동 계정은 동의 정보 보완 후 모든 세션이 종료되며 승인 전에는 다시 로그인할 수 없다', async () => {
  const { user, agent } = await signedIn(t);
  await t.prisma.user.update({
    where: { id: user.id },
    data: { memberNo: null, sex: null, residence: null, birthDate: new Date(child.birthDate) },
  });
  const url = '/api/v1/me/membership';
  await agent
    .put(url)
    .send({ ...child, guardianConsent: false })
    .expect(400);
  const response = await agent.put(url).send(child).expect(200);
  expect(response.body.data).toMatchObject({ memberNo: null, pendingApproval: true });
  expect(await t.prisma.session.count({ where: { userId: user.id } })).toBe(0);
  await agent.get('/api/v1/auth/session').expect(401);
  await agent
    .post('/api/v1/auth/login')
    .send({ email: user.email, password: PASSWORD, audience: 'user' })
    .expect(403);
});

it('회원 QR과 확인표는 한 번씩만 쓰며 시설 전용 세션은 다른 내역을 열 수 없다', async () => {
  const { agent, user } = await signedIn(t);
  const kiosk = await pair(),
    other = await pair();
  const previous = await agent.post('/api/v1/me/membership/qr').expect(201);
  const qr = await agent.post('/api/v1/me/membership/qr').expect(201);
  await kiosk
    .post(membership + 'lookup')
    .send({ method: 'qr', code: previous.body.data.code })
    .expect(404);
  const data = { method: 'qr', code: qr.body.data.code };
  expect(data.code).not.toContain(user.email);
  const found = await kiosk
    .post(membership + 'lookup')
    .send(data)
    .expect(201);
  await kiosk
    .post(membership + 'lookup')
    .send(data)
    .expect(404);
  const body = { ticket: found.body.data.ticket, confirmed: true };
  await other
    .post(membership + 'confirm')
    .send(body)
    .expect(401);
  await kiosk
    .post(membership + 'confirm')
    .send({ ...body, confirmed: false })
    .expect(400);
  const accepted = await kiosk
    .post(membership + 'confirm')
    .send(body)
    .expect(201);
  await kiosk
    .post(membership + 'confirm')
    .send(body)
    .expect(401);
  const bearer = 'Bearer ' + accepted.body.data.token;
  const mine = (kind: string) =>
    kiosk
      .post(desk + 'mine')
      .set('Authorization', bearer)
      .send({ kind });
  await mine('bookings').expect(201);
  await mine('rentals').expect(401);
  await kiosk
    .post(desk + 'logout')
    .set('Authorization', bearer)
    .expect(201);
  await mine('bookings').expect(401);
});

it('동일한 동반 회원이 서로 다른 공간에 동시에 예약되면 한 건만 확정된다', async () => {
  const [a, b, friend] = await Promise.all([signedIn(t), signedIn(t), createUser(t)]);
  const [first, second] = await Promise.all([
    createSpace(t, { capacity: 1 }),
    createSpace(t, { capacity: 1 }),
  ]);
  await a.agent
    .post(book(first.id))
    .send(request([a.user.memberNo!]))
    .expect(400);
  await a.agent
    .post(book(first.id))
    .send(request([friend.memberNo!, friend.memberNo!]))
    .expect(400);
  const results = await Promise.all([
    a.agent.post(book(first.id)).send(request([friend.memberNo!])),
    b.agent.post(book(second.id)).send(request([friend.memberNo!])),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
});

it('예약 인원이 아닌 입실 명단을 집계하고 권한·수정 버전을 확인한 뒤 재집계한다', async () => {
  const { agent, user } = await signedIn(t);
  const visitor = await createUser(t);
  const { agent: admin } = await signedIn(t, ['admin']);
  const { agent: staff } = await signedIn(t, ['staff']);
  const space = await t.prisma.space.create({
    data: {
      branch: '실적검증점',
      category: '연습실',
      floor: '2층',
      name: '음악실',
      capacity: 1,
      description: '악기 연습',
    },
  });
  const query = { ...range, branch: space.branch };
  const res = await agent
    .post(book(space.id))
    .send(request([visitor.memberNo!]))
    .expect(201);
  const id = res.body.data.id;
  expect(res.body.data.status).toBe('approved');
  await agent.get(report).query(query).expect(403);
  const before = await admin.get(report).query(query).expect(200);
  expect(before.body.data.groups).toHaveLength(0);
  const kiosk = await identify(user.memberNo!);
  const start = { kind: 'start', id, companionNos: [] };
  await kiosk.action(start).expect(409);
  time('10:59:00');
  const mine = await kiosk.bookings().expect(201);
  expect(mine.body.data[0].planned).toHaveLength(1);
  await kiosk.action(start).expect(201);
  await kiosk.action(start).expect(409);
  await kiosk.action({ kind: 'end', ids: [id] }).expect(201);
  const stats = await staff.get(report).query(query).expect(200);
  expect(stats.body.data.groups).toHaveLength(4);
  expect(stats.body.data.groups[0]).toMatchObject({ unique: 1, total: 1, local: 1, visits: 1 });
  expect(stats.body.data.groups[0].counts[13]).toBe(1);
  const href = report + '/' + id;
  await staff.get(href).expect(403);
  const detail = await admin.get(href).expect(200);
  const fix = {
    ...detail.body.data,
    people: [
      ...detail.body.data.people,
      { memberNo: visitor.memberNo, ageGroup: '고등', sex: '남', residence: '타지역' },
    ],
    void: false,
    reason: '누락 인원 확인',
  };
  await staff.patch(href).send(fix).expect(403);
  await admin.patch(href).send(fix).expect(200);
  await admin.patch(href).send(fix).expect(409);
  const after = await admin.get(report).query(query).expect(200);
  expect(after.body.data.groups[0]).toMatchObject({ unique: 2, total: 2, local: 1, other: 1 });
  expect(after.body.data.groups[0].counts[6]).toBe(1);
  const csv = await admin
    .get(report + '/export')
    .query({ ...query, format: 'csv' })
    .expect(200);
  expect(csv.text).toContain('실적검증점');
  expect(csv.text).not.toContain(user.memberNo);
  await agent
    .get(report + '/export')
    .query({ ...query, format: 'daily' })
    .expect(403);
  for (const format of ['daily', 'integrated']) {
    if (!configured) {
      await staff
        .get(report + '/export')
        .query({ ...query, format })
        .expect(503);
      continue;
    }
    const file = await staff
      .get(report + '/export')
      .query({ ...query, format })
      .buffer(true)
      .parse((response, done) => {
        const parts: Buffer[] = [];
        response.on('data', (chunk: Buffer) => parts.push(chunk));
        response.on('end', () => done(null, Buffer.concat(parts)));
        response.on('error', done);
      })
      .expect(200);
    expect(file.headers['content-type']).toContain('spreadsheetml.sheet');
    expect(file.headers['content-disposition']).toMatch(/attachment;.*\.xlsx$/);
    expect(file.headers['cache-control']).toBe('no-store');
    expect(Buffer.isBuffer(file.body)).toBe(true);
    expect(file.body.subarray(0, 4)).toEqual(Buffer.from([80, 75, 3, 4]));
  }
  expect(await t.prisma.auditEvent.count({ where: { action: 'usage.correct', targetId: id } })).toBe(1);
  await admin
    .patch(href)
    .send({ ...fix, revision: 1, people: [], void: true, reason: '중복 등록' })
    .expect(200);
  expect((await admin.get(report).query(query)).body.data.records).toHaveLength(0);
});

it('이용 중인 두 공간의 실적을 동시에 정정할 때도 한 명을 중복 입실시킬 수 없다', async () => {
  const { agent: admin } = await signedIn(t, ['admin']);
  const extra = await createUser(t);
  const visits = [];
  for (let i = 0; i < 2; i++) {
    const { agent, user } = await signedIn(t);
    const room = await createSpace(t);
    const res = await agent.post(book(room.id)).send(request()).expect(201);
    visits.push({ id: res.body.data.id as string, kiosk: await identify(user.memberNo!) });
  }
  time('10:45:00');
  const fixes = [];
  for (const { id, kiosk } of visits) {
    await kiosk.action({ kind: 'start', id, companionNos: [] }).expect(201);
    const href = report + '/' + id;
    const detail = await admin.get(href).expect(200);
    const body = {
      ...detail.body.data,
      people: [
        ...detail.body.data.people,
        { memberNo: extra.memberNo, ageGroup: '중등', sex: '여', residence: '중구' },
      ],
      reason: '동반자 확인',
      void: false,
    };
    fixes.push({ href, body });
  }
  const results = await Promise.all(fixes.map(({ href, body }) => admin.patch(href).send(body)));
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const winner = visits[results.findIndex((r) => r.status === 200)]!;
  await winner.kiosk.action({ kind: 'end', ids: [winner.id] }).expect(201);
  const next = fixes[results.findIndex((r) => r.status === 409)]!;
  await admin.patch(next.href).send(next.body).expect(200);
});

it('조기 입실한 시간에도 공간과 동반자를 중복 배정하거나 일정을 차단할 수 없다', async () => {
  const { agent, user } = await signedIn(t);
  const { agent: admin } = await signedIn(t, ['admin']);
  const companion = await createUser(t);
  const walk = await createUser(t);
  await t.prisma.user.update({ where: { id: walk.id }, data: { birthDate: new Date('2010-02-11') } });
  const room = await createSpace(t);
  const other = await createSpace(t);
  const saved = await agent
    .post(book(room.id))
    .send(request([companion.memberNo!]))
    .expect(201);
  time('10:30:00');
  const owner = await identify(user.memberNo!);
  const next = await identify(walk.memberNo!);
  await owner
    .action({ kind: 'start', id: saved.body.data.id, companionNos: [companion.memberNo!] })
    .expect(201);
  const start = { kind: 'reserve', id: room.id, starts: ['10:00'], companionNos: [] };
  await next.action(start).expect(409);
  await next.action({ ...start, id: other.id, companionNos: [companion.memberNo!] }).expect(409);
  const board = await (await pair()).get(desk + 'spaces').expect(200);
  expect(board.body.data).toContainEqual(
    expect.objectContaining({
      id: room.id,
      slots: expect.arrayContaining([expect.objectContaining({ start: '10:00', state: '이용중' })]),
    }),
  );
  await admin
    .post('/api/v1/admin/spaces/' + room.id + '/blocks')
    .send({ date: today, startTime: '10:45', endTime: '11:00', reason: '행사' })
    .expect(409);
  await owner.action({ kind: 'end', ids: [saved.body.data.id] }).expect(201);
  await next.action(start).expect(201);
});

it('시설 상태 필터를 공간·날짜·검색어와 함께 적용하고 퇴실 및 미입실 경계에서 처리를 막는다', async () => {
  const { agent, user } = await signedIn(t);
  const { agent: admin } = await signedIn(t, ['admin']);
  const room = await createSpace(t);
  const saved = await agent.post(book(room.id)).send(request()).expect(201);
  const id: string = saved.body.data.id;
  const url = '/api/v1/admin/reservations';
  async function count(status: string, q = '발표 연습') {
    const list = await admin.get(url).query({ status, spaceId: room.id, date: today, q }).expect(200);
    return list.body.data.total;
  }
  expect(await count('reserved')).toBe(1);
  expect(await count('inUse')).toBe(0);
  expect(await count('reserved', '다른 이용 목적')).toBe(0);
  time('11:09:59');
  const kiosk = await identify(user.memberNo!);
  await kiosk.action({ kind: 'start', id, companionNos: [] }).expect(201);
  expect(await count('reserved')).toBe(0);
  expect(await count('inUse')).toBe(1);
  expect(await count('approved')).toBe(1);
  expect(await count('checkedOut')).toBe(0);
  time('12:00:00');
  expect(await count('inUse')).toBe(0);
  expect(await count('checkedOut')).toBe(1);
  await admin
    .post(url + '/' + id + '/status')
    .send({ action: 'checkout', reason: '종료 후' })
    .expect(409);
  const next = await agent
    .post(book(room.id))
    .send({ ...request(), startTime: '14:00', endTime: '15:00' })
    .expect(201);
  time('14:09:59');
  expect(await count('reserved')).toBe(1);
  expect(await count('unclaimed')).toBe(0);
  time('14:10:00');
  expect(await count('reserved')).toBe(0);
  expect(await count('unclaimed')).toBe(1);
  const closer = t.app.get(CloseUsage);
  await closer.close();
  expect(await count('unclaimed')).toBe(1);
  expect(await count('cancelled')).toBe(0);
  const mine = await t.prisma.spaceReservation.findUniqueOrThrow({ where: { id: next.body.data.id } });
  expect(mine.noShowAt?.toISOString()).toBe(new Date().toISOString());
  time('14:11:00');
  await closer.close();
  const repeat = await t.prisma.spaceReservation.findUniqueOrThrow({ where: { id: next.body.data.id } });
  expect(repeat.noShowAt).toEqual(mine.noShowAt);
  await admin
    .post(url + '/' + next.body.data.id + '/status')
    .send({ action: 'cancel', reason: '뒤늦은 취소' })
    .expect(409);
});

it('수동 취소 문구와 관계없이 개방 시각이 있는 미입실만 따로 표시한다', async () => {
  const { agent } = await signedIn(t);
  const { agent: admin } = await signedIn(t, ['admin']);
  const room = await createSpace(t);
  const row = await agent.post(book(room.id)).send(request()).expect(201);
  const url = '/api/v1/admin/reservations';
  await admin
    .post(url + '/' + row.body.data.id + '/status')
    .send({ action: 'cancel', reason: '예약 시작 후 10분 미입실로 현장 이용 전환' })
    .expect(201);
  time('11:10:00');
  await t.app.get(CloseUsage).close();
  for (const status of ['cancelled', 'unclaimed']) {
    const response = await admin.get(url).query({ date: today, spaceId: room.id, status }).expect(200);
    expect(response.body.data.total).toBe(status === 'cancelled' ? 1 : 0);
  }
});

it('시작 후 9분 59초에는 보호하며 정확히 10분이 되면 현장 이용으로 전환한다', async () => {
  const { agent } = await signedIn(t);
  const walk = await createUser(t);
  await t.prisma.user.update({ where: { id: walk.id }, data: { birthDate: new Date('2010-02-11') } });
  const room = await createSpace(t);
  const saved = await agent.post(book(room.id)).send(request()).expect(201);
  const kiosk = await identify(walk.memberNo!);
  const start = { kind: 'reserve', id: room.id, starts: ['11:00'], companionNos: [] };
  time('11:09:59');
  await kiosk.action(start).expect(409);
  time('11:10:00');
  await kiosk.action({ ...start, kind: 'quote' }).expect(201);
  const before = await t.prisma.spaceReservation.findUniqueOrThrow({ where: { id: saved.body.data.id } });
  expect(before.status).toBe('approved');
  await kiosk.action(start).expect(201);
  const previous = await t.prisma.spaceReservation.findUniqueOrThrow({ where: { id: before.id } });
  expect(previous.status).toBe('cancelled');
  expect(previous.noShowAt).toEqual(new Date());
  const { agent: admin } = await signedIn(t, ['admin']);
  const list = await admin
    .get('/api/v1/admin/reservations')
    .query({ spaceId: room.id, status: 'unclaimed' })
    .expect(200);
  expect(list.body.data.total).toBe(1);
  expect(list.body.data.items[0]).toMatchObject({ id: before.id, noShowAt: new Date().toISOString() });
  expect(await t.prisma.spaceAttendee.count({ where: { userId: walk.id } })).toBe(1);
});

it('공간 관리 권한과 사업명, 차단 일정, 이용시간 및 예약 중 삭제를 검사한다', async () => {
  const { agent: staff } = await signedIn(t, ['staff']);
  const { agent } = await signedIn(t);
  const url = '/api/v1/admin/spaces';
  const data = {
    name: '체육실',
    category: '강당',
    branch: '관리검증점',
    floor: '3층',
    capacity: 1,
    description: '운동 공간',
    maxHours: 1,
    reportProgram: '시설 이용',
    reservable: true,
  };
  await agent.post(url).send(data).expect(403);
  await staff
    .post(url)
    .send({ ...data, reportProgram: '잘못된 사업명' })
    .expect(400);
  const room = await staff.post(url).send(data).expect(201);
  const id = room.body.data.id;
  const publicRoom = await agent.get('/api/v1/spaces/' + id).expect(200);
  expect(publicRoom.body.data.reportProgram).toBeUndefined();
  expect(room.body.data.reportProgram).toBeTruthy();
  await agent
    .post(book(id))
    .send({ ...request(), endTime: '13:00' })
    .expect(400);
  const blockUrl = url + '/' + id + '/blocks';
  const body = { date: today, startTime: '11:30', endTime: '12:30', reason: '동아리 행사' };
  const block = await staff.post(blockUrl).send(body).expect(201);
  await staff.post(blockUrl).send(body).expect(409);
  await agent.post(book(id)).send(request()).expect(409);
  await staff.delete(blockUrl + '/' + block.body.data.id).expect(200);
  const saved = await agent.post(book(id)).send(request()).expect(201);
  await staff.delete(url + '/' + id).expect(409);
  await staff
    .post('/api/v1/admin/reservations/' + saved.body.data.id + '/status')
    .send({ action: 'cancel', reason: '대관 변경' })
    .expect(201);
  await staff.delete(url + '/' + id).expect(200);
  await t.http.get('/api/v1/spaces/' + id).expect(404);
});
