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

async function gatewayReason(response: Response) {
  const headers = response.headers;
  if (headers.has('x-request-id') || headers.has('set-cookie')) return 'origin';
  if (!headers.has('retry-after')) return 'gateway';

  // Cloudflare가 원본 연결 실패에 생성하는 오류만 구분한다. 서비스의 대기 지시는 유지한다.
  const size = Number(headers.get('content-length'));
  if (
    headers.get('retry-after') !== '60' ||
    !headers.get('content-type')?.startsWith('application/json') ||
    !(size > 0 && size <= 4096)
  )
    return 'backoff';
  const data: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  if (
    data &&
    typeof data === 'object' &&
    'cloudflare_error' in data &&
    data.cloudflare_error === true &&
    'error_name' in data &&
    data.error_name === 'origin_bad_gateway' &&
    'error_code' in data &&
    data.error_code === 502 &&
    'retryable' in data &&
    data.retryable === true
  )
    return 'connector';
  return 'backoff';
}

export default {
  async fetch(request: Request): Promise<Response> {
    // Cloudflare 경로의 *는 쿼리뿐 아니라 하위 경로도 일치시킨다.
    if (!canRetry(request)) return fetch(request);

    const headers = new Headers(request.headers);
    if (!headers.has('accept') || headers.get('accept') === '*/*') headers.set('accept', 'application/json');
    const outgoing = new Request(request, { headers });
    const deadline = Date.now() + retryWindowMs;
    let response = await fetch(outgoing);
    for (let attempt = 1; response.status === 502; attempt++) {
      const reason = await gatewayReason(response);
      console.warn('sjyc-public-read-502', reason, attempt);
      if (
        reason === 'origin' ||
        reason === 'backoff' ||
        attempt >= maxAttempts ||
        request.signal.aborted ||
        Date.now() >= deadline
      ) {
        break;
      }
      await response.body?.cancel();
      response = await fetch(outgoing);
    }
    return response;
  },
};
