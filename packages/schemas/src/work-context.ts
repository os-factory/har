import { z } from 'zod';
import { SessionContextAttributesSchema } from './session-context';

/**
 * Work context file (ADR 0004 section 2a), version 1.
 *
 * A harness declares the work happening in a checkout where that work happens:
 * a small JSON file inside the git directory, so it is never committed, is not
 * touched by an agent's file tools in normal use, survives branch renames and
 * disappears with the worktree.
 *
 * - `scope: "worktree"`: `<git dir>/work-context.json` of a linked worktree
 *   (`<common>/worktrees/<name>/`). Declares the work unit, attempt and slot of
 *   the work in that worktree.
 * - `scope: "repository"`: `<common git dir>/work-context.json`. Carries only
 *   the repository URL, as fill-in for any checkout of that repository.
 *
 * A reader looks up the worktree's own git dir first, then the common git dir,
 * and treats a missing, unreadable, oversized, invalid or unknown-version file
 * as absent. Only a file holding `factory.attempt.id` declares work; any other
 * file only fills in attributes. Unknown top-level keys are ignored and
 * attribute keys outside the allow-list are dropped ({@link parseWorkContext}).
 *
 * This is a format other tools read: add fields only in a new `version`.
 */

export const WORK_CONTEXT_VERSION = 1 as const;

/** File name, inside a git dir. */
export const WORK_CONTEXT_FILE_NAME = 'work-context.json';

/** A larger file is not a work context: readers treat it as absent. */
export const WORK_CONTEXT_MAX_BYTES = 16 * 1024;

export const WORK_CONTEXT_SCOPES = ['worktree', 'repository'] as const;
export type WorkContextScope = (typeof WORK_CONTEXT_SCOPES)[number];

/**
 * The attributes a work context may hold: the session-context segment
 * attributes, minus `vcs.ref.head.name` (a branch is not an identity, and is
 * renamed under a running worktree). Never paths, never `factory.local.*`.
 */
export const WORK_CONTEXT_ATTRIBUTE_KEYS = [
  'factory.work_unit.id',
  'factory.work_unit.source',
  'factory.attempt.id',
  'factory.slot.id',
  'vcs.repository.url.full',
] as const;

/** A repository context carries the repository URL only. */
export const WORK_CONTEXT_REPOSITORY_ATTRIBUTE_KEYS = ['vcs.repository.url.full'] as const;

/** The attribute that makes a worktree context declare work. */
export const WORK_CONTEXT_DECLARING_ATTR = 'factory.attempt.id';

export function workContextAttributeKeys(scope: WorkContextScope): readonly string[] {
  return scope === 'repository' ? WORK_CONTEXT_REPOSITORY_ATTRIBUTE_KEYS : WORK_CONTEXT_ATTRIBUTE_KEYS;
}

export const WorkContextSchema = z
  .object({
    version: z.literal(WORK_CONTEXT_VERSION),
    scope: z.enum(WORK_CONTEXT_SCOPES),
    writtenAt: z.iso.datetime({ offset: true }),
    attributes: SessionContextAttributesSchema,
  })
  .superRefine((context, ctx) => {
    const allowed = workContextAttributeKeys(context.scope);
    for (const key of Object.keys(context.attributes)) {
      if (!allowed.includes(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `${key} is not allowed in a ${context.scope} work context`,
          path: ['attributes', key],
        });
      }
    }
  });
export type WorkContext = z.infer<typeof WorkContextSchema>;

/** Keep only the attribute keys allowed for `scope`, dropping empty values. */
export function pickWorkContextAttributes(
  scope: WorkContextScope,
  attributes: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of workContextAttributeKeys(scope)) {
    const value = attributes[key];
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return out;
}

/** True when a worktree context declares work (holds an attempt id). */
export function workContextDeclaresWork(context: Pick<WorkContext, 'scope' | 'attributes'>): boolean {
  return context.scope === 'worktree' && Boolean(context.attributes[WORK_CONTEXT_DECLARING_ATTR]);
}

/**
 * Reader-side parse: undefined for anything that is not a version-1 work
 * context within {@link WORK_CONTEXT_MAX_BYTES}. Unknown top-level keys are
 * ignored and attribute keys outside the scope's allow-list dropped before
 * validation.
 */
export function parseWorkContext(text: string): WorkContext | undefined {
  if (new TextEncoder().encode(text).length > WORK_CONTEXT_MAX_BYTES) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const scope = record.scope;
  if (scope !== 'worktree' && scope !== 'repository') return undefined;
  const attributes = record.attributes;
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return undefined;
  const parsed = WorkContextSchema.safeParse({
    version: record.version,
    scope,
    writtenAt: record.writtenAt,
    attributes: pickWorkContextAttributes(scope, attributes as Record<string, unknown>),
  });
  return parsed.success ? parsed.data : undefined;
}
