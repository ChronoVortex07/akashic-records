// Bundles src/main.ts -> main.js (CommonJS, as Obsidian loads plugins).
// platform "browser" is a structural mobile guard: a stray import of a Node builtin
// (fs, path, crypto, ...) fails the build instead of shipping a desktop-only plugin.
import esbuild from 'esbuild';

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
  // lib0 feature-detects Node before reading process.env. Obsidian's mobile
  // runtime has no Node process, so erase that branch instead of shipping a
  // guarded Node API reference in the browser bundle.
  define: { 'process.env': '{}' },
  legalComments: 'eof',
  logLevel: 'info',
  banner: { js: '/* Akashic Records. MIT License. Source: https://github.com/ChronoVortex07/akashic-records */' },
});
if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
