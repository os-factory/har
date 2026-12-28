// Stand-in for Cloudsmith's npm registry and API for the cloudsmith plugin samples,
// started by `har env launch` (npm run dev) on the slot's API port. The key is sample-key.
//   event-stream@3.3.6  deny policy: the download is refused (403)
//   lodash@4.17.20      served, then quarantined by a vulnerability policy 2s after its first download
//   scan-forever@1.0.0  served, and its security scan never finishes
//   missing-pkg@9.9.9   not in the repository (404)
//   anything else       served, scanned clean 1s after its first download
// It answers the package lookups and the two listings the stage polls.
const http = require('http');
const KEY = 'sample-key';
const REPO = '/kerno/har-npm/';
const downloaded = new Map();

function record(name, version, host) {
  const at = downloaded.get(`${name}@${version}`);
  if (at === undefined) return undefined;
  const age = Date.now() - at;
  const base = { name, version, status_str: 'In Progress', security_scan_status: 'Awaiting Security Scan', is_quarantined: false, policy_violated: false };
  if (name === 'scan-forever' || age < (name === 'lodash' ? 2000 : 1000)) return base;
  if (name === 'lodash') {
    return { ...base, status_str: 'Quarantined', is_quarantined: true, policy_violated: true,
      security_scan_status: 'Scan Detected Vulnerabilities',
      status_reason: 'The package was quarantined as a result of a policy violation.',
      vulnerability_scan_results_url: `http://${host}/v1/vulnerabilities${REPO}lodash1/` };
  }
  return { ...base, status_str: 'Completed', security_scan_status: 'Scan Detected No Vulnerabilities' };
}

http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const send = (code, body, headers = {}) => {
    res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  // Downloads: /dl/upstream/<name>/<version> on the first request, /dl/npm/<name>/<version>/ once cached.
  const dl = url.pathname.match(/^\/dl\/(?:upstream|npm)\/(.+)\/([^/]+)\/[^/]+\.tgz$/);
  if (dl) {
    const [, name, version] = dl;
    if (name === 'event-stream' && version === '3.3.6') return send(403);
    if (!downloaded.has(`${name}@${version}`)) downloaded.set(`${name}@${version}`, Date.now());
    return send(206, 'x', { 'Content-Type': 'application/octet-stream' });
  }
  const tarball = url.pathname.match(/^\/npm\/kerno\/har-npm\/(.+)\/-\/(.+)\.tgz$/);
  if (tarball) {
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { detail: 'Invalid credentials' });
    const name = decodeURIComponent(tarball[1]);
    const version = tarball[2].slice(name.split('/').pop().length + 1);
    if (name === 'missing-pkg') return send(404);
    if (record(name, version, req.headers.host)?.is_quarantined) return send(403);
    const file = `${name.split('/').pop()}-${version}.tgz`;
    const where = downloaded.has(`${name}@${version}`) ? 'npm' : 'upstream';
    return send(where === 'npm' ? 307 : 302, undefined, { Location: `/dl/${where}/${name}/${version}/${file}` });
  }
  if (url.pathname.startsWith('/v1/')) {
    if (req.headers['x-api-key'] !== KEY) return send(401, { detail: 'Invalid API key' });
    if (url.pathname.startsWith('/v1/vulnerabilities/')) {
      return send(200, [{ has_vulnerabilities: true, num_vulnerabilities: 4, max_severity: 'High' }]);
    }
    if (url.pathname === `/v1/packages${REPO}`) {
      const query = url.searchParams.get('query') || '';
      const m = query.match(/name:"([^"]+)" AND version:"([^"]+)"/);
      if (m) { const rec = record(m[1], m[2], req.headers.host); return send(200, rec ? [rec] : []); }
      const all = [...downloaded.keys()].map((k) => k.split(/@(?=[^@]+$)/)).map(([n, v]) => record(n, v, req.headers.host));
      if (query === 'status:quarantined') return send(200, all.filter((r) => r.is_quarantined));
      if (query === '~status:completed AND ~status:quarantined') return send(200, all.filter((r) => !['Completed', 'Quarantined'].includes(r.status_str)));
    }
  }
  send(404, { detail: 'Not found' });
}).listen(Number(process.env.PORT), () => console.log('cloudsmith stand-in on ' + process.env.PORT));
