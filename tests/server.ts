import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { rate, wav } from './wav.ts';

const nativeFixture = wav(0, rate * 2);
const root = new URL(process.env.APLAYER_TEST_DIST || '../dist/', import.meta.url);
const files = new Map([
  ['/aplayer.mjs', 'text/javascript'],
  ['/APlayer.min.js', 'text/javascript'],
  ['/APlayer.min.css', 'text/css'],
]);
createServer(async (req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(
      '<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/APlayer.min.css"><div id="player"></div>',
    );
  }
  if (req.url === '/native-fallback.wav') {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = range ? Number(range[1]) : 0;
    const end = Math.min(Number(range?.[2] || nativeFixture.length - 1), nativeFixture.length - 1);
    if (start > end) {
      res.writeHead(416);
      return res.end();
    }
    const headers: Record<string, string | number> = {
      'Content-Type': 'audio/wav',
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${nativeFixture.length}`;
    res.writeHead(range ? 206 : 200, headers);
    return res.end(nativeFixture.subarray(start, end + 1));
  }
  if (!req.url || !files.has(req.url)) {
    res.writeHead(404);
    return res.end();
  }
  try {
    const content = await readFile(new URL(req.url.slice(1), root));
    res.writeHead(200, { 'Content-Type': files.get(req.url) });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end();
  }
}).listen(4371, '127.0.0.1');
