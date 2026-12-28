// Sample app for the lighthouse plugin samples, started by `har env launch` (npm run dev).
// Serves site/: / is index.html, /about is about.html. A .sample-mode file holding
// "down" drops every connection.
const fs = require('fs');
const http = require('http');
const path = require('path');
http.createServer((req, res) => {
  let mode = '';
  try { mode = fs.readFileSync('.sample-mode', 'utf8').trim(); } catch {}
  if (mode === 'down') return req.socket.destroy();
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  let file = path.join('site', path.normalize(p));
  if (!path.extname(file)) file += '.html';
  fs.readFile(file, (err, body) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': file.endsWith('.txt') ? 'text/plain' : 'text/html; charset=utf-8' });
    res.end(body);
  });
}).listen(Number(process.env.PORT), () => console.log('listening ' + process.env.PORT));
