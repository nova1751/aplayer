import { readFile, writeFile } from 'node:fs/promises';
import { compile } from 'sass';
import { defineConfig, type UserConfig } from 'tsdown';

const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

const banner = { js: '/*! @nova1751/aplayer | APlayer by DIYgod | MIT | see LICENSE */' };
const shared: UserConfig = {
  platform: 'browser',
  target: 'es2020',
  loader: { '.svg': 'text', '.html': 'text' },
  define: { APLAYER_VERSION: JSON.stringify(pkg.version) },
  banner,
  clean: false,
  logLevel: 'warn',
};

export default defineConfig([
  {
    ...shared,
    clean: true,
    entry: { aplayer: 'src/index.ts' },
    format: 'esm',
    fixedExtension: true,
    dts: true,
    async onSuccess() {
      await Promise.all([
        writeFile(
          'dist/APlayer.min.css',
          compile('src/css/index.scss', { style: 'compressed' }).css,
        ),
        writeFile('dist/style.d.ts', 'export {};\n'),
      ]);
    },
  },
  {
    ...shared,
    platform: 'neutral',
    entry: { aplayer: 'src/core/player.ts' },
    format: 'cjs',
    fixedExtension: true,
    cjsDefault: true,
    dts: true,
  },
  {
    ...shared,
    entry: { 'APlayer.min': 'src/index.ts' },
    format: 'iife',
    globalName: 'APlayer',
    minify: true,
    dts: false,
    outputOptions: {
      entryFileNames: 'APlayer.min.js',
      exports: 'default',
    },
  },
  {
    platform: 'browser',
    target: 'es2020',
    entry: { audition: 'examples/album/audition.ts' },
    outDir: 'dist/examples',
    format: 'iife',
    dts: false,
    clean: false,
    logLevel: 'warn',
    outputOptions: {
      entryFileNames: 'audition.js',
    },
  },
]);
