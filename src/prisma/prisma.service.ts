import { Global, Injectable, Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '../common/logger';

export function isDatabaseUnavailable(error: unknown): boolean {
  const temporaryCodes = ['P1001', 'P1002', 'P1017', 'P2024'];
  if (error instanceof Prisma.PrismaClientKnownRequestError) return temporaryCodes.includes(error.code);
  if (!(error instanceof Prisma.PrismaClientInitializationError)) return false;
  if (error.errorCode) return temporaryCodes.includes(error.errorCode);
  // Prisma 6은 첫 쿼리에서 초기 연결이 실패하면 P1001 코드를 생략한다.
  return /^Can't reach database server at `/m.test(error.message);
}

export type Tx = Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    try {
      await this.$connect();
    } catch (error) {
      if (!isDatabaseUnavailable(error)) throw error;
      // 다음 쿼리에서 Prisma가 다시 연결한다. 그동안 헬스 체크에는 503을 반환한다.
      logger.warn('DB 연결 대기 중입니다. 다음 요청에서 다시 연결합니다.');
    }
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}

@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}
