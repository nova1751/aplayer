// A CommonJS declaration file cannot import the package's ESM declarations under
// `module: node16`. Mirror them as .d.cts files so `require` users get a self-contained tree.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

const types = 'dist/types';
const target = join(types, 'cjs');
const relativeJs = /(['"])(\.{1,2}\/[^'"]+)\.js\1/g;

for (const entry of await readdir(types, { recursive: true, withFileTypes: true })) {
  const path = relative(types, join(entry.parentPath, entry.name));
  // The ESM and style entry points have no CommonJS counterpart in this tree.
  const skip = path.startsWith('cjs') || path === 'index.d.ts' || path === 'style.d.ts';
  if (!entry.isFile() || !entry.name.endsWith('.d.ts') || skip) continue;
  const output = join(target, path).replace(/\.d\.ts$/, '.d.cts');
  const source = await readFile(join(types, path), 'utf8');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, source.replace(relativeJs, '$1$2.cjs$1'));
}

await writeFile(
  join(types, 'index.d.cts'),
  "import APlayer from './cjs/core/player.cjs';\nexport = APlayer;\n",
);
