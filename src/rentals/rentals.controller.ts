import { Body, Controller, Get, Module, Param, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import type { User } from '@prisma/client';
import { CurrentUser, Public, RequirePermission } from '../common/auth';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { RentalsService } from './rentals.service';
import { loanSchema, itemSchema, type LoanInput } from './rental-input';
const handover = z.object({ action: z.enum(['issue', 'return']) });
@Controller()
export class RentalsController {
  constructor(
    private readonly rentals: RentalsService,
    private readonly db: PrismaService,
  ) {}
  @Public() @Get('rentals/items') items() {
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
  @RequirePermission('space.manage') @Get('admin/rentals') async admin() {
    return { items: await this.rentals.catalog(true), loans: await this.rentals.list() };
  }
  @RequirePermission('space.manage') @Post('admin/rentals/items') create(
    @Body(new ZodPipe(itemSchema)) input: z.infer<typeof itemSchema>,
  ) {
    return this.db.rentalItem.create({ data: input });
  }
  @RequirePermission('space.manage') @Put('admin/rentals/items/:id') update(
    @Param('id') id: string,
    @Body(new ZodPipe(itemSchema)) input: z.infer<typeof itemSchema>,
  ) {
    return this.db.rentalItem.update({ where: { id }, data: input });
  }
  @RequirePermission('space.manage') @Post('admin/rentals/:id/handover') handle(
    @Param('id') id: string,
    @Body(new ZodPipe(handover)) input: z.infer<typeof handover>,
  ) {
    return this.rentals.handover(id, input.action);
  }
}
@Module({ controllers: [RentalsController], providers: [RentalsService], exports: [RentalsService] })
export class RentalsModule {}
