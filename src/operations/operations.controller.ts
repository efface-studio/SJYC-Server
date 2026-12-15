import { DeveloperConsole } from './developer-console';
import { Body, Controller, Get, Module, Put } from '@nestjs/common';
import type { User } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AnonymousRead, CurrentUser, Public, RequirePermission } from '../common/auth';
import { AppException } from '../common/app-exception';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { settingsSchema, settingsWriteSchema, type SettingsRecord } from '../shared/domain/site-settings';
import { policyKey, readContact } from '../auth/login-contact';
import {
  contactPatch,
  type ContactPatch,
  type ContactSettings,
  audienceLabels,
} from '../shared/domain/login-contact';
import { recentServerLogs } from './server-logs';

@Controller()
export class OperationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private reading?: Promise<SettingsRecord>;

  @Public()
  @AnonymousRead()
  @Get('site/settings')
  settings(): Promise<SettingsRecord> {
    // 동시에 진행 중인 공개 설정 조회만 공유한다. 완료된 응답은 캐시하지 않는다.
    if (this.reading) return this.reading;
    const request = this.readSettings().finally(() => {
      if (this.reading === request) this.reading = undefined;
    });
    this.reading = request;
    return request;
  }

  private async readSettings(): Promise<SettingsRecord> {
    const row = await this.prisma.siteSettings.findUnique({
      where: { id: 'site' },
      select: { version: true, values: true },
    });
    return row
      ? { version: row.version, values: settingsSchema.parse(row.values) }
      : { version: 0, values: {} };
  }
  @RequirePermission('site.manage')
  @Put('admin/site-settings')
  async update(
    @CurrentUser() actor: User,
    @Body(new ZodPipe(settingsWriteSchema)) input: SettingsRecord,
  ): Promise<SettingsRecord> {
    const saved = await this.prisma.$transaction(async (tx) => {
      const { version, values } = input;
      const next = { version: version + 1, values };
      const change =
        version === 0
          ? await tx.siteSettings.createMany({ data: [{ id: 'site', ...next }], skipDuplicates: true })
          : await tx.siteSettings.updateMany({ where: { id: 'site', version }, data: next });
      if (change.count !== 1)
        throw new AppException('CONFLICT', '다른 관리자가 수정했습니다. 최신 설정을 불러와 주세요.');
      await this.audit.record(
        actor,
        {
          action: 'site.settings.update',
          targetType: 'site_settings',
          targetId: 'site',
          summary: '사이트 설정 변경',
        },
        tx,
      );
      return next;
    });
    this.reading = undefined;
    return saved;
  }
  @RequirePermission('site.manage')
  @Get('admin/login-contact')
  async loginContact(): Promise<ContactSettings> {
    const [user, admin] = await Promise.all([
      readContact(this.prisma, 'user'),
      readContact(this.prisma, 'admin'),
    ]);
    return { user, admin };
  }
  @RequirePermission('site.manage')
  @Put('admin/login-contact')
  async setLoginContact(@CurrentUser() actor: User, @Body(new ZodPipe(contactPatch)) input: ContactPatch) {
    const { audience, version, ...rule } = input,
      id = policyKey(audience);
    await this.prisma.$transaction(async (tx) => {
      const before = await readContact(tx, audience);
      const saved =
        version === 0
          ? await tx.siteSettings.createMany({
              data: [{ id, values: rule, version: 1 }],
              skipDuplicates: true,
            })
          : await tx.siteSettings.updateMany({
              where: { id, version },
              data: { values: rule, version: { increment: 1 } },
            });
      if (saved.count !== 1)
        throw new AppException('CONFLICT', '다른 관리자가 변경했습니다. 최신 설정을 확인해 주세요.');
      await this.audit.record(
        actor,
        {
          action: 'auth.contact-policy.update',
          targetType: 'site_settings',
          targetId: id,
          summary: audienceLabels[audience] + ' 미인증 로그인 정책 변경',
        },
        tx,
        { before: JSON.stringify(before.rule), after: JSON.stringify(rule) },
      );
    });
    return this.loginContact();
  }
  @RequirePermission('developer.access')
  @Get('admin/server-logs')
  logs() {
    return recentServerLogs();
  }
}
@Module({ controllers: [OperationsController, DeveloperConsole] })
export class OperationsModule {}
