import { Injectable, type OnModuleInit, type OnModuleDestroy } from '@nestjs/common';
import { noShowCancellation } from './occupancy';
import { PrismaService } from '../prisma/prisma.service';
import { logger } from '../common/logger';
import { todayKst } from '../shared/lib/format';
import { ARRIVAL_GRACE_MS, clockKst } from '../shared/domain/space';

// 요청이 없어도 종료 시각에 자동 퇴실한다. 10분 경계는 예약 요청에서도 다시 확인한다.
@Injectable()
export class CloseUsage implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  constructor(private readonly db: PrismaService) {}
  onModuleInit() {
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.close();
      } catch {
        logger.warn('시설 이용 종료 처리 실패');
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), 60000);
    this.timer.unref();
    void tick();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async close(now = new Date()) {
    const day = todayKst(now),
      time = clockKst(now);
    const deadline = new Date(+now - ARRIVAL_GRACE_MS);
    const expiredDay = todayKst(deadline),
      expiredTime = clockKst(deadline);
    await this.db
      .$executeRaw`UPDATE "SpaceReservation" SET "checkedOutAt"=(("date"||'T'||"endTime")::timestamp - interval '9 hours'),"updatedAt"=now() AT TIME ZONE 'UTC'
       WHERE "checkedInAt" IS NOT NULL AND "checkedOutAt" IS NULL AND status='approved'
       AND ("date"<${day} OR ("date"=${day} AND "endTime"<=${time}))`;
    await this.db.spaceReservation.updateMany({
      where: {
        status: { in: ['approved', 'pending'] },
        checkedInAt: null,
        checkedOutAt: null,
        date: expiredDay,
        startTime: { lte: expiredTime },
        endTime: { gt: expiredTime },
      },
      data: noShowCancellation(now),
    });
  }
}
