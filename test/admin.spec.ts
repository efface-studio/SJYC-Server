import { clearRateLimits, createTestApp, type TestContext } from './app';
import { createProgram, createUser, loginAgent, signedIn } from './fixtures';

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.app.close();
});
beforeEach(() => clearRateLimits(t));

describe('관리자 접근', () => {
  it('요약에서는 실제 모집 중인 프로그램만 세고, 연락처·신청서·공지 본문을 제외한다', async () => {
    const { agent } = await signedIn(t, ['staff']);
    const target = '/api/v1/admin/dashboard';
    const before = await agent.get(target).expect(200);
    const program = await createProgram(t);
    const full = await createProgram(t, { capacity: 1 });
    await t.prisma.program.update({ where: { id: full.id }, data: { appliedCount: 1 } });
    await createProgram(t, { status: 'draft' });
    await createProgram(t, { recruitStartsInDays: 2 });
    await createProgram(t, { recruitStartsInDays: -4, recruitEndsInDays: -1 });
    const member = await createUser(t);
    const submitted = await t.prisma.programApplication.create({
      data: {
        receiptNo: `summary-${program.id}`,
        userId: member.id,
        programId: program.id,
        applicantName: member.name,
        phone: '010-0000-0000',
        note: '신청 내용',
      },
    });
    const notice = await t.prisma.notice.create({
      data: { title: '요약에 보이는 공지', category: 'center', body: '공지 본문' },
    });
    const { body } = await agent.get(target).expect(200);
    expect(body.data.programsOpen).toBe(before.body.data.programsOpen + 1);
    expect(body.data.recentApplications).toContainEqual({
      id: submitted.id,
      programTitle: program.title,
      applicantName: member.name,
      status: 'submitted',
      createdAt: submitted.createdAt.toISOString(),
    });
    expect(body.data.recentNotices).toContainEqual({
      id: notice.id,
      title: notice.title,
      status: 'draft',
      updatedAt: notice.updatedAt.toISOString(),
    });
  });

  it('일반 회원은 403, 직원은 대시보드·회원 조회만, 감사 로그는 최고 관리자부터', async () => {
    const member = await signedIn(t);
    await member.agent.get('/api/v1/admin/dashboard').expect(403);
    await t.http.get('/api/v1/admin/dashboard').expect(401);

    const staff = await signedIn(t, ['staff']);
    const dash = await staff.agent.get('/api/v1/admin/dashboard?periodDays=30').expect(200);
    expect(dash.body.data).toMatchObject({
      programsOpen: expect.any(Number),
      inquiriesOpen: expect.any(Number),
      recentApplications: expect.any(Array),
    });
    await staff.agent.get('/api/v1/admin/members').expect(200);
    await staff.agent
      .patch(`/api/v1/admin/members/${member.user.id}`)
      .send({ status: 'suspended' })
      .expect(403);
    await staff.agent.get('/api/v1/admin/audit-events').expect(403);
  });
});

describe('회원 관리', () => {
  it('이름·이메일 검색과 상태 필터, 담당 동아리 ID 를 함께 내려준다', async () => {
    const { agent } = await signedIn(t, ['admin']);
    const tag = `검색${Date.now()}`;
    const u = await createUser(t, { name: `${tag} 회원` });
    await createUser(t, { name: `${tag} 정지`, status: 'suspended' });
    const club = await t.prisma.club.create({
      data: { name: `담당${tag}`, field: '음악', summary: '-', description: '-', meetingInfo: '-' },
    });
    await t.prisma.clubManager.create({ data: { clubId: club.id, userId: u.id } });

    const all = await agent.get(`/api/v1/admin/members?q=${encodeURIComponent(tag)}`).expect(200);
    expect(all.body.data.total).toBe(2);
    const active = await agent.get(`/api/v1/admin/members?q=${encodeURIComponent(tag)}&status=active`);
    expect(active.body.data.items).toMatchObject([{ id: u.id, managedClubIds: [club.id] }]);
    expect(JSON.stringify(all.body.data)).not.toContain('passwordHash');

    const managerAgent = await loginAgent(t, u.email);
    const session = await managerAgent.get('/api/v1/auth/session').expect(200);
    expect(session.body.data.user.managedClubIds).toEqual([club.id]);
  });

  it('역할 부여 규칙: 자기 자신·개발자 계정·개발자 역할은 막고, 변경은 감사 로그에 남는다', async () => {
    const { user: admin, agent } = await signedIn(t, ['admin']);
    const target = await createUser(t, { name: '대상회원' });
    const dev = await createUser(t, { roles: ['developer'] });

    const self = await agent
      .patch(`/api/v1/admin/members/${admin.id}`)
      .send({ status: 'suspended' })
      .expect(409);
    expect(self.body.error.reason).toBe('INVALID_STATE');
    await agent.patch(`/api/v1/admin/members/${dev.id}`).send({ status: 'suspended' }).expect(403);
    await agent
      .patch(`/api/v1/admin/members/${target.id}`)
      .send({ roles: ['developer'] })
      .expect(403);
    await agent.patch(`/api/v1/admin/members/${target.id}`).send({ roles: [] }).expect(400);
    await agent.patch(`/api/v1/admin/members/${target.id}`).send({}).expect(400);

    const memberSession = await loginAgent(t, target.email);
    const ok = await agent.patch(`/api/v1/admin/members/${target.id}`).send({ roles: ['member', 'staff'] });
    expect(ok.status).toBe(200);
    expect(ok.body.data.roles).toEqual(['member', 'staff']);
    await memberSession.get('/api/v1/auth/session').expect(401);
    const staffSession = await loginAgent(t, target.email);
    await agent
      .patch(`/api/v1/admin/members/${target.id}`)
      .send({ roles: ['staff', 'member'] })
      .expect(200);
    await staffSession.get('/api/v1/admin/dashboard').expect(200);
    const log = await agent.get(`/api/v1/admin/audit-events?q=${encodeURIComponent('대상회원')}`).expect(200);
    expect(log.body.data.items[0]).toMatchObject({ action: 'user.update', targetId: target.id });

    const developer = await signedIn(t, ['developer']);
    await developer.agent
      .patch(`/api/v1/admin/members/${target.id}`)
      .send({ roles: ['developer'] })
      .expect(200);
  });

  it('정지하면 그 회원의 세션이 즉시 끊긴다', async () => {
    const { agent } = await signedIn(t, ['admin']);
    const target = await signedIn(t);
    await target.agent.get('/api/v1/me/notifications').expect(200);
    await agent.patch(`/api/v1/admin/members/${target.user.id}`).send({ status: 'suspended' }).expect(200);
    await target.agent.get('/api/v1/me/notifications').expect(401);
  });
});
