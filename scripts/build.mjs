import { build } from 'esbuild';
import { compile } from 'sass';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const options = {
  entryPoints: ['src/js/player.js'],
  bundle: true,
  platform: 'browser',
  target: 'es2020',
  loader: { '.svg': 'text', '.html': 'text' },
  define: { APLAYER_VERSION: JSON.stringify(pkg.version) },
  banner: { js: '/*! @nova1751/aplayer | APlayer by DIYgod | MIT | see LICENSE */' },
};
const declarations = await readFile('src/aplayer.d.ts', 'utf8');
await mkdir('dist', { recursive: true });
await Promise.all([
  writeFile('dist/aplayer.d.mts', declarations),
  writeFile('dist/aplayer.d.cts', declarations.replace('export default APlayer;', 'export = APlayer;')),
  build({ ...options, format: 'esm', outfile: 'dist/aplayer.mjs' }),
  build({ ...options, format: 'cjs', footer: { js: 'module.exports = module.exports.default;' }, outfile: 'dist/aplayer.cjs' }),
  build({ ...options, format: 'iife', globalName: 'APlayer', footer: { js: 'APlayer = APlayer.default;' }, minify: true, outfile: 'dist/APlayer.min.js' }),
  writeFile('dist/APlayer.min.css', compile('src/css/index.scss', { style: 'compressed' }).css),
]);
