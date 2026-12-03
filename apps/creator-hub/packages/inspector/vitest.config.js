import { resolve } from 'path';
import { searchForWorkspaceRoot } from 'vite';
import { defineConfig } from 'vitest/config';

const UI_SRC = resolve(__dirname, '../../../../library/ui');

export default defineConfig({
  assetsInclude: ['**/*.glb', '**/*.gltf'],
  // Specs parse with oxc directly, never through the browser wasm fallback.
  define: { INSPECTOR_DEV_PARSER: 'false' },
  test: {
    globals: true,
    environment: 'happy-dom',
    // happy-dom 21 gives an iframe a window only when page loading is on. Specs read `contentWindow`.
    environmentOptions: { happyDOM: { settings: { enableIframePageLoading: true } } },
    setupFiles: ['./test/setup.ts'],
    include: ['src/**/*.spec.ts', 'src/**/*.spec.tsx'],
    exclude: ['e2e/**/*.spec.ts'],
    testTimeout: 10000,
  },
  resolve: {
    alias: [
      { find: '@', replacement: resolve(__dirname, './src') },
      { find: '@atoms', replacement: resolve(__dirname, '../creator-hub/renderer/src/atoms') },
      {
        find: '@dcl/one-ui/text-styles.module.css',
        replacement: resolve(
          __dirname,
          '../../../../library/ui/foundations/typography/text-styles.module.css',
        ),
      },
      {
        find: '@dcl/one-ui/foundations.css',
        replacement: resolve(UI_SRC, 'foundations/foundations.css'),
      },
      {
        find: /^@dcl\/one-ui$/,
        replacement: resolve(UI_SRC, 'index.ts'),
      },
    ],
    // The atom and library sources sit outside this package and must use the React installed here.
    dedupe: ['react', 'react-dom'],
  },
  server: {
    fs: {
      allow: [
        searchForWorkspaceRoot(__dirname),
        UI_SRC,
        resolve(UI_SRC, '../shop'),
        resolve(UI_SRC, '../web-core'),
      ],
    },
  },
  optimizeDeps: {
    exclude: [
      '@babylonjs/core',
      '@babylonjs/gui',
      '@babylonjs/inspector',
      '@babylonjs/loaders',
      '@babylonjs/materials',
    ],
  },
  ssr: {
    noExternal: ['@dcl/gltf-validator-ts'],
  },
});
