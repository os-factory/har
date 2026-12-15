// Sample app for the zap plugin samples, started by `har env launch` (npm run dev).
// Each request reads .sample-mode in the work dir: clean (default) | cookie | leak | spa | email | down.
// spa: the page has no links; /app.js adds a link to /oops, which leaks a stack trace.
const fs = require('fs');
const http = require('http');
const mode = () => { try { return fs.readFileSync('.sample-mode', 'utf8').trim(); } catch { return 'clean'; } };
http.createServer((req, res) => {
  const m = mode();
  if (m === 'down') return req.socket.destroy();
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; form-action 'self'",
    'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'no-store' };
  if (m === 'cookie' || m === 'leak') headers['Set-Cookie'] = 'session=abc123; Path=/';
  if (m === 'spa' && req.url === '/app.js') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' });
    return res.end(`document.getElementById('app').innerHTML = '<a href="/oops">Oops</a>';`);
  }
  if (m === 'spa' && req.url === '/') {
    res.writeHead(200, headers);
    return res.end('<!doctype html><html lang="en"><head><title>Sample</title></head><body><div id="app"></div><script src="/app.js"></script></body></html>');
  }
  if ((m === 'leak' || m === 'spa') && req.url === '/oops') {
    res.writeHead(500, headers);
    return res.end('<pre>Error: boom\n    at Object.<anonymous> (/app/server.js:12:9)\n    at Module._compile (node:internal/modules/cjs/loader:1256:14)</pre>');
  }
  res.writeHead(200, headers);
  res.end('<!doctype html><html lang="en"><head><title>Sample</title></head><body><h1>Sample</h1><a href="/about">About</a>'
    + (m === 'leak' ? ' <a href="/oops">Oops</a>' : '')
    + (m === 'email' ? ' <a href="/account?email=jane.doe@example.com">Account</a>' : '') + '</body></html>');
}).listen(Number(process.env.PORT), () => console.log('listening ' + process.env.PORT));
