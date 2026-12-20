const publicPaths = new Set([
  '/api/v1/health',
  '/api/v1/programs',
  '/api/v1/spaces',
  '/api/v1/notices',
  '/api/v1/site/settings',
]);
const singleAttemptHeaders = ['authorization', 'cookie', 'range', 'upgrade', 'x-api-key', 'x-xsrf-token'];
const maxAttempts = 4;
const retryWindowMs = 2500;

function canRetry(request: Request) {
  if (request.method !== 'GET' || request.body !== null) return false;
  const url = new URL(request.url);
  return (
    url.origin === 'https://sjyc.efface.dev' &&
    publicPaths.has(url.pathname) &&
    !singleAttemptHeaders.some((name) => request.headers.has(name))
  );
}

export default {
  async fetch(request: Request): Promise<Response> {
    // Cloudflare 경로의 *는 쿼리뿐 아니라 하위 경로도 일치시킨다.
    if (!canRetry(request)) return fetch(request);

    const deadline = Date.now() + retryWindowMs;
    let response = await fetch(request);
    for (let attempt = 1; attempt < maxAttempts; attempt++) {
      // API가 직접 발행한 오류, 요청 제한, 세션 변경은 그대로 전달한다.
      if (
        response.status !== 502 ||
        response.headers.has('x-request-id') ||
        response.headers.has('retry-after') ||
        response.headers.has('set-cookie') ||
        request.signal.aborted ||
        Date.now() >= deadline
      ) {
        break;
      }
      await response.body?.cancel();
      response = await fetch(request);
    }
    return response;
  },
};
