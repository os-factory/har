// Sample app for the nuclei plugin samples, started by `har env launch` (npm run dev).
// Each request reads .sample-mode in the work dir: clean (default) | env | git | powered | down.
const fs = require('fs');
const http = require('http');
const mode = () => { try { return fs.readFileSync('.sample-mode', 'utf8').trim(); } catch { return 'clean'; } };
http.createServer((req, res) => {
  const m = mode();
  if (m === 'down') return req.socket.destroy();
  const headers = { 'Content-Type': 'text/plain; charset=utf-8' };
  if (m === 'powered') headers['X-Powered-By'] = 'sample-framework/1.0';
  if (m === 'env' && req.url === '/.env') {
    res.writeHead(200, headers);
    return res.end('SECRET_KEY=fake-sample-value-not-a-secret\n');
  }
  if (m === 'git' && req.url === '/.git/config') {
    res.writeHead(200, headers);
    return res.end('[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/sample.git\n');
  }
  if (req.url === '/') {
    res.writeHead(200, headers);
    return res.end('Sample\n');
  }
  res.writeHead(404, headers);
  res.end('Not found\n');
}).listen(Number(process.env.PORT), () => console.log('listening ' + process.env.PORT));
