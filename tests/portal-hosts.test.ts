import { dropLegacyHarPath, isPortalApiKey, kernoApiUrlFor } from '../src/core/portal-hosts';

describe('kernoApiUrlFor', () => {
  afterEach(() => {
    delete process.env.HAR_API_URL;
  });

  it("maps Kerno's har portals, old and new, to their portal-api", () => {
    expect(kernoApiUrlFor('https://portal.kerno.io')).toBe('https://api.kerno.io');
    expect(kernoApiUrlFor('https://portal.kerno.io/har')).toBe('https://api.kerno.io');
    expect(kernoApiUrlFor('https://app.harhq.com')).toBe('https://api.kerno.io');
    expect(kernoApiUrlFor('https://portal.dev.kerno.io')).toBe('https://api.dev.kerno.io');
    expect(kernoApiUrlFor('https://portal.dev.kerno.io/har/')).toBe('https://api.dev.kerno.io');
    expect(kernoApiUrlFor('https://app.dev.harhq.com')).toBe('https://api.dev.kerno.io');
  });

  it('maps a portal-api address to itself, so HAR_PORTAL_URL may be the API', () => {
    expect(kernoApiUrlFor('https://api.kerno.io')).toBe('https://api.kerno.io');
    expect(kernoApiUrlFor('https://api.dev.kerno.io/')).toBe('https://api.dev.kerno.io');
  });

  it('has no portal-api for other portals', () => {
    expect(kernoApiUrlFor('https://har.example.com')).toBeUndefined();
    expect(kernoApiUrlFor('http://localhost:3020/har')).toBeUndefined();
  });

  it('uses HAR_API_URL for any portal when it is set', () => {
    process.env.HAR_API_URL = 'http://localhost:4020/';
    expect(kernoApiUrlFor('http://localhost:3020/har')).toBe('http://localhost:4020');
  });
});

describe('dropLegacyHarPath', () => {
  it.each([
    ['https://portal.kerno.io/har', 'https://portal.kerno.io'],
    ['https://portal.kerno.io/har/', 'https://portal.kerno.io'],
    ['https://portal.dev.kerno.io/har', 'https://portal.dev.kerno.io'],
  ])('%s becomes %s', (saved, expected) => {
    expect(dropLegacyHarPath(saved)).toBe(expected);
  });

  it.each([
    'https://portal.kerno.io',
    'https://portal.kerno.io/harness',
    'https://portal.kerno.io/org-1/har',
    'https://portal.example.com/har',
    'https://portal.kerno.io.example.com/har',
    'http://localhost:3020/har',
    'not a url',
    '',
  ])('leaves %j as it is', (url) => {
    expect(dropLegacyHarPath(url)).toBe(url);
  });
});

describe('isPortalApiKey', () => {
  it('tells a portal API key from an ingest token', () => {
    expect(isPortalApiKey('sk-bf-abc')).toBe(true);
    expect(isPortalApiKey('har_ingest_abc')).toBe(false);
  });
});
