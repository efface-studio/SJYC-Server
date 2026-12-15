import { Controller, Get, Module } from '@nestjs/common';
import { AnonymousRead, Public } from '../common/auth';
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
  @AnonymousRead()
  @Get()
  async check() {
    await Promise.all([this.prisma.$queryRaw`SELECT 1`, this.redis.ping()]);
    return { status: 'ok' };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
