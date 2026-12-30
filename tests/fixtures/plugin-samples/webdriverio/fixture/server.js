// Sample app for the webdriverio plugin samples, started by `har env launch` (npm run dev).
// Serves public/<path>.html (public/index.html for /). .sample-mode "down" in the
// work dir closes every connection, as an app that is not running would.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const dir = path.dirname(new URL(import.meta.url).pathname);
const mode = () => { try { return fs.readFileSync('.sample-mode', 'utf8').trim(); } catch { return ''; } };
http.createServer((req, res) => {
  if (mode() === 'down') return req.socket.destroy();
  const url = new URL(req.url, 'http://localhost');
  const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1) + '.html';
  const file = path.join(dir, 'public', path.normalize(name).replace(/^(\.\.[/\\])+/, ''));
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(file));
}).listen(Number(process.env.PORT), () => console.log('listening ' + process.env.PORT));
