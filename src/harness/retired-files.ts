import { LEGACY_MACHINERY_FILES, RETIRED_DOC_FILES } from './migrations';
import { MANAGED_SHIM_FILES } from './template-tokens';

/**
 * Files HAR used to write into `.har/` and no longer does (#564, #591).
 * Only these may be labeled stale. Project-owned helpers — stages, hooks,
 * `.har/stages/lib/`, readiness scripts — are never stale.
 */
const RETIRED_SCAFFOLD_FILES = new Set<string>([
  ...MANAGED_SHIM_FILES,
  ...LEGACY_MACHINERY_FILES,
  ...RETIRED_DOC_FILES,
]);

export function isRetiredScaffoldFile(file: string): boolean {
  return RETIRED_SCAFFOLD_FILES.has(file);
}

export function partitionHarnessExtras(extra: readonly string[]): {
  stale: string[];
  projectOwned: string[];
} {
  const stale: string[] = [];
  const projectOwned: string[] = [];
  for (const file of extra) {
    if (isRetiredScaffoldFile(file)) stale.push(file);
    else projectOwned.push(file);
  }
  return { stale, projectOwned };
}
