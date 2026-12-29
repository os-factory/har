// Sample app for the bombadil plugin samples, started by `har env launch` (npm run dev).
// Serves public/<path>.html (public/index.html for /). .sample-mode "down" in the
// work dir closes every connection, as an app that is not running would.
const fs = require('fs');
const http = require('http');
const path = require('path');
const mode = () => { try { return fs.readFileSync('.sample-mode', 'utf8').trim(); } catch { return ''; } };
http.createServer((req, res) => {
  if (mode() === 'down') return req.socket.destroy();
  const url = new URL(req.url, 'http://localhost');
  const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1) + '.html';
  const file = path.join(__dirname, 'public', path.normalize(name).replace(/^(\.\.[/\\])+/, ''));
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(file));
}).listen(Number(process.env.PORT), () => console.log('listening ' + process.env.PORT));
