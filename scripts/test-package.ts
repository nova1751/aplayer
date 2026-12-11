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
const argv = process.argv.slice(2);
const dashDash = argv.indexOf('--');
const ownArgs = dashDash >= 0 ? argv.slice(0, dashDash) : argv;
const playwrightArgs = dashDash >= 0 ? argv.slice(dashDash + 1) : [];

let skipBrowser = false;
let existingTarball: string | undefined;
let packOutArg: string | undefined;

for (let i = 0; i < ownArgs.length; i++) {
  const arg = ownArgs[i];
  if (arg === '--no-browser') {
    skipBrowser = true;
  } else if (arg === '--tarball') {
    existingTarball = ownArgs[++i];
    if (!existingTarball) throw new Error('--tarball requires a path');
  } else if (!arg.startsWith('-')) {
    packOutArg = arg;
  } else {
    throw new Error(`Unknown option: ${arg}`);
  }
}

const temp = mkdtempSync(join(tmpdir(), 'aplayer-install-'));
try {
  let tarball: string;
  if (existingTarball) {
    tarball = resolve(existingTarball);
  } else {
    const out = packOutArg ? resolve(packOutArg) : temp;
    mkdirSync(out, { recursive: true });
    const result = execFileSync('pnpm', ['pack', '--json', '--pack-destination', out], {
      encoding: 'utf8',
    });
    tarball = (JSON.parse(result) as { filename: string }).filename;
  }
  writeFileSync(join(temp, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync('pnpm', ['add', '--offline', '--ignore-scripts', tarball], {
    cwd: temp,
    stdio: 'inherit',
  });
  if (!existingTarball) {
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
    // node16 cannot require ESM declarations, so it checks the CommonJS types are self-contained.
    for (const module of ['nodenext', 'node16'])
      execFileSync(
        process.execPath,
        [
          binary('typescript', 'tsc'),
          '--noEmit',
          '--strict',
          '--target',
          'es2022',
          '--module',
          module,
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
  }
  if (!skipBrowser) {
    execFileSync(
      process.execPath,
      [binary('@playwright/test', 'playwright'), 'test', ...playwrightArgs],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          APLAYER_TEST_DIST: pathToFileURL(`${join(temp, 'node_modules/@nova1751/aplayer/dist')}/`)
            .href,
        },
      },
    );
  }
  console.log('Verified package:', tarball);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
