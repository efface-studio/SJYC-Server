import { KioskMembershipController } from './kiosk-membership.controller';
import { Body, Controller, Get, Header, Module, Post, Put, Param, Req, Res } from '@nestjs/common';
import { z } from 'zod';
import { companionSchema } from '../shared/domain/membership';
import type { Request, Response } from 'express';
import { Public, RequirePermission } from '../common/auth';
import { ZodPipe } from '../common/zod.pipe';
import { AppException } from '../common/app-exception';
import { AuthModule } from '../auth/auth.controller';
import { AttendanceModule } from '../attendance/attendance.controller';
import { ProgramsModule } from '../programs/programs.controller';
import { PrismaService } from '../prisma/prisma.service';
import { RentalsModule } from '../rentals/rentals.controller';
import { RentalsService } from '../rentals/rentals.service';
import { id, loanSchema, partySchema, guestSchema, guestApplicantSchema } from '../rentals/rental-input';
import { env } from '../config/env';
import { KioskSession } from './kiosk-session';
import { KioskService } from './kiosk.service';
const login = z.object({
  phone: z.string().regex(/^01\d-?\d{3,4}-?\d{4}$/),
  password: z.string().min(1).max(256),
});
const pair = z.object({ key: z.string().min(1).max(512) });
const guest = guestSchema.optional(),
  requestId = z.uuid();
const actions = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('guestVisit'), requestId, containsYouth: z.boolean(), party: partySchema }),
  z.object({ kind: z.literal('end'), ids: z.array(id).min(1).max(48) }),
  z.object({ kind: z.literal('enter'), requestId }),
  z.object({ kind: z.literal('leave'), requestId }),
  z.object({
    kind: z.enum(['reserve', 'quote']),
    id,
    starts: z
      .array(z.string().regex(/^\d\d:00$/))
      .min(1)
      .max(24),
    party: z.array(z.never()).optional(),
    companionNos: companionSchema.default([]),
  }),
  z.object({ kind: z.literal('start'), id, companionNos: companionSchema }),
  z.object({ kind: z.enum(['attend', 'cancelApplication']), id }),
  z.object({ kind: z.literal('enroll'), id, wait: z.boolean(), agree: z.literal(true) }),
  z.object({ kind: z.literal('onsite'), id, party: partySchema, requestId }),
  z.object({ kind: z.literal('rent'), loan: loanSchema, guest: guestApplicantSchema.optional() }),
  z.object({ kind: z.literal('cancelRental'), id, guest }),
]);
const list = z.object({ kind: z.enum(['bookings', 'applications', 'attendance', 'rentals']), guest });
const mode = z.object({ onsiteEnabled: z.boolean(), waitlistEnabled: z.boolean() });
@Controller('kiosk')
@Public()
export class KioskController {
  constructor(
    private readonly sessions: KioskSession,
    private readonly kiosk: KioskService,
    private readonly rentals: RentalsService,
    private readonly db: PrismaService,
  ) {}
  @Get('device') @Header('Cache-Control', 'no-store') async device(@Req() req: Request) {
    try {
      await this.sessions.device(req);
      return { paired: true, wifi: env().KIOSK_WIFI_INFO ?? '' };
    } catch (e) {
      if (e instanceof AppException && e.code === 'FORBIDDEN') return { paired: false, wifi: '' };
      throw e;
    }
  }
  @Post('pair') pair(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body(new ZodPipe(pair)) input: z.infer<typeof pair>,
  ) {
    return this.sessions.pair(req, res, input.key);
  }
  @Post('login') @Header('Cache-Control', 'no-store') login(
    @Req() req: Request,
    @Body(new ZodPipe(login)) input: z.infer<typeof login>,
  ) {
    return this.sessions.login(req, input.phone, input.password);
  }
  @Post('logout') logout(@Req() req: Request) {
    return this.sessions.logout(req);
  }
  @Get('spaces') @Header('Cache-Control', 'no-store') spaces() {
    return this.kiosk.board();
  }
  @Get('programs') programs() {
    return this.db.program.findMany({
      where: {
        status: 'published',
        OR: [{ endsAt: { gte: new Date() } }, { recruitEndsAt: { gte: new Date() } }],
      },
      orderBy: { startsAt: 'asc' },
      select: {
        id: true,
        title: true,
        category: { select: { name: true, group: true } },
        summary: true,
        description: true,
        target: true,
        place: true,
        branch: true,
        startsAt: true,
        endsAt: true,
        recruitStartsAt: true,
        recruitEndsAt: true,
        capacity: true,
        appliedCount: true,
        onsiteEnabled: true,
        waitlistEnabled: true,
      },
    });
  }
  @Post('mine') @Header('Cache-Control', 'no-store') async mine(
    @Req() req: Request,
    @Body(new ZodPipe(list)) q: z.infer<typeof list>,
  ) {
    if (q.kind === 'rentals') return this.rentals.list(await this.sessions.owner(req, q.guest));
    const user = await this.sessions.member(req, q.kind === 'bookings');
    if (q.kind === 'bookings') return this.kiosk.bookings(user, await this.sessions.spaceOnly(req));
    if (q.kind === 'applications') return this.kiosk.applications(user.id);
    return this.kiosk.sessions(user.id);
  }
  @Post('actions') async act(@Req() req: Request, @Body(new ZodPipe(actions)) a: z.infer<typeof actions>) {
    if (a.kind === 'rent')
      return this.rentals.request(await this.sessions.owner(req, a.guest), a.loan, a.guest?.sex);
    if (a.kind === 'cancelRental') return this.rentals.cancel(await this.sessions.owner(req, a.guest), a.id);
    if (a.kind === 'guestVisit' || a.kind === 'onsite') {
      await this.sessions.device(req);
      return a.kind === 'guestVisit'
        ? this.kiosk.guestVisit(a.requestId, a.containsYouth, a.party)
        : this.kiosk.onsite(a.id, a.party, a.requestId);
    }
    const user = await this.sessions.member(req, ['quote', 'reserve', 'start', 'end'].includes(a.kind));
    switch (a.kind) {
      case 'enter':
      case 'leave':
        return this.kiosk.visit(user, a.kind === 'leave', a.requestId);
      case 'quote':
      case 'reserve':
        return this.kiosk.reserve(user, a.id, a.starts, a.companionNos, a.kind === 'quote');
      case 'start':
        return this.kiosk.startBooking(user.id, a.id, a.companionNos);
      case 'end':
        return this.kiosk.finishBookings(user.id, a.ids, await this.sessions.spaceOnly(req));
      case 'attend':
        return this.kiosk.attend(user.id, a.id);
      case 'enroll':
        return this.kiosk.enroll(user, a.id, a.wait);
      case 'cancelApplication':
        return this.kiosk.cancelApplication(user.id, a.id);
    }
  }
}
@Controller('admin/kiosk/programs')
export class KioskProgramSettings {
  constructor(private readonly db: PrismaService) {}
  @RequirePermission('program.write') @Put(':id') save(
    @Param('id') id: string,
    @Body(new ZodPipe(mode)) values: z.infer<typeof mode>,
  ) {
    return this.db.program.update({ where: { id }, data: values, select: { id: true } });
  }
}
@Module({
  imports: [RentalsModule, AuthModule, ProgramsModule, AttendanceModule],
  controllers: [KioskController, KioskProgramSettings, KioskMembershipController],
  providers: [KioskService, KioskSession],
})
export class KioskModule {}
