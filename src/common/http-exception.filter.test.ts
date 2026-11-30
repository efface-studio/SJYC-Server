import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Prisma } from '@prisma/client';
import { HttpExceptionFilter, toErrorResponse } from './http-exception.filter';

describe('HttpExceptionFilter', () => {
  it('DB 연결 오류는 503을 반환하고 내부 메시지는 숨긴다', () => {
    const error = new Prisma.PrismaClientKnownRequestError('internal database address', {
      code: 'P1001',
      clientVersion: Prisma.prismaVersion.client,
    });
    const result = toErrorResponse(error);
    expect(result.status).toBe(503);
    expect(result.body.message).not.toContain('internal');
  });

  it('최초 쿼리에서 코드가 생략된 연결 거절만 503으로 분류한다', () => {
    const version = Prisma.prismaVersion.client;
    const unreachable = new Prisma.PrismaClientInitializationError(
      "Can't reach database server at `host`",
      version,
    );
    const credentials = new Prisma.PrismaClientInitializationError('Authentication failed', version, 'P1000');
    expect(toErrorResponse(unreachable).status).toBe(503);
    expect(toErrorResponse(credentials).status).toBe(500);
  });

  it('일부가 전송된 응답은 실패 상태로 연결을 종료한다', () => {
    const request = new IncomingMessage(new Socket());
    const response = new ServerResponse(request);
    response.write('partial');
    new HttpExceptionFilter().catch(
      new Error('stream failed'),
      new ExecutionContextHost([request, response]),
    );
    expect(response.destroyed).toBe(true);
  });

  it('이미 끝난 응답에는 추가로 쓰지 않는다', () => {
    const request = new IncomingMessage(new Socket());
    const response = new ServerResponse(request);
    response.end();
    new HttpExceptionFilter().catch(new Error('late failure'), new ExecutionContextHost([request, response]));
    expect(response.writableEnded).toBe(true);
    expect(response.destroyed).toBe(false);
  });
});
