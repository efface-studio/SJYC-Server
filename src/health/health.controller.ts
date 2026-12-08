import { Controller, Get, Module } from '@nestjs/common';
import { Public } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /** 로드밸런서·배포 확인용 — DB·Redis 연결까지 확인한다 */
  @Public()
  @Get()
  async check() {
    await this.prisma.$queryRaw`SELECT 1`;
    await this.redis.ping();
    return { status: 'ok' };
  }

  @Public()
  @Get('deployment')
  deployment() {
    return { revision: process.env.SJYC_DEPLOY_SHA ?? null, userIosOta: 1 };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
