import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resetEnvCache } from '../src/config/env';
import { batches } from '../src/updates/releases';

it('기존 묶음이 없는 환경에서도 iOS 사용자 앱 한 건만 등록한다', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sjyc-user-ios-'));
  vi.stubEnv('OTA_DIRECTORY', root);
  resetEnvCache();
  try {
    const folder = join(root, 'user-ios-releases', 'a'.repeat(40));
    await mkdir(folder, { recursive: true });
    const variant = { id: randomUUID(), runtime: 'store', assetCount: 2 };
    await writeFile(
      join(folder, 'release.json'),
      JSON.stringify({
        createdAt: new Date().toISOString(),
        message: '확인',
        channel: 'production',
        user: { ios: variant },
      }),
    );
    const releases = await batches();
    expect(releases).toHaveLength(1);
    expect(releases[0]?.targets).toEqual([{ flavor: 'user', platform: 'ios', ...variant }]);
  } finally {
    vi.unstubAllEnvs();
    resetEnvCache();
    await rm(root, { recursive: true, force: true });
  }
});
