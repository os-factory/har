#!/usr/bin/env node
// Serves a built site folder on $PORT the way lhci's own server does for
// collect.staticDistDir (express.static with gzip compression), so the slot's app
// matches what Lighthouse CI audits in CI.
//
// Usage (the app process `har env launch` starts, in .har/ecosystem.agent.template.cjs):
//   PORT=<port> node .har/stages/web-audit-serve.cjs <folder> [--spa]
// --spa answers unknown paths with index.html (collect.isSinglePageApplication).
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');

const root = path.resolve(process.argv[2] || '.');
const spa = process.argv.includes('--spa');
const port = Number(process.env.PORT);
if (!fs.existsSync(root) || !port) {
  console.error('Usage: PORT=<port> node web-audit-serve.cjs <folder> [--spa] (folder ' + root + (fs.existsSync(root) ? '' : ' does not exist') + ')');
  process.exit(1);
}
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};
// compression() gzips text types from 1 kB up.
const compressible = (type) => /^(text\/|application\/(json|javascript|xml|manifest\+json|wasm)|image\/svg)/.test(type);

http.createServer((req, res) => {
  let rel;
  try { rel = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { res.writeHead(400); return res.end(); }
  let file = path.join(root, rel);
  if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
    if (!rel.endsWith('/')) { res.writeHead(301, { Location: rel + '/' }); return res.end(); }
    file = path.join(file, 'index.html');
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    if (!spa) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('Cannot GET ' + rel); }
    file = path.join(root, 'index.html');
  }
  const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  let body = fs.readFileSync(file);
  const headers = { 'Content-Type': type, 'Cache-Control': 'public, max-age=0', Vary: 'Accept-Encoding' };
  if (compressible(type) && body.length >= 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    body = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}).listen(port, () => console.log('web-audit-serve: ' + root + ' listening on ' + port));
