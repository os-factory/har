import { HarUsageError } from '../src/core/expected-errors';
import { describeKernoOrgTarget, kernoConnectionMatches, parseKernoOrgUrl } from '../src/core/kerno-org-url';

describe('parseKernoOrgUrl (har onboard --kerno)', () => {
  it('takes the origin as the portal and the first path segment as the org', () => {
    expect(parseKernoOrgUrl('https://portal.kerno.io/org_123')).toEqual({
      portalUrl: 'https://portal.kerno.io',
      orgId: 'org_123',
    });
    // A deeper portal page, a trailing slash, a query or a fragment: the same org.
    expect(parseKernoOrgUrl(' https://portal.kerno.io/org_123/settings/?tab=1#x ')).toEqual({
      portalUrl: 'https://portal.kerno.io',
      orgId: 'org_123',
    });
    expect(parseKernoOrgUrl('https://portal.kerno.io/a%20b')).toEqual({ portalUrl: 'https://portal.kerno.io', orgId: 'a b' });
  });

  it('a bare origin is the portal, any org', () => {
    expect(parseKernoOrgUrl('https://portal.dev.kerno.io')).toEqual({ portalUrl: 'https://portal.dev.kerno.io' });
    expect(parseKernoOrgUrl('https://portal.dev.kerno.io/')).toEqual({ portalUrl: 'https://portal.dev.kerno.io' });
  });

  it('allows http only for a local portal', () => {
    expect(parseKernoOrgUrl('http://localhost:3010/org-1')).toEqual({ portalUrl: 'http://localhost:3010', orgId: 'org-1' });
    expect(parseKernoOrgUrl('http://127.0.0.1:3010')).toEqual({ portalUrl: 'http://127.0.0.1:3010' });
    expect(() => parseKernoOrgUrl('http://portal.kerno.io/org-1')).toThrow(/uses http; only a local portal/);
  });

  it('rejects other schemes, non-URLs, credentials and an empty value with a usage error', () => {
    for (const bad of ['ftp://portal.kerno.io/org', 'javascript:alert(1)', 'portal.kerno.io/org', 'not a url', '', 'https://u:p@portal.kerno.io/o']) {
      expect(() => parseKernoOrgUrl(bad)).toThrow(HarUsageError);
    }
    expect(() => parseKernoOrgUrl('ftp://portal.kerno.io/org')).toThrow(/not an http\(s\) URL/);
    expect(() => parseKernoOrgUrl('portal.kerno.io/org')).toThrow(/is not a URL/);
  });

  it('describes the target in one line', () => {
    expect(describeKernoOrgTarget({ portalUrl: 'https://portal.kerno.io', orgId: 'o1' })).toBe('org o1 @ portal.kerno.io');
    expect(describeKernoOrgTarget({ portalUrl: 'http://localhost:3010' })).toBe('localhost:3010');
  });
});

describe('kernoConnectionMatches: reuse the connection or sign in again', () => {
  const connection = { portalUrl: 'https://portal.kerno.io/har', workspaceId: 'org-1' };

  it('reuses a connection to the same portal origin and org', () => {
    expect(kernoConnectionMatches(connection, { portalUrl: 'https://portal.kerno.io', orgId: 'org-1' })).toBe(true);
  });

  it('reuses a connection to the same portal when no org is named', () => {
    expect(kernoConnectionMatches(connection, { portalUrl: 'https://portal.kerno.io' })).toBe(true);
  });

  it('signs in again for another org, another portal, or no connection', () => {
    expect(kernoConnectionMatches(connection, { portalUrl: 'https://portal.kerno.io', orgId: 'org-2' })).toBe(false);
    expect(kernoConnectionMatches(connection, { portalUrl: 'https://portal.dev.kerno.io', orgId: 'org-1' })).toBe(false);
    expect(kernoConnectionMatches(connection, { portalUrl: 'https://portal.dev.kerno.io' })).toBe(false);
    expect(kernoConnectionMatches(null, { portalUrl: 'https://portal.kerno.io' })).toBe(false);
    expect(kernoConnectionMatches({ portalUrl: 'not a url', workspaceId: 'org-1' }, { portalUrl: 'https://portal.kerno.io' })).toBe(false);
  });
});
