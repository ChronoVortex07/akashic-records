// Bundles src/main.ts -> main.js (CommonJS, as Obsidian loads plugins).
// platform "browser" is a structural mobile guard: a stray import of a Node builtin
// (fs, path, crypto, ...) fails the build instead of shipping a desktop-only plugin.
import { readFileSync } from 'node:fs';
import esbuild from 'esbuild';

// Release stamp (set by scripts/release.sh) and the release-signing public key. An unstamped
// build reports itself as a development build and is always offered the current release.
const release = process.env.LS_RELEASE ? JSON.parse(process.env.LS_RELEASE) : null;
const releasePublicKey = readFileSync(process.env.LS_RELEASE_PUB_FILE ?? 'release-signing.pub.pem', 'utf8');

const production = process.argv[2] === 'production';
const context = await esbuild.context({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2020',
  external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*'],
  outfile: 'main.js',
  sourcemap: production ? false : 'inline',
  minify: production,
  treeShaking: true,
  define: {
    __LS_RELEASE__: JSON.stringify(release),
    __LS_RELEASE_PUBKEY__: JSON.stringify(releasePublicKey),
  },
  legalComments: 'eof',
  logLevel: 'info',
  banner: { js: '/* Learning Suite Core (provisional). Bundled by esbuild; source in plugins/core/src. */' },
});
if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
