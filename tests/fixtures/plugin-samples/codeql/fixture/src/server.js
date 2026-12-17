const http = require('http');

http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.end('ok\n');
}).listen(process.env.PORT || 3000);
