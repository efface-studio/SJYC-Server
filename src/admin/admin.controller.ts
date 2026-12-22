import { ReportsController } from '../reports/reports.controller';
import { FacilitiesController } from './facilities.controller';
import { Body, Controller, Get, Module, Param, Patch, Post, Header, Query } from '@nestjs/common';
import type { User as UserRow } from '@prisma/client';
import { z } from 'zod';
import { AuthModule } from '../auth/auth.controller';
import { CurrentUser, RequirePermission } from '../common/auth';
import { ZodPipe } from '../common/zod.pipe';
import { AdminContentController } from './admin-content.controller';
import { AdminContentService } from './admin-content.service';
import { AdminOpsController } from './admin-ops.controller';
import { AdminOpsService } from './admin-ops.service';
import { type AdminListQuery, adminListQuery } from './admin-query';
import { AdminService, type MemberPatch } from './admin.service';

import { MemberActions, memberAction } from './member-actions';

const dashboardQuery = z.object({
  periodDays: z.coerce.number().int().min(1).max(365).catch(7).default(7),
});

const auditQuery = adminListQuery.extend({
  pageSize: z.coerce.number().int().min(1).max(50).catch(20).default(20),
});

const memberPatch = z
  .object({
    roles: z
      .array(z.enum(['member', 'staff', 'admin', 'developer']))
      .min(1, { error: '역할을 1개 이상 지정해 주세요.' })
      .optional(),
    status: z.enum(['active', 'suspended', 'withdrawn']).optional(),
  })
  .refine((v) => v.roles || v.status, { error: '변경할 항목이 없습니다.' });

@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly memberActions: MemberActions,
  ) {}

  @RequirePermission('admin.access')
  @Get('dashboard')
  dashboard(@Query(new ZodPipe(dashboardQuery)) q: z.infer<typeof dashboardQuery>) {
    return this.admin.dashboard(q.periodDays);
  }

  @RequirePermission('member.read')
  @Get('members')
  members(@Query(new ZodPipe(adminListQuery)) q: AdminListQuery) {
    return this.admin.members(q);
  }

  @RequirePermission('member.read')
  @Get('members/:id')
  member(@Param('id') id: string) {
    return this.admin.member(id);
  }

  @RequirePermission('member.manage')
  @Patch('members/:id')
  updateMember(
    @CurrentUser() me: UserRow,
    @Param('id') id: string,
    @Body(new ZodPipe(memberPatch)) patch: MemberPatch,
  ) {
    return this.admin.updateMember(me, id, patch);
  }

  @RequirePermission('member.manage')
  @Get('members/:id/activity-options')
  activityOptions(@CurrentUser() actor: UserRow, @Param('id') id: string) {
    return this.memberActions.options(actor, id);
  }

  @RequirePermission('member.manage')
  @Post('members/:id/actions')
  @Header('Cache-Control', 'no-store')
  memberAction(
    @CurrentUser() actor: UserRow,
    @Param('id') id: string,
    @Body(new ZodPipe(memberAction)) command: z.infer<typeof memberAction>,
  ) {
    return this.memberActions.execute(actor, id, command);
  }

  @RequirePermission('audit.read')
  @Get('audit-events')
  audit(@Query(new ZodPipe(auditQuery)) q: AdminListQuery) {
    return this.admin.auditEvents(q);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [
    ReportsController,
    FacilitiesController,
    AdminController,
    AdminContentController,
    AdminOpsController,
  ],
  providers: [MemberActions, AdminService, AdminContentService, AdminOpsService],
  exports: [AdminOpsService],
})
export class AdminModule {}
