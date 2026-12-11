/**
 * What `har tui` may do to a slot, decided without a terminal: which slot a
 * key acts on, the exact `har env …` command it runs, and what the person must
 * confirm. The TUI runs the same commands a person would type, so every guard
 * (launch guard, completion proof, required lines) stays in the CLI.
 */
import type { DashboardProject } from '../../core/dashboard';
import type { AgentSlotStatus } from '../../harness/schema';

export const SLOT_ACTIONS = ['launch', 'verify', 'verify-full', 'complete', 'complete-verify', 'teardown', 'recover'] as const;
export type SlotAction = (typeof SLOT_ACTIONS)[number];

/** The key for each action, as the help and the detail header show it. */
export const ACTION_KEYS: Record<SlotAction, string> = {
  launch: 'n',
  verify: 'v',
  'verify-full': 'V',
  complete: 'c',
  'complete-verify': 'C',
  teardown: 'x',
  recover: 'R',
};

export const ACTION_NAMES: Record<SlotAction, string> = {
  launch: 'launch',
  verify: 'verify',
  'verify-full': 'verify --full',
  complete: 'complete',
  'complete-verify': 'complete --verify',
  teardown: 'teardown',
  recover: 'recover',
};

export interface LaunchWork {
  workId?: string;
  workTitle?: string;
}

/** Where the main checkout stands: a new slot starts from it. */
export interface CheckoutHead {
  branch?: string;
  sha?: string;
}

export interface ActionPlan {
  action: SlotAction;
  repoPath: string;
  harnessRoot: string;
  agentId: number;
  /** `project#id`, for messages and the jobs list. */
  label: string;
  /** Arguments after `har`. */
  args: string[];
  question: string;
  /** Shown under the question, in yellow. */
  warnings: string[];
  /** When set, the person types this word instead of pressing y. */
  typeToConfirm?: string;
}

export type PlanResult = ActionPlan | { error: string };

/** What a key may act on: the selected row's slot, or a project for a launch. */
export type ActionTarget =
  | { kind: 'slot'; repoPath: string; agentId: number }
  | { kind: 'project'; repoPath: string };

const shortSha = (sha?: string) => (sha ? sha.slice(0, 7) : undefined);

/** The free slot a launch on this project takes: the lowest id that is not in use. */
export function nextFreeSlot(project: DashboardProject): number | undefined {
  return project.status?.slots
    .filter((s) => !s.active && !s.running)
    .map((s) => s.agentId)
    .sort((a, b) => a - b)[0];
}

/** What is in the slot that is not on its base yet, in words, for a teardown warning. */
function unsaved(slot: AgentSlotStatus): string[] {
  const out: string[] = [];
  if (slot.dirty) out.push('Its worktree has uncommitted changes: teardown deletes them.');
  if (slot.ahead) out.push(`Its branch has ${slot.ahead} commit${slot.ahead === 1 ? '' : 's'} not on ${slot.baseBranch ?? 'its base'}: the branch is kept, push it if it is not yet.`);
  return out;
}

const resumable = (slot: AgentSlotStatus) => slot.sessionStatus === 'failed' || slot.sessionStatus === 'starting';

/** True when another job of the TUI already acts on this slot. */
export type BusyCheck = (repoPath: string, agentId: number) => boolean;

/**
 * The plan for `action` on `target`, or why it cannot run. A launch on a busy
 * slot or on a project picks the project's lowest free slot.
 */
