import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const project = process.cwd();
const temp = mkdtempSync(join(tmpdir(), 'aplayer-install-'));
const out = process.argv[2] ? resolve(process.argv[2]) : temp;
mkdirSync(out, { recursive: true });
try {
  const result = execFileSync('npm', ['pack', '--json', '--pack-destination', out], { encoding: 'utf8' });
  const [{ filename }] = JSON.parse(result);
  writeFileSync(join(temp, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund', '--ignore-scripts', join(out, filename)], { cwd: temp, stdio: 'inherit' });
  const smoke = `import Player from '@nova1751/aplayer';
    import {createRequire} from 'node:module';
    import assert from 'node:assert/strict';
    const require=createRequire(import.meta.url);
    const {version}=require('@nova1751/aplayer/package.json');
    assert.equal(Player.version, version);
    assert.equal(require('@nova1751/aplayer').version, version);
    require.resolve('@nova1751/aplayer/style.css');`;
  execFileSync(process.execPath, ['--input-type=module', '-e', smoke], { cwd: temp, stdio: 'inherit' });
  execFileSync(process.execPath, [join(project, 'node_modules/@playwright/test/cli.js'), 'test'], {
    stdio: 'inherit',
    env: { ...process.env, APLAYER_TEST_DIST: pathToFileURL(join(temp, 'node_modules/@nova1751/aplayer/dist') + '/').href },
  });
  console.log('Verified package:', filename);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
