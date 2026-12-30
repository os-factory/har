import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { orgChoiceLabel, resolveHqOrg } from '../src/core/hq-repositories';
import {
  connectPortal,
  findPortalConnection,
  listPortalConnections,
  orgRefOf,
  portalConnectionKey,
} from '../src/core/portal-targets';

/** #863: --org names one login, also when two portals have an org with the same name. */

const A = 'https://portal-a.example.com';
const B = 'https://portal-b.example.com:8443';
const KEYS = ['HAR_PORTAL_TARGETS_PATH', 'HAR_CREDENTIALS_PATH', 'HAR_CONTROL_REGISTRY_PATH', 'HAR_DESTINATIONS_DIR'] as const;
const saved: Record<string, string | undefined> = {};
let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'har-org-ref-'));
  for (const key of KEYS) {
    saved[key] = process.env[key];
    process.env[key] = path.join(tmp, key);
  }
});
afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const login = (portalUrl: string, workspaceId: string, workspaceSlug?: string, workspaceName?: string) =>
  portalConnectionKey(connectPortal({ portalUrl, workspaceId, workspaceSlug, workspaceName, token: `${portalUrl}${workspaceId}` }).record);
const find = (ref: string) => {
  const record = resolveHqOrg(ref)!;
  expect(findPortalConnection(ref)).toEqual(record);
  return portalConnectionKey(record);
};

it('every alias names exactly its login, with the same slug and name on two portals', () => {
  const a = login(A, 'org-a', 'acme', 'Acme Inc');
  const b = login(B, 'org-b', 'acme', 'Acme Inc');
  expect(listPortalConnections().map((record) => record.alias)).toEqual(['acme', 'acme-2']);
  expect(find('acme')).toBe(a);
  expect(find('acme-2')).toBe(b);
  for (const record of listPortalConnections()) expect(find(orgRefOf(record))).toBe(portalConnectionKey(record));
});

it('<org>@<portal host> names the org on that portal, by slug, name, alias or id', () => {
  const a = login(A, 'org-a', 'acme', 'Acme Inc');
  const b = login(B, 'org-b', 'acme', 'Acme Inc');
  for (const ref of ['acme', 'Acme Inc', 'acme-2', 'ORG-B']) expect(find(`${ref}@portal-b.example.com:8443`)).toBe(b);
  expect(find('acme@portal-a.example.com')).toBe(a);
  expect(() => resolveHqOrg('acme@portal-c.example.com')).toThrow(/Not logged in to Kerno org/);
  expect(() => resolveHqOrg('acme-2@portal-a.example.com')).toThrow(/Not logged in/);
});

it('one name on two portals lists the --org value of each', () => {
  login(A, 'org-a', 'acme', 'Acme Inc');
  login(B, 'org-b', 'acme', 'Acme Inc');
  expect(() => resolveHqOrg('Acme Inc')).toThrow(
    '"Acme Inc" names 2 Kerno orgs. Use one of: --org acme (Acme Inc @ portal-a.example.com), --org acme-2 (Acme Inc @ portal-b.example.com:8443)',
  );
});

it('one org id on two portals is an error that lists both, not the first match', () => {
  const a = login(A, 'org-1', 'one');
  const b = login(B, 'org-1', 'two');
  expect(() => resolveHqOrg('org-1')).toThrow(/--org one .*--org two /);
  expect(find(a)).toBe(a);
  expect(find('org-1@portal-b.example.com:8443')).toBe(b);
});

it('gives the key of a login whose alias is the org id of another', () => {
  login(A, 'acme', 'first');
  const b = login(B, 'org-b', 'acme');
  const record = listPortalConnections()[1];
  expect(record.alias).toBe('acme');
  expect(orgChoiceLabel(record)).toContain(`${b} (`);
  expect(find(orgRefOf(record))).toBe(b);
});

it('takes a name that holds an @', () => {
  const a = login(A, 'org-a', undefined, 'me@work');
  expect(find('me@work')).toBe(a);
});
