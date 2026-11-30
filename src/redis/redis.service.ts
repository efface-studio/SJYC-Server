import { Global, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { logger } from '../common/logger';
import { env } from '../config/env';

/** rate limit·출석 코드 시도 횟수 등 짧게 쓰는 값 */
@Injectable()
export class RedisService extends Redis implements OnModuleDestroy {
  constructor() {
    super(env().REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: false });
    let disconnected = false;
    this.on('error', (error: Error) => {
      if (!disconnected) logger.warn({ errorType: error.name }, 'Redis 연결 오류로 재시도합니다');
      disconnected = true;
    });
    this.on('ready', () => {
      if (disconnected) logger.info('Redis 연결이 복구됐습니다');
      disconnected = false;
    });
  }
  async onModuleDestroy() {
    await this.quit();
  }
}

@Global()
@Module({ providers: [RedisService], exports: [RedisService] })
export class RedisModule {}
