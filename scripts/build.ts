import { build, type BuildOptions } from 'esbuild';
import { compile } from 'sass';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';

import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
await rm('dist', { recursive: true, force: true });
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const options: BuildOptions = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'browser',
  target: 'es2020',
  loader: { '.svg': 'text', '.html': 'text' },
  define: { APLAYER_VERSION: JSON.stringify(pkg.version) },
  banner: { js: '/*! @nova1751/aplayer | APlayer by DIYgod | MIT | see LICENSE */' },
};
await mkdir('dist', { recursive: true });
await Promise.all([
  build({ ...options, format: 'esm', outfile: 'dist/aplayer.mjs' }),
  build({ ...options, format: 'cjs', footer: { js: 'module.exports = module.exports.default;' }, outfile: 'dist/aplayer.cjs' }),
  build({ ...options, format: 'iife', globalName: 'APlayer', footer: { js: 'APlayer = APlayer.default;' }, minify: true, outfile: 'dist/APlayer.min.js' }),
  build({ entryPoints: ['examples/album/audition.ts'], outfile: 'dist/examples/audition.js', format: 'iife', target: 'es2020' }),
  writeFile('dist/APlayer.min.css', compile('src/css/index.scss', { style: 'compressed' }).css),
]);
