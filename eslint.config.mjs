// Lints the Obsidian plugin with Obsidian's official rules (the same rule set the community
// directory's automated review uses). Runs from the repository root on purpose: the recommended
// config also checks the root manifest.json, LICENSE and package.json the directory reads.
import { defineConfig, globalIgnores } from 'eslint/config';
import obsidianmd from 'eslint-plugin-obsidianmd';
import tseslint from 'typescript-eslint';

const obsidianRecommended = obsidianmd.configs.recommended.map((config) => ({
  ...config,
  // Service code is not loaded by Obsidian and must not receive Obsidian-only rules.
  ignores: [...(config.ignores ?? []), 'services/**'],
}));

export default defineConfig([
  // Only plugin source and the root release files are plugin code; everything else is
  // the backend, tooling, tests or build output.
  globalIgnores([
    'node_modules',
    '.pnpm-store',
    '.claude',
    '.superpowers',
    'backend',
    'contracts',
    'deploy',
    'docs',
    'scripts',
    'tools',
    '**/dist',
    'plugins/core/main.js',
    'plugins/core/esbuild.config.mjs',
    'plugins/core/vitest.config.ts',
    'plugins/core/scripts',
    'plugins/core/tests',
    'packages/*/tests',
    'packages/*/vitest.config.ts',
  ]),
  ...obsidianRecommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['eslint.config.mjs'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['services/sync-server/src/**/*.ts'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
]);
