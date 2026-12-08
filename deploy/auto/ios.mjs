// Only the local publisher receives the private key. Its input is the unsigned CI export.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID, sign, verify, X509Certificate } from 'node:crypto';
import assert from 'node:assert/strict';

const [input, root, signing, sha, expectedRuntime, message] = process.argv.slice(2);
const api = 'https://sjyc.efface.dev/api/v1';
assert(/^[a-f0-9]{40}$/.test(sha) && message && message.length <= 240);
const load = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const base = fs.realpathSync(input);
const read = (name) => {
  const file = fs.realpathSync(path.resolve(base, name));
  assert(file.startsWith(base + path.sep) && fs.statSync(file).isFile());
  return fs.readFileSync(file);
};
assert.equal(read('deployment-sha').toString().trim(), sha);
assert.equal(read('runtime').toString().trim(), expectedRuntime);
const config = JSON.parse(read('config.json'));
const cert = new X509Certificate(fs.readFileSync(path.join(signing, 'certificate.pem')));
assert(Date.parse(cert.validFrom) <= Date.now() && Date.now() < Date.parse(cert.validTo));
assert.equal(config.ios.bundleIdentifier, 'dev.efface.sjyc');
assert.equal(config.extra.otaTrust, cert.fingerprint256);
assert.equal(config.extra.flavor, 'user');
assert.equal(config.updates.url, api + '/ota/manifest');
assert.deepEqual(config.updates.requestHeaders, {
  'x-sjyc-flavor': 'user',
  'expo-channel-name': 'production',
});
const releases = path.join(root, 'user-ios-releases'),
  assets = path.join(root, 'assets');
for (const dir of [releases, assets]) fs.mkdirSync(dir, { recursive: true });
const dest = path.join(releases, sha);
if (fs.existsSync(dest)) {
  process.stdout.write(load(path.join(dest, 'release.json')).user.ios.id + '\n');
  process.exit(0);
}
const draft = fs.mkdtempSync(path.join(releases, '.staging-'));
const extensions = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  otf: 'font/otf',
  ttf: 'font/ttf',
  json: 'application/json',
};
function asset(name, ext) {
  const data = read(name),
    digest = createHash('sha256').update(data).digest();
  const hex = digest.toString('hex'),
    target = path.join(assets, hex);
  if (!fs.existsSync(target)) {
    const temp = path.join(draft, hex);
    fs.writeFileSync(temp, data);
    try {
      fs.linkSync(temp, target);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    fs.unlinkSync(temp);
  }
  assert(createHash('sha256').update(fs.readFileSync(target)).digest().equals(digest));
  return {
    hash: digest.toString('base64url'),
    key: createHash('md5').update(data).digest('hex'),
    contentType: ext ? (extensions[ext] ?? 'application/octet-stream') : 'application/javascript',
    url: api + '/ota/assets/' + hex,
    ...(ext ? { fileExtension: '.' + ext } : {}),
  };
}
try {
  const meta = JSON.parse(read('metadata.json')).fileMetadata.ios;
  const launchAsset = asset(meta.bundle),
    files = meta.assets.map((x) => asset(x.path, x.ext));
  const createdAt = new Date().toISOString(),
    id = randomUUID();
  const { name, slug, version, scheme, extra } = config;
  const manifest = JSON.stringify({
    id,
    createdAt,
    runtimeVersion: expectedRuntime,
    launchAsset,
    assets: files,
    metadata: {},
    extra: { expoClient: { name, slug, version, scheme, extra }, message },
  });
  const signature = sign(
    'RSA-SHA256',
    Buffer.from(manifest),
    fs.readFileSync(path.join(signing, 'private-key.pem')),
  );
  assert(verify('RSA-SHA256', Buffer.from(manifest), cert.publicKey, signature));
  fs.writeFileSync(path.join(draft, 'user-ios.json'), manifest);
  fs.writeFileSync(path.join(draft, 'user-ios.sig'), signature.toString('base64'));
  fs.writeFileSync(
    path.join(draft, 'release.json'),
    JSON.stringify({
      createdAt,
      channel: 'production',
      message,
      user: { ios: { id, runtime: expectedRuntime, assetCount: files.length + 1 } },
    }),
  );
  fs.renameSync(draft, dest);
  process.stdout.write(id + '\n');
} finally {
  fs.rmSync(draft, { recursive: true, force: true });
}
