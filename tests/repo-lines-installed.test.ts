import * as fs from 'fs';
import * as path from 'path';

/**
 * This repo dogfoods its own verification pipelines (.har/lines/<id>/). `har pipeline add`
 * copies each bundle file to its `dest`, and the gate runs those installed
 * copies, not the bundle. An edit to only one side makes the gate run stale
 * code, or makes CI (which watches paths) skip a change that matters.
 *
 * Covers every line in .har/lines.json, so a new line is checked without
 * editing this file. Fix a failure by copying the edited side over the other.
 */

const ROOT = path.join(__dirname, '..');
const ledger = JSON.parse(fs.readFileSync(path.join(ROOT, '.har/lines.json'), 'utf8')) as {
  lines: { id: string; programPath: string }[];
};

type ManifestFile = { src: string; dest: string };

const cases = ledger.lines.flatMap((line) => {
  const bundle = path.dirname(line.programPath);
  const manifestPath = path.join(ROOT, bundle, 'line.manifest.json');
  if (!fs.existsSync(manifestPath)) return [];
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { files?: ManifestFile[] };
  return (manifest.files ?? []).map((f) => ({
    line: line.id,
    src: path.join(bundle, f.src),
    dest: f.dest,
  }));
});

describe('in-repo verification pipelines: installed copies match their bundle', () => {
  it('finds line files to check', () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  it.each(cases)('$line: $dest matches $src', ({ src, dest }) => {
    const installed = path.join(ROOT, dest);
    expect(fs.existsSync(installed)).toBe(true);
    expect(fs.readFileSync(installed).equals(fs.readFileSync(path.join(ROOT, src)))).toBe(true);
  });
});
