// Sample app for the axe plugin samples, started by `har env launch` (npm run dev).
// Serves public/<path>.html (public/index.html for /) and public/sitemap.xml.
// .sample-mode in the work dir: down closes every connection; /broken always does.
const fs = require('fs');
const http = require('http');
const path = require('path');
const mode = () => { try { return fs.readFileSync('.sample-mode', 'utf8').trim(); } catch { return ''; } };
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (mode() === 'down' || url.pathname === '/broken') return req.socket.destroy();
  const name = url.pathname === '/' ? 'index.html' : url.pathname.endsWith('.xml') ? url.pathname.slice(1) : url.pathname.slice(1) + '.html';
  const file = path.join(__dirname, 'public', path.normalize(name).replace(/^(\.\.[/\\])+/, ''));
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html lang="en"><head><title>Not found</title></head><body><main><h1>Not found</h1></main></body></html>');
  }
  res.writeHead(200, { 'Content-Type': name.endsWith('.xml') ? 'application/xml' : 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(file));
}).listen(Number(process.env.PORT), () => console.log('listening ' + process.env.PORT));
