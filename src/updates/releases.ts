import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { env } from '../config/env';
import { AppException } from '../common/app-exception';

export const platformSchema = z.enum(['ios', 'android']);
export const flavorSchema = z.enum(['user', 'admin']);
export const channelSchema = z.enum(['preview', 'production']);
export const runtimeSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const variant = z.object({
  id: z.uuid(),
  runtime: runtimeSchema,
  assetCount: z.number().int().nonnegative().optional(),
});
const batchSchema = z.object({
  createdAt: z.iso.datetime(),
  message: z.string().max(240),
  channel: channelSchema,
  user: z.object({ ios: variant, android: variant }),
  admin: z.object({ ios: variant, android: variant }),
});
const iosBatchSchema = batchSchema.omit({ admin: true }).extend({ user: z.object({ ios: variant }) });
type Target = { flavor: z.infer<typeof flavorSchema>; platform: z.infer<typeof platformSchema> } & z.infer<
  typeof variant
>;
export type ReleaseBatch = Pick<z.infer<typeof batchSchema>, 'createdAt' | 'message' | 'channel'> & {
  targets: Target[];
  directory: string;
};
export function releaseRoot() {
  const root = env().OTA_DIRECTORY;
  if (!root) throw new AppException('NOT_CONFIGURED', '앱 업데이트 저장소가 연결되지 않았습니다.');
  return root;
}
// 공개된 디렉터리는 불변이다. 앱의 주기적인 확인마다 디스크에서 다시 읽지 않는다.
const indexCache = new Map<string, ReleaseBatch>();
async function loadBatch(directory: string, iosOnly: boolean): Promise<ReleaseBatch> {
  const cached = indexCache.get(directory);
  if (cached) return cached;
  const file = JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'));
  const full = iosOnly ? undefined : batchSchema.parse(file);
  const batch = full ?? iosBatchSchema.parse(file);
  const targets: Target[] = [{ flavor: 'user', platform: 'ios', ...batch.user.ios }];
  if (full) {
    targets.push({ flavor: 'user', platform: 'android', ...full.user.android });
    for (const platform of platformSchema.options) {
      targets.push({ flavor: 'admin', platform, ...full.admin[platform] });
    }
  }
  for (const target of targets) {
    if (target.assetCount !== undefined) continue;
    const manifest = JSON.parse(
      await readFile(join(directory, target.flavor + '-' + target.platform + '.json'), 'utf8'),
    );
    target.assetCount =
      (manifest.launchAsset ? 1 : 0) + (Array.isArray(manifest.assets) ? manifest.assets.length : 0);
  }
  const { createdAt, message, channel } = batch;
  const row = { createdAt, message, channel, directory, targets };
  if (indexCache.size >= 256) {
    const first = indexCache.keys().next();
    if (!first.done) indexCache.delete(first.value);
  }
  indexCache.set(directory, row);
  return row;
}
async function readDirectory(iosOnly: boolean): Promise<ReleaseBatch[]> {
  const parent = join(releaseRoot(), iosOnly ? 'user-ios-releases' : 'releases');
  const pattern = iosOnly ? /^[0-9a-f]{40}$/ : /^\d{13}-[0-9a-f-]{36}$/;
  let dirs;
  try {
    dirs = await readdir(parent, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return Promise.all(
    dirs
      .filter((e) => e.isDirectory() && pattern.test(e.name))
      .sort((a, b) => b.name.localeCompare(a.name))
      .map((e) => loadBatch(join(parent, e.name), iosOnly)),
  );
}

export async function batches(): Promise<ReleaseBatch[]> {
  return (await Promise.all([readDirectory(false), readDirectory(true)])).flat();
}
