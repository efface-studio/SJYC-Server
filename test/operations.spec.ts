import { RateLimitService } from '../src/common/rate-limit';
import { quietHealth } from '../src/common/logger';
import { SessionService } from '../src/auth/session.service';
import { OperationsController } from '../src/operations/operations.controller';
import { AuditService } from '../src/audit/audit.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { vi } from 'vitest';
import { createTestApp, type TestContext } from './app';
import { signedIn } from './fixtures';
let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.app.close();
});
it('성공한 짧은 상태 확인만 제외하고 1초 이상 지연·측정 오류·실패는 기록한다', () => {
  const route = '/api/v1/health';
  expect(quietHealth(route, 200, 999)).toBe(true);
  for (const elapsed of [1000, -1, NaN]) expect(quietHealth(route, 200, elapsed)).toBe(false);
  expect(quietHealth(route, 503, 10)).toBe(false);
  expect(quietHealth('/api/v1/admin/health', 200, 10)).toBe(false);
});

it('동시에 들어온 설정 요청을 하나로 합치고 완료 또는 실패 후에는 다시 읽는다', async () => {
  // Prisma의 동적 모델 프록시를 가로채는 테스트이므로 앱이 사용하는 클라이언트와 분리한다.
  const db = new PrismaService();
  const controller = new OperationsController(db, new AuditService(db));
  const reads = vi.spyOn(db.siteSettings, 'findUnique');
  try {
    const records = await Promise.all(Array.from({ length: 24 }, () => controller.settings()));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(records.every((record) => record.version === records[0]!.version)).toBe(true);
    reads.mockImplementationOnce(() => {
      throw new Error('일시적 읽기 실패');
    });
    await expect(controller.settings()).rejects.toThrow('일시적 읽기 실패');
    expect(await controller.settings()).toEqual(records[0]);
    expect(reads).toHaveBeenCalledTimes(3);
  } finally {
    reads.mockRestore();
    await db.$disconnect();
  }
});

it('공개 설정·대여 물품·헬스체크에서만 회원 조회를 생략하고 개인 대여에는 세션을 확인한다', async () => {
  const { agent } = await signedIn(t);
  const resolve = vi.spyOn(t.app.get(SessionService), 'resolve');
  try {
    for (const path of ['site/settings', 'rentals/items', 'health?check=1']) {
      const res = await agent.get('/api/v1/' + path).expect(200);
      expect(res.headers['cache-control']).toContain('no-store');
    }
    expect(resolve).not.toHaveBeenCalled();
    await agent.get('/api/v1/me/rentals').expect(200);
    expect(resolve).toHaveBeenCalledTimes(1);
    await agent.get('/api/v1/admin/rentals').expect(403);
    await t.http.get('/api/v1/me/rentals').expect(401);
  } finally {
    resolve.mockRestore();
  }
});

it('사이트 설정 저장은 관리자 권한과 버전이 맞을 때만 성공하고 감사 기록을 남긴다', async () => {
  const initial = await t.http.get('/api/v1/site/settings').expect(200);
  const version = initial.body.data.version;
  const data = { version, values: { slogan: '테스트 방문 안내' } };
  const staff = await signedIn(t, ['staff']);
  await staff.agent.put('/api/v1/admin/site-settings').send(data).expect(403);
  const admin = await signedIn(t, ['admin']);
  await admin.agent
    .put('/api/v1/admin/site-settings')
    .send({ version, values: { film: '외부 주소' } })
    .expect(400);
  const changes = await Promise.all(
    [1, 2].map(() => admin.agent.put('/api/v1/admin/site-settings').send(data)),
  );
  expect(changes.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await t.http.get('/api/v1/site/settings')).body.data).toMatchObject({
    version: version + 1,
    values: data.values,
  });
  expect(await t.prisma.auditEvent.count({ where: { action: 'site.settings.update' } })).toBe(1);
});
it('서버 로그는 개발자에게만 경로 템플릿과 측정값을 반환한다', async () => {
  const admin = await signedIn(t, ['admin']);
  await admin.agent.get('/api/v1/admin/server-logs').expect('Cache-Control', 'private, no-store').expect(403);
  const dev = await signedIn(t, ['developer']);
  const response = await dev.agent.get('/api/v1/clubs/sjyc-private-example?q=private-query-example');
  const logs = await dev.agent
    .get('/api/v1/admin/server-logs')
    .expect('Cache-Control', 'private, no-store')
    .expect(200);
  const row = logs.body.data.entries.find((e: { id: string }) => e.id === response.headers['x-request-id']);
  expect(row).toMatchObject({ route: '/api/v1/clubs/:id', status: 404, level: 'warn' });
  expect(JSON.stringify(logs.body.data)).not.toContain('private-example');
  expect(JSON.stringify(logs.body.data)).not.toContain('private-query-example');
});

it('동시 요청의 고정 만료 시간을 유지하고 만료가 누락된 카운터도 복구한다', async () => {
  const limiter = t.app.get(RateLimitService);
  const results = await Promise.all(Array.from({ length: 5 }, () => limiter.exceeded('window-test', 3, 60)));
  expect(results.filter(Boolean)).toHaveLength(2);
  await t.redis.expire('rl:window-test', 10);
  await limiter.exceeded('window-test', 3, 60);
  expect(await t.redis.ttl('rl:window-test')).toBeLessThanOrEqual(10);
  await t.redis.persist('rl:window-test');
  expect(await limiter.exceeded('window-test', 3, 60)).toBe(true);
  expect(await t.redis.ttl('rl:window-test')).toBeGreaterThan(0);
});
