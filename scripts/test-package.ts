import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const binary = (pkg: string, name: string) => {
  const manifestPath = require.resolve(`${pkg}/package.json`);
  const manifest = require(manifestPath) as { bin: Record<string, string> };
  return join(dirname(manifestPath), manifest.bin[name]);
};
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Use npm run test:package');
const temp = mkdtempSync(join(tmpdir(), 'aplayer-install-'));
const out = process.argv[2] ? resolve(process.argv[2]) : temp;
mkdirSync(out, { recursive: true });
try {
  const result = execFileSync(
    process.execPath,
    [npm, 'pack', '--json', '--pack-destination', out],
    { encoding: 'utf8' },
  );
  const [{ filename }] = JSON.parse(result);
  writeFileSync(join(temp, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync(
    process.execPath,
    [
      npm,
      'install',
      '--offline',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      join(out, filename),
    ],
    { cwd: temp, stdio: 'inherit' },
  );
  const usage = `
    const typedOptions: Player.Options = { audio: [] };
    const player = new Player({ ...typedOptions, gapless: { sampleRate: 44100 }, audio: { url: '/album.wav' } });
    const unsubscribe: () => void = player.on('listswitch', ({ index }) => player.list.switch(index));
    const current: Player.Track | null = player.currentTrack;
    // @ts-expect-error An empty playlist has no current track.
    player.currentTrack.url;
    // @ts-expect-error Unknown event names are rejected.
    player.on('trackChanged', () => {});
    player.seek(player.audio.currentTime);
    unsubscribe();
  `;
  writeFileSync(
    join(temp, 'use.mts'),
    `import Player, { type Options, type Track } from '@nova1751/aplayer'; import '@nova1751/aplayer/style.css'; const options: Options = {}; const tracks: Track[] = [];${usage}`,
  );
  writeFileSync(join(temp, 'use.cts'), `import Player = require('@nova1751/aplayer');${usage}`);
  execFileSync(
    process.execPath,
    [
      binary('typescript', 'tsc'),
      '--noEmit',
      '--strict',
      '--target',
      'es2022',
      '--module',
      'nodenext',
      'use.mts',
      'use.cts',
    ],
    { cwd: temp, stdio: 'inherit' },
  );
  const smoke = `import Player from '@nova1751/aplayer';
    import {createRequire} from 'node:module';
    import assert from 'node:assert/strict';
    const require=createRequire(import.meta.url);
    const {version}=require('@nova1751/aplayer/package.json');
    assert.equal(Player.version, version);
    assert.equal(require('@nova1751/aplayer').version, version);
    require.resolve('@nova1751/aplayer/style.css');`;
  execFileSync(process.execPath, ['--input-type=module', '-e', smoke], {
    cwd: temp,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, [binary('@playwright/test', 'playwright'), 'test'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      APLAYER_TEST_DIST: pathToFileURL(`${join(temp, 'node_modules/@nova1751/aplayer/dist')}/`)
        .href,
    },
  });
  console.log('Verified package:', filename);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
