import { Test } from '@nestjs/testing';
import { RateLimitService } from '../common/rate-limit';
import { PrismaService } from '../prisma/prisma.service';
import { PhoneSignup } from './phone-signup';
import { SignupSms } from './signup-sms';

describe('가입 인증 만료 정리', () => {
  const deleteMany = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    deleteMany.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  async function startCleanup() {
    const module = await Test.createTestingModule({
      providers: [
        PhoneSignup,
        { provide: PrismaService, useValue: { signupPhoneChallenge: { deleteMany } } },
        { provide: RateLimitService, useValue: {} },
        { provide: SignupSms, useValue: {} },
      ],
    }).compile();
    return module.init();
  }

  it('실패가 반복되면 간격을 늘리고 성공하면 원래 주기로 돌아간다', async () => {
    deleteMany.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error()).mockResolvedValue({});
    const module = await startCleanup();
    try {
      const intervals: [minutes: number, calls: number][] = [
        [1, 1],
        [1, 1],
        [1, 2],
        [3, 2],
        [1, 3],
        [1, 4],
      ];
      for (const [minutes, calls] of intervals) {
        await vi.advanceTimersByTimeAsync(minutes * 60_000);
        expect(deleteMany).toHaveBeenCalledTimes(calls);
      }
    } finally {
      await module.close();
    }
  });

  it('정리가 진행 중이면 겹쳐 실행하지 않고 종료 뒤에는 재예약하지 않는다', async () => {
    let complete!: () => void;
    deleteMany.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
    );
    const module = await startCleanup();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(deleteMany).toHaveBeenCalledTimes(1);
    await module.close();
    complete();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(deleteMany).toHaveBeenCalledTimes(1);
  });
});
