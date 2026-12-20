import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../deploy/public-read/worker';

const origin = 'https://sjyc.efface.dev';
const paths = ['health', 'programs', 'spaces', 'notices', 'site/settings'];
const endpoint = origin + '/api/v1/programs';

function mockGateway() {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', send);
  return send;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('공개 조회 502 처리', () => {
  it('운영 경로는 공개 조회 5개로 한정하고 별도 공개 호스트를 만들지 않는다', () => {
    const config = JSON.parse(readFileSync('deploy/public-read/wrangler.json', 'utf8'));
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.routes).toEqual(
      paths.map((path) => ({ pattern: origin + '/api/v1/' + path + '*', zone_name: 'efface.dev' })),
    );
  });

  it.each(paths)('%s 조회가 복구되면 요청과 실제 응답을 보존한다', async (path) => {
    const request = new Request(origin + '/api/v1/' + path + '?page=1');
    const first = new Response('gateway', { status: 502 });
    const last = Response.json({ success: true }, { headers: { 'Cache-Control': 'no-store' } });
    const send = mockGateway().mockResolvedValueOnce(first).mockResolvedValueOnce(last);
    expect(await worker.fetch(request)).toBe(last);
    expect(send.mock.calls).toEqual([[request], [request]]);
    expect(first.bodyUsed).toBe(true);
    expect(last.bodyUsed).toBe(false);
  });

  it('반복 장애 시 총 네 번까지만 시도하고 마지막 502를 전달한다', async () => {
    const send = mockGateway().mockImplementation(async () => new Response('bad gateway', { status: 502 }));
    const response = await worker.fetch(new Request(endpoint));
    expect(send).toHaveBeenCalledTimes(4);
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('bad gateway');
  });

  it.each([200, 301, 400, 401, 403, 404, 429, 500, 503, 504])(
    '상태 %i는 한 번만 요청한다',
    async (status) => {
      const response = new Response(null, { status });
      const send = mockGateway().mockResolvedValue(response);
      expect(await worker.fetch(new Request(endpoint))).toBe(response);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['x-request-id', 'retry-after', 'set-cookie'])(
    '502 응답에 %s가 있으면 반복하지 않는다',
    async (key) => {
      const response = new Response(null, { status: 502, headers: { [key]: '1' } });
      const send = mockGateway().mockResolvedValue(response);
      expect(await worker.fetch(new Request(endpoint))).toBe(response);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('인증, 하위 경로, 다른 호스트, 변경 요청을 반복하지 않는다', async () => {
    const response = new Response(null, { status: 502 });
    const send = mockGateway().mockResolvedValue(response);
    const requests = [
      ...['authorization', 'cookie', 'range', 'upgrade', 'x-api-key', 'x-xsrf-token'].map(
        (name) => new Request(endpoint, { headers: { [name]: 'test' } }),
      ),
      ...['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map(
        (method) => new Request(endpoint, { method }),
      ),
      new Request(endpoint + '/detail'),
      new Request(endpoint + '-other'),
      new Request(origin + '/api/v1/auth/session'),
      new Request(origin + '/api/v1/me/reservations'),
      new Request('https://example.com/api/v1/programs'),
    ];
    for (const request of requests) {
      expect(await worker.fetch(request)).toBe(response);
    }
    expect(send.mock.calls).toEqual(requests.map((request) => [request]));
  });

  it('시간이 지났거나 요청이 취소되면 더 요청하지 않는다', async () => {
    const response = new Response(null, { status: 502 });
    const send = mockGateway().mockResolvedValue(response);
    const request = new Request(endpoint);
    vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(2500);
    expect(await worker.fetch(request)).toBe(response);
    const controller = new AbortController();
    const aborted = new Request(endpoint, { signal: controller.signal });
    send.mockImplementationOnce(async () => {
      controller.abort();
      return response;
    });
    expect(await worker.fetch(aborted)).toBe(response);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
