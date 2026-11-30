// Release signing and publication for suite plugins. Runs in the tooling container (Node 22).
//
//   node tools/release.mjs keygen  --key <private.pem> --pub <public.pem>
//   node tools/release.mjs next-seq --out <releases dir> --plugin-id <id>
//   node tools/release.mjs publish --dist <dir> --out <releases dir> --key <private.pem> --pub <public.pem>
//                                  --plugin-id <id> --version <x.y.z> --seq <n> --commit <sha> --min-app <x.y.z>
//   node tools/release.mjs yank    --out <releases dir> --plugin-id <id> --release-id <id> --reason <text>
//
// Signature: ECDSA P-256 / SHA-256 in IEEE P1363 (r||s) form over the exact bytes of
// release.json, which lists the SHA-256 of every file. That is the form WebCrypto's
// subtle.verify expects on desktop and mobile. The private key never enters the API container.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILES = ['manifest.json', 'main.js', 'styles.css'];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RELEASE_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}-b\d{1,9}$/;

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) throw new Error(`unexpected argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}
const need = (a, ...keys) => {
  for (const k of keys) if (a[k] === undefined) throw new Error(`missing --${k}`);
};
const die = (msg) => {
  console.error(`release: ${msg}`);
  process.exit(1);
};

function keygen(a) {
  need(a, 'key', 'pub');
  if (existsSync(a.key)) die(`refusing to overwrite existing key ${a.key}`);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  writeFileSync(a.key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  writeFileSync(a.pub, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 });
  console.log(`generated ECDSA P-256 release key; public key -> ${a.pub}`);
}

function releaseSeqs(out, pluginId) {
  const dir = join(out, pluginId);
  if (!existsSync(dir)) return [];
  const seqs = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name, 'release.json');
    if (!RELEASE_RE.test(name) || !existsSync(file)) continue;
    try {
      const seq = JSON.parse(readFileSync(file, 'utf8')).seq;
      if (Number.isInteger(seq)) seqs.push(seq);
    } catch {
      // ignore unreadable entries; they are never served either
    }
  }
  return seqs;
}

function nextSeq(a) {
  need(a, 'out', 'plugin-id');
  // Yanked releases count too: a sequence number is never reused.
  console.log(Math.max(0, ...releaseSeqs(a.out, a['plugin-id'])) + 1);
}

function publish(a) {
  need(a, 'dist', 'out', 'key', 'pub', 'plugin-id', 'version', 'seq', 'commit', 'min-app');
  const pluginId = a['plugin-id'];
  const seq = Number(a.seq);
  const releaseId = `${a.version}-b${seq}`;
  if (!ID_RE.test(pluginId) || !Number.isInteger(seq) || seq < 1 || !RELEASE_RE.test(releaseId)) die('invalid plugin id, version or seq');
  if (!/^[0-9a-f]{40}(-dirty)?$/.test(a.commit)) die('commit must be a 40-hex sha (optionally -dirty)');
  if (releaseSeqs(a.out, pluginId).some((s) => s >= seq)) die(`seq ${seq} is not newer than every published release`);

  const manifest = JSON.parse(readFileSync(join(a.dist, 'manifest.json'), 'utf8'));
  if (manifest.id !== pluginId || manifest.version !== a.version || manifest.minAppVersion !== a['min-app']) {
    die('dist manifest.json does not match --plugin-id/--version/--min-app');
  }
  const privateKey = createPrivateKey(readFileSync(a.key));
  const publicPem = readFileSync(a.pub, 'utf8');
  const derived = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
  if (derived.trim() !== publicPem.trim()) die('the signing key does not match the public key compiled into the plugin');

  const files = FILES.filter((f) => existsSync(join(a.dist, f))).map((name) => {
    const data = readFileSync(join(a.dist, name));
    return { name, sha256: createHash('sha256').update(data).digest('hex'), size: data.length };
  });
  if (!files.some((f) => f.name === 'main.js')) die('dist has no main.js');
  const doc = {
    format: 1,
    plugin_id: pluginId,
    release_id: releaseId,
    version: a.version,
    seq,
    commit: a.commit,
    min_app_version: a['min-app'],
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    files,
  };
  const releaseJson = Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8');
  const signature = sign('sha256', releaseJson, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  if (!verify('sha256', releaseJson, { key: createPublicKey(publicPem), dsaEncoding: 'ieee-p1363' }, signature)) {
    die('self-check: signature does not verify');
  }

  const pluginDir = join(a.out, pluginId);
  const final = join(pluginDir, releaseId);
  if (existsSync(final)) die(`${final} already exists`);
  mkdirSync(pluginDir, { recursive: true, mode: 0o755 });
  const staging = join(pluginDir, `.staging-${releaseId}-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { mode: 0o755 });
  try {
    for (const f of files) writeFileSync(join(staging, f.name), readFileSync(join(a.dist, f.name)), { mode: 0o644 });
    writeFileSync(join(staging, 'release.json'), releaseJson, { mode: 0o644 });
    writeFileSync(join(staging, 'release.json.sig'), signature.toString('base64') + '\n', { mode: 0o644 });
    renameSync(staging, final); // atomic: the server sees no release or a complete one
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  console.log(JSON.stringify({ published: releaseId, plugin_id: pluginId, seq, dir: final, files: files.map((f) => f.name) }));
}

function yank(a) {
  need(a, 'out', 'plugin-id', 'release-id', 'reason');
  if (!ID_RE.test(a['plugin-id']) || !RELEASE_RE.test(a['release-id'])) die('invalid plugin or release id');
  const dir = join(a.out, a['plugin-id'], a['release-id']);
  if (!existsSync(join(dir, 'release.json'))) die(`no such release ${dir}`);
  writeFileSync(join(dir, 'YANKED'), `${new Date().toISOString()} ${a.reason}\n`, { mode: 0o644 });
  console.log(`yanked ${a['plugin-id']} ${a['release-id']}`);
}

const [command, ...rest] = process.argv.slice(2);
const commands = { keygen, 'next-seq': nextSeq, publish, yank };
if (!commands[command]) die(`unknown command ${command ?? ''}; expected ${Object.keys(commands).join(', ')}`);
try {
  commands[command](args(rest));
} catch (err) {
  die(err instanceof Error ? err.message : String(err));
}
