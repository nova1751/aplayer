import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';

const { name, version } = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url), 'utf8'),
);
const expected = `sha512-${createHash('sha512')
  .update(await readFile(process.argv[2]))
  .digest('base64')}`;
const endpoint = `https://registry.npmjs.org/${name.replace('/', '%2f')}/${version}`;
const response = await fetch(endpoint, { signal: AbortSignal.timeout(20000) });
const present = response.status !== 404;
if (present) {
  if (!response.ok) throw new Error(`Registry returned HTTP ${response.status}`);
  const metadata = await response.json();
  if (metadata.dist?.integrity !== expected)
    throw new Error(`Published bytes differ for ${name}@${version}`);
}
console.log(
  present
    ? 'Published integrity matches the verified tarball.'
    : 'Version is available for publication.',
);
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `present=${present}\n`);
