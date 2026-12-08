import { join } from 'node:path';
import vendors from '../.electron-vendors.cache.json' with { type: 'json' };

const PACKAGE_ROOT = import.meta.dirname;
const PACKAGE_DIR = join(PACKAGE_ROOT, '..');

// Second main-process bundle: the optimizer worker, run on the bundled Node. The toolchain stays external: it is
// downloaded into userData (modules/optimizer/tools.ts).

/**
 * @type {import('vite').UserConfig}
 */
const config = {
  mode: process.env.MODE,
  root: PACKAGE_ROOT,
  envDir: PACKAGE_DIR,
  resolve: {
    alias: {
      '/@/': join(PACKAGE_ROOT, 'src') + '/',
      '/shared/': join(PACKAGE_ROOT, '../shared') + '/',
    },
  },
  build: {
    ssr: true,
    sourcemap: 'inline',
    target: `node${vendors.node}`,
    outDir: 'dist',
    assetsDir: '.',
    minify: process.env.MODE !== 'development',
    lib: {
      entry: 'src/optimizer-worker.ts',
      formats: ['es'],
    },
    rolldownOptions: {
      external: ['sharp', 'meshoptimizer', /^@gltf-transform\//],
      output: {
        entryFileNames: '[name].js',
        // Keep one output file. The app copies this bundle alone into the tools folder.
        codeSplitting: false,
      },
    },
    emptyOutDir: false,
    reportCompressedSize: false,
  },
};

export default config;
