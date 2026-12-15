import { Body, Controller, Get, Module, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import type { User } from '@prisma/client';
import { AnonymousRead, CurrentUser, Public, RequirePermission } from '../common/auth';
import { ZodPipe } from '../common/zod.pipe';
import { RentalsService } from './rentals.service';
import { loanSchema, itemSchema, type LoanInput } from './rental-input';
const handover = z.object({ action: z.enum(['issue', 'return']) });
const deskQuery = z.object({ view: z.enum(['current', 'history', 'inventory']).optional() });
@Controller()
export class RentalsController {
  constructor(private readonly rentals: RentalsService) {}
  @Public() @AnonymousRead() @Get('rentals/items') items() {
    return this.rentals.catalog();
  }
  @Get('me/rentals') mine(@CurrentUser() user: User) {
    return this.rentals.list({ userId: user.id });
  }
  @Post('me/rentals') request(@CurrentUser() user: User, @Body(new ZodPipe(loanSchema)) input: LoanInput) {
    return this.rentals.request({ userId: user.id }, input);
  }
  @Post('me/rentals/:id/cancel') cancel(@CurrentUser() user: User, @Param('id') id: string) {
    return this.rentals.cancel({ userId: user.id }, id);
  }
  @RequirePermission('space.manage') @Get('admin/rentals') async admin(
    @Query(new ZodPipe(deskQuery)) { view }: z.infer<typeof deskQuery>,
  ) {
    // 앱은 선택한 탭만 요청한다. 기존 웹의 전체 응답 형식은 유지한다.
    if (view === 'inventory') return { items: await this.rentals.catalog(true), loans: [] };
    if (view) return { items: [], loans: await this.rentals.list(undefined, view) };
    const [items, loans] = await Promise.all([this.rentals.catalog(true), this.rentals.list()]);
    return { items, loans };
  }
  @RequirePermission('space.manage') @Post('admin/rentals/items') create(
    @CurrentUser() actor: User,
    @Body(new ZodPipe(itemSchema)) input: z.infer<typeof itemSchema>,
  ) {
    return this.rentals.createItem(actor, input);
  }
  @RequirePermission('space.manage') @Put('admin/rentals/items/:id') update(
    @CurrentUser() actor: User,
    @Param('id') id: string,
    @Body(new ZodPipe(itemSchema)) input: z.infer<typeof itemSchema>,
  ) {
    return this.rentals.updateItem(actor, id, input);
  }
  @RequirePermission('space.manage') @Post('admin/rentals/:id/handover') handle(
    @CurrentUser() actor: User,
    @Param('id') id: string,
    @Body(new ZodPipe(handover)) input: z.infer<typeof handover>,
  ) {
    return this.rentals.handover(actor, id, input.action);
  }
}
@Module({ controllers: [RentalsController], providers: [RentalsService], exports: [RentalsService] })
export class RentalsModule {}
