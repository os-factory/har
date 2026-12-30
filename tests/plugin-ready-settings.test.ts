import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** Settings that move a file or folder HAR keeps in the developer's home. */
const redirected = (text: string, assignment: RegExp) => [...text.matchAll(assignment)].map((m) => m[1]);

describe('plugin-ready keeps the developer\'s HAR settings alone', () => {
  const script = read('.har/stages/plugin-ready.mjs');

  it('redirects every HAR path the unit tests redirect', () => {
    const wanted = redirected(read('tests/jest-setup.ts'), /^process\.env\.(HAR_[A-Z_]+_(?:PATH|DIR|HOME)) =/gm);
    const got = redirected(script, /^ {2}(HAR_[A-Z_]+): path\.join\(HAR_STATE,/gm);
    expect(wanted.length).toBeGreaterThan(5);
    expect(got).toEqual(expect.arrayContaining(wanted));
  });

  it('is the same script in the pipeline bundle', () => {
    expect(read('.har/lines/plugin-ready/stages/plugin-ready.mjs')).toBe(script);
  });
});
