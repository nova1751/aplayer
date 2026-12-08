import { build } from 'esbuild';
import { compile } from 'sass';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import precompile from 'art-template/lib/precompile.js';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const templates = {
  name: 'aplayer-templates',
  setup(builder) {
    builder.onLoad({ filter: /\.art$/ }, async ({ path }) => ({
      contents: precompile({ filename: path, source: await readFile(path, 'utf8'), minimize: false }).toString(),
      loader: 'js',
      resolveDir: dirname(path),
    }));
  },
};
const options = {
  entryPoints: ['src/js/player.js'],
  bundle: true,
  platform: 'browser',
  target: 'es2020',
  loader: { '.svg': 'text' },
  plugins: [templates],
  define: { APLAYER_VERSION: JSON.stringify(pkg.version) },
  banner: { js: '/*! @nova1751/aplayer | APlayer by DIYgod | MIT | see LICENSE and licenses/ */' },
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
