import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const root = new URL(process.env.APLAYER_TEST_DIST || '../dist/', import.meta.url);
const files = new Map([
  ['/aplayer.mjs', 'text/javascript'],
  ['/APlayer.min.js', 'text/javascript'],
  ['/APlayer.min.css', 'text/css'],
]);
createServer(async (req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/APlayer.min.css"><div id="player"></div>');
  }
  if (!files.has(req.url)) { res.writeHead(404); return res.end(); }
  try {
    const content = await readFile(new URL(req.url.slice(1), root));
    res.writeHead(200, { 'Content-Type': files.get(req.url) }); res.end(content);
  } catch { res.writeHead(404); res.end(); }
}).listen(4371, '127.0.0.1');
