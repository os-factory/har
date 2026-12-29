import { isPortalApiKey, knownKernoApiUrl, loginIngestBaseUrl } from '../src/core/portal-hosts';

describe('knownKernoApiUrl', () => {
  it("maps Kerno's har portals, old and new, to their portal-api", () => {
    expect(knownKernoApiUrl('https://portal.kerno.io')).toBe('https://api.kerno.io');
    expect(knownKernoApiUrl('https://portal.kerno.io/har')).toBe('https://api.kerno.io');
    expect(knownKernoApiUrl('https://app.harhq.com')).toBe('https://api.kerno.io');
    expect(knownKernoApiUrl('https://portal.dev.kerno.io')).toBe('https://api.dev.kerno.io');
    expect(knownKernoApiUrl('https://portal.dev.kerno.io/har/')).toBe('https://api.dev.kerno.io');
    expect(knownKernoApiUrl('https://app.dev.harhq.com')).toBe('https://api.dev.kerno.io');
  });

  it('maps a portal-api address to itself, so HAR_PORTAL_URL may be the API', () => {
    expect(knownKernoApiUrl('https://api.kerno.io')).toBe('https://api.kerno.io');
    expect(knownKernoApiUrl('https://api.dev.kerno.io/')).toBe('https://api.dev.kerno.io');
  });

  it('has no portal-api for other portals', () => {
    expect(knownKernoApiUrl('https://har.example.com')).toBeUndefined();
    expect(knownKernoApiUrl('http://localhost:3020/har')).toBeUndefined();
  });
});

describe('loginIngestBaseUrl', () => {
  it('uses only what is saved on the login, never HAR_API_URL', () => {
    process.env.HAR_API_URL = 'http://localhost:4020';
    try {
      const portalUrl = 'https://har.example.com';
      expect(loginIngestBaseUrl({ portalUrl })).toBe('https://har.example.com/ingest');
      expect(loginIngestBaseUrl({ portalUrl, apiBaseUrl: 'https://api.example.com' })).toBe('https://api.example.com/api/har/ingest');
      expect(loginIngestBaseUrl({ portalUrl, apiBaseUrl: 'https://api.example.com', ingestBaseUrl: 'https://in.example.com' })).toBe(
        'https://in.example.com',
      );
    } finally {
      delete process.env.HAR_API_URL;
    }
  });
});

describe('isPortalApiKey', () => {
  it('tells a portal API key from an ingest token', () => {
    expect(isPortalApiKey('sk-bf-abc')).toBe(true);
    expect(isPortalApiKey('har_ingest_abc')).toBe(false);
  });
});
