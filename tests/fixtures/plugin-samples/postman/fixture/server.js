// Sample API for the postman plugin samples, started by `har env launch` (npm run dev).
// .sample-mode in the work dir changes it: "down" closes every connection, as an API
// that is not running would, and "bug" makes POST /items answer 200 instead of 201.
const fs = require('fs');
const http = require('http');
const mode = () => { try { return fs.readFileSync('.sample-mode', 'utf8').trim(); } catch { return ''; } };
const items = [{ id: 1, name: 'pen', price: 2 }, { id: 2, name: 'notebook', price: 5 }];
const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
http.createServer((req, res) => {
  if (mode() === 'down') return req.socket.destroy();
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
  if (req.method === 'GET' && url.pathname === '/items') return send(res, 200, items);
  const one = /^\/items\/(\d+)$/.exec(url.pathname);
  if (req.method === 'GET' && one) {
    const item = items.find((i) => i.id === Number(one[1]));
    return item ? send(res, 200, item) : send(res, 404, { error: 'not found' });
  }
  if (req.method === 'POST' && url.pathname === '/items') {
    let body = '';
    req.on('data', (c) => { body += c; });
    return req.on('end', () => {
      const item = { id: items.length + 1, ...JSON.parse(body || '{}') };
      send(res, mode() === 'bug' ? 200 : 201, item);
    });
  }
  send(res, 404, { error: 'not found' });
}).listen(Number(process.env.PORT), () => console.log('listening ' + process.env.PORT));
