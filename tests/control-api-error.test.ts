import { controlApiErrorMessage } from '../src/core/control-config';

describe('controlApiErrorMessage', () => {
  it('replaces an HTML error page with a short note and a version hint on 404', () => {
    const html = `<!DOCTYPE html><html><head></head><body>${'x'.repeat(40_000)}</body></html>`;
    const message = controlApiErrorMessage(404, 'Not Found', html);
    expect(message).toBe(
      'Control API 404: Not Found (HTML page) — this Mission Control does not serve that route; the CLI and Mission Control versions may differ (har control up)',
    );
  });

  it('keeps a short JSON body as is', () => {
    expect(controlApiErrorMessage(400, 'Bad Request', '{"error":"bad slot"}')).toBe(
      'Control API 400: {"error":"bad slot"}',
    );
  });

  it('caps a long non-HTML body', () => {
    const message = controlApiErrorMessage(500, 'Internal Server Error', 'e'.repeat(1000));
    expect(message.length).toBeLessThan(330);
    expect(message.endsWith('…')).toBe(true);
  });

  it('falls back to the status text when the body is empty', () => {
    expect(controlApiErrorMessage(503, 'Service Unavailable', '')).toBe('Control API 503: Service Unavailable');
  });
});