export function planAction(
  action: SlotAction,
  target: ActionTarget,
  project: DashboardProject | undefined,
  options: { work?: LaunchWork; head?: CheckoutHead; busy?: BusyCheck } = {},
): PlanResult {
  if (!project?.status) return { error: project?.error ?? 'This project has no status yet: wait a second, or press r' };
  const status = project.status;
  const base = { repoPath: project.repoPath, harnessRoot: status.harnessRoot };
  const repoArgs = ['--repo', project.repoPath];

  if (action === 'launch') {
    const chosen = target.kind === 'slot' ? status.slots.find((s) => s.agentId === target.agentId) : undefined;
    const agentId = chosen && !chosen.active && !chosen.running ? chosen.agentId : nextFreeSlot(project);
    if (agentId === undefined) {
      return { error: `Every slot of ${project.label} is in use: complete or tear one down first (c / x)` };
    }
    if (options.busy?.(project.repoPath, agentId)) return { error: `${project.label}#${agentId} already has a job running` };
    const label = `${project.label}#${agentId}`;
    const work = options.work ?? {};
    const from = options.head?.branch
      ? `${options.head.branch}${options.head.sha ? ` @ ${shortSha(options.head.sha)}` : ''}`
      : shortSha(options.head?.sha);
    const warnings: string[] = [];
    if (status.worktreeMode && !status.worktreeMode.enabled) {
      warnings.push('Worktrees are off for this project: the slot runs in the main checkout itself.');
    } else if (options.head?.branch && !/^(main|master|develop|trunk)$/.test(options.head.branch)) {
      warnings.push(`The main checkout is on ${options.head.branch}: the new branch stacks on it.`);
    }
    return {
      ...base,
      action,
      agentId,
      label,
      args: [
        'env',
        'launch',
        String(agentId),
        ...repoArgs,
        ...(work.workId ? ['--work-id', work.workId] : []),
        ...(work.workTitle ? ['--work-title', work.workTitle] : []),
      ],
      question: `Launch slot ${label}${from ? ` from ${from}` : ''}${work.workId ? ` for ${work.workId}` : ''}?`,
      warnings,
    };
  }

  if (target.kind !== 'slot') return { error: `Select a slot to ${ACTION_NAMES[action]}` };
  const slot = status.slots.find((s) => s.agentId === target.agentId);
  const label = `${project.label}#${target.agentId}`;
  if (!slot) return { error: `${label} is not a slot of this project` };
  if (!slot.active && !slot.running) return { error: `${label} is free: launch it with n` };
  if (options.busy?.(project.repoPath, slot.agentId)) return { error: `${label} already has a job running` };
  if (slot.running && action !== 'teardown') return { error: `${label} is running ${slot.running.stageId}: wait for it to finish` };
  const plan = { ...base, action, agentId: slot.agentId, label, warnings: [] as string[] };
  const id = String(slot.agentId);

  switch (action) {
    case 'verify':
    case 'verify-full':
      return {
        ...plan,
        args: ['env', 'verify', id, ...(action === 'verify-full' ? ['--full'] : []), ...repoArgs],
        question: `Run har env verify ${id}${action === 'verify-full' ? ' --full' : ''} on ${label}?`,
      };
    case 'complete':
    case 'complete-verify': {
      const reverify = action === 'complete-verify';
      const warnings: string[] = [];
      if (slot.dirty) warnings.push('Its worktree has uncommitted changes: commit them first, or complete will not match the verified tree.');
      if (!reverify && slot.lastVerifyStatus !== 'pass') {
        warnings.push(
          `${slot.lastVerifyStatus ? 'Its last verify did not pass' : 'It has not been verified'}: complete needs a passing --full verify of this tree (C runs one first).`,
        );
      }
      return {
        ...plan,
        warnings,
        args: ['env', 'complete', id, ...(reverify ? ['--verify'] : []), ...repoArgs],
        question: `Complete ${label}${reverify ? ' after a full verify' : ''}? The work is recorded as done, the slot is freed and its branch kept.`,
      };
    }
    case 'teardown': {
      const warnings = unsaved(slot);
      if (slot.running) warnings.unshift(`It is running ${slot.running.stageId}: teardown stops it.`);
      return {
        ...plan,
        warnings,
        args: ['env', 'teardown', id, ...repoArgs],
        question: `Tear down ${label} without recording the work as done? The slot is freed and its branch kept.`,
        typeToConfirm: slot.dirty ? 'teardown' : undefined,
      };
    }
    case 'recover':
      if (!resumable(slot)) {
        return { error: `${label} is ${slot.sessionStatus ?? 'active'}: recover resumes a failed or partial launch` };
      }
      return {
        ...plan,
        args: ['env', 'recover', id, ...repoArgs],
        question: `Resume the launch of ${label} in its work dir (har env recover)?`,
      };
  }
  return { error: `Unknown action ${String(action)}` };
}

/** The keys that do something on this slot right now, for the detail header. */
export function slotActionHints(slot: AgentSlotStatus | undefined): string {
  if (!slot) return '';
  if (!slot.active && !slot.running) return '<n> launch';
  if (slot.running) return '<x> teardown  <L> jobs';
  const keys: SlotAction[] = ['verify', 'verify-full', 'complete', 'complete-verify', 'teardown'];
  if (resumable(slot)) keys.push('recover');
  return keys.map((a) => `<${ACTION_KEYS[a]}> ${ACTION_NAMES[a]}`).join('  ');
}
