import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import { scopeForPath, type DashboardProject, type DashboardScope, type DashboardUsage } from '../../core/dashboard';
import { checkoutHead, jobOutcomeLine, readLogTail, startHarJob, worktreeDirty } from './actions';
import {
  ACTION_NAMES,
  type ActionPlan,
  type ActionTarget,
  type LaunchWork,
  planAction,
  type SlotAction,
  slotActionHints,
} from './slot-actions';
import {
  buildView,
  columnWidths,
  type Cell,
  type DashboardData,
  describeRun,
  describeSlot,
  describeWork,
  type DetailView,
  filterRows,
  fit,
  focusProject,
  formatCost,
  PROJECT_TABS,
  type PickItem,
  pickerItems,
  type RowRef,
  scopeLabel,
  TABS,
  type TabId,
  type TableView,
  type Tone,
} from './model';

export interface AppProps {
  version: string;
  initialScope: DashboardScope;
  initialTab: TabId;
  home: string;
  /** `dist/index.js`, to start `har env verify` in the background. */
  cliEntry: string;
  /** Subscribe to what the collector reads; returns an unsubscribe. */
  subscribe: (handlers: {
    repos: (repoPaths: string[]) => void;
    project: (p: DashboardProject) => void;
    discovered: (dir: string, repoPaths: string[]) => void;
  }) => () => void;
  setFocus: (repoPath: string | null) => void;
  refresh: () => void;
  /** Scan a folder for HAR projects. */
  discover: (dir: string) => void;
  /** List a project the registry does not know. */
  addProject: (repoPath: string) => void;
  loadUsage: () => Promise<DashboardUsage>;
}

const USAGE_MS = 15_000;
const TICK_MS = 250;

const color = (tone: Tone | undefined): string | undefined =>
  tone === undefined || tone === 'normal' || tone === 'dim' ? undefined : tone;

function Cells({ cells }: { cells: Cell[] }) {
  return (
    <>
      {cells.map((cell, i) => (
        <Text key={i} color={color(cell.tone)} dimColor={cell.tone === 'dim'}>
          {cell.text}
        </Text>
      ))}
    </>
  );
}

type Mode =
  | { kind: 'normal' }
  | { kind: 'filter'; text: string }
  | { kind: 'command'; text: string }
  | { kind: 'pick'; text: string; sel: number }
  | { kind: 'confirm'; plan: ActionPlan; typed: string }
  | { kind: 'prompt'; question: string; hint: string; text: string; submit: (text: string) => void }
  | { kind: 'jobs'; sel: number }
  | { kind: 'help' };

interface Flash {
  text: string;
  tone: Tone;
}

/** A `har env …` command the TUI started. */
interface Job {
  id: number;
  plan: ActionPlan;
  logPath: string;
  startedAt: number;
  endedAt?: number;
  code?: number | null;
}

const ACTION_KEY_MAP: Record<string, SlotAction> = {
  n: 'launch',
  v: 'verify',
  V: 'verify-full',
  c: 'complete',
  C: 'complete-verify',
  x: 'teardown',
  R: 'recover',
};

const JOB_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function jobMark(job: Job, tick: number): { text: string; tone: Tone } {
  if (job.endedAt === undefined) return { text: JOB_SPINNER[tick % JOB_SPINNER.length], tone: 'cyan' };
  return job.code === 0 ? { text: '✓', tone: 'green' } : { text: '✗', tone: 'red' };
}

const elapsed = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

const HELP: Array<[string, string]> = [
  ['p', 'pick what to show: all projects, one project, a folder (type a path to open any folder)'],
  ['1-7, Tab, Shift-Tab', 'switch tab'],
  ['j/k, ↑/↓, g/G, PgUp/PgDn', 'move'],
  ['Enter', 'open: a project scopes the tabs to it; a slot, run or work unit shows its details'],
  ['Esc', 'back: close details, clear the filter, then go back to the previous scope'],
  ['/', 'filter rows'],
  [':', 'command: now projects slots work runs health cost · all · open <path> · a project name · q'],
  ['0', 'all projects'],
  ['n', 'launch a slot: the selected free slot, else the project’s lowest free one'],
  ['v / V', 'har env verify / verify --full on the selected slot'],
  ['c / C', 'complete the slot (C runs a full verify first)'],
  ['x', 'tear the slot down without recording the work as done (branch kept)'],
  ['R', 'resume a failed or partial launch (har env recover)'],
  ['L', 'jobs: the commands started here, with their output'],
  ['r', 'refresh now'],
  ['q, Ctrl-C', 'quit'],
];

const sameScope = (a: DashboardScope, b: DashboardScope) => JSON.stringify(a) === JSON.stringify(b);

export function App(props: AppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [size, setSize] = useState({ columns: stdout.columns || 100, rows: stdout.rows || 30 });
  const [order, setOrder] = useState<string[]>([]);
  const [projects, setProjects] = useState<ReadonlyMap<string, DashboardProject>>(new Map());
  const [usage, setUsage] = useState<DashboardUsage>();
  const [tab, setTab] = useState<TabId>(props.initialTab);
  const [scopes, setScopes] = useState<DashboardScope[]>([props.initialScope]);
  const [detail, setDetail] = useState<RowRef | null>(null);
  const [selected, setSelected] = useState<Record<string, number>>({});
  const [filter, setFilter] = useState('');
  const [mode, setMode] = useState<Mode>({ kind: 'normal' });
  const [flash, setFlash] = useState<Flash>();
  const [tick, setTick] = useState(0);
  const [jobs, setJobs] = useState<Job[]>([]);
  const scope = scopes[scopes.length - 1];

  const say = (text: string, tone: Tone = 'normal') => setFlash({ text, tone });

  useEffect(() => {
    const onResize = () => setSize({ columns: stdout.columns, rows: stdout.rows });
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
    };
  }, [stdout]);

  useEffect(
    () =>
      props.subscribe({
        repos: (repoPaths) => setOrder(repoPaths),
        project: (project) => setProjects((prev) => new Map(prev).set(project.repoPath, project)),
        discovered: (dir, repoPaths) =>
          say(
            repoPaths.length
              ? `${repoPaths.length} HAR project${repoPaths.length === 1 ? '' : 's'} under ${dir}`
              : `No HAR project under ${dir} (4 folders deep)`,
            repoPaths.length ? 'dim' : 'yellow',
          ),
      }),
    [],
  );

  useEffect(() => {
    let alive = true;
    const load = () => void props.loadUsage().then((u) => alive && setUsage(u));
    load();
    const timer = setInterval(load, USAGE_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const data: DashboardData = useMemo(() => ({ order, projects, usage }), [order, projects, usage]);
  const now = Date.now();
  const focus = scope.kind === 'project' || PROJECT_TABS.has(tab) ? focusProject(data, scope) ?? null : null;
  useEffect(() => props.setFocus(focus), [focus]);

  const view: TableView = buildView(tab, data, scope, now, tick);
  const rows = filterRows(view.rows, filter);
  const selKey = `${tab}:${JSON.stringify(scope)}`;
  const sel = Math.min(selected[selKey] ?? 0, Math.max(0, rows.length - 1));
  const setSel = (n: number) => setSelected((prev) => ({ ...prev, [selKey]: Math.max(0, Math.min(n, rows.length - 1)) }));
  const current = rows[sel]?.ref;

  const detailView: DetailView | undefined = detail
    ? detail.kind === 'slot'
      ? describeSlot(data, detail.repoPath, detail.agentId, now, tick)
      : detail.kind === 'run'
        ? describeRun(data, detail.repoPath, detail.runId, now)
        : detail.kind === 'work'
          ? describeWork(data, detail.repoPath, detail.workUnitId, now)
          : undefined
    : undefined;

  const pickItems: PickItem[] = mode.kind === 'pick' ? pickerItems(data, mode.text, props.home) : [];

  const switchTab = (next: TabId) => {
    setTab(next);
    setDetail(null);
    setFilter('');
  };

  const enterScope = (next: DashboardScope, nextTab?: TabId) => {
    if (!sameScope(next, scope)) setScopes((prev) => [...prev, next]);
    setDetail(null);
    setFilter('');
    if (next.kind === 'folder') props.discover(next.dir);
    if (nextTab) setTab(nextTab);
  };

  /** A path typed in the picker or after `:open`. */
  const openPath = (input: string) => {
    const target = scopeForPath(input);
    if ('error' in target) return say(target.error, 'yellow');
    if (target.kind === 'project' && !order.includes(target.repoPath)) props.addProject(target.repoPath);
    enterScope(target, target.kind === 'project' ? 'slots' : 'projects');
  };

  const pick = (item: PickItem | undefined) => {
    setMode({ kind: 'normal' });
    if (!item) return;
    if (item.target.kind === 'path') return openPath(item.target.path);
    if (item.target.kind === 'all') return setScopes([{ kind: 'all' }]);
    enterScope(item.target, item.target.kind === 'project' ? 'slots' : 'projects');
  };

  const open = (ref: RowRef | undefined) => {
    if (!ref || ref.kind === 'none') return;
    if (ref.kind === 'project') return enterScope({ kind: 'project', repoPath: ref.repoPath }, 'slots');
    setDetail(ref);
  };

  const busy = (repoPath: string, agentId: number) =>
    jobs.some((j) => j.endedAt === undefined && j.plan.repoPath === repoPath && j.plan.agentId === agentId);

  /** What a key acts on: the open slot, the selected row, else the project in scope. */
  const actionTarget = (): ActionTarget | undefined => {
    const ref = detail ?? current;
    if (ref?.kind === 'slot') return ref;
    if (ref && ref.kind !== 'none') return { kind: 'project', repoPath: ref.repoPath };
    const repoPath = focusProject(data, scope);
    return repoPath ? { kind: 'project', repoPath } : undefined;
  };

  /** The project with the target slot's dirty flag read now: what is shown can be seconds old. */
  const withLiveGit = (project: DashboardProject | undefined, target: ActionTarget): DashboardProject | undefined => {
    if (!project?.status || target.kind !== 'slot') return project;
    const slots = project.status.slots.map((s) => {
      if (s.agentId !== target.agentId || !s.active) return s;
      const dirty = worktreeDirty(s.worktreePath ?? s.workDir);
      return dirty === undefined ? s : { ...s, dirty };
    });
    return { ...project, status: { ...project.status, slots } };
  };

  const runPlan = (plan: ActionPlan) => {
    try {
      const started = startHarJob({
        cliEntry: props.cliEntry,
        harnessRoot: plan.harnessRoot,
        args: plan.args,
        name: `${plan.action}-agent-${plan.agentId}`,
      });
      const id = Date.now();
      setJobs((prev) => [{ id, plan, logPath: started.logPath, startedAt: Date.now() }, ...prev].slice(0, 30));
      say(`${ACTION_NAMES[plan.action]} started on ${plan.label} · L to follow it`, 'cyan');
      props.refresh();
      void started.done.then((code) => {
        setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, endedAt: Date.now(), code } : j)));
        const last = jobOutcomeLine(readLogTail(started.logPath, 40));
        say(
          code === 0
            ? `✓ ${ACTION_NAMES[plan.action]} ${plan.label} done`
            : `✗ ${ACTION_NAMES[plan.action]} ${plan.label} failed (exit ${code ?? 'signal'}): ${last} · L for the log`,
          code === 0 ? 'green' : 'red',
        );
        props.refresh();
      });
    } catch (err) {
      say(`Could not start ${ACTION_NAMES[plan.action]}: ${err instanceof Error ? err.message : String(err)}`, 'red');
    }
  };

  const confirm = (result: ReturnType<typeof planAction>) => {
    if ('error' in result) return say(result.error, 'yellow');
    setMode({ kind: 'confirm', plan: result, typed: '' });
  };

  const act = (action: SlotAction) => {
    const target = actionTarget();
    if (!target) return say(`Select a project or a slot to ${ACTION_NAMES[action]} (p to pick one)`, 'yellow');
    const project = projects.get(target.repoPath);
    if (action !== 'launch') return confirm(planAction(action, target, withLiveGit(project, target), { busy }));
    // A launch asks what it is for first: the work id binds the slot to a tracker item.
    const check = planAction(action, target, project, { busy });
    if ('error' in check) return say(check.error, 'yellow');
    const finish = (work: LaunchWork) =>
      confirm(planAction(action, target, project, { busy, work, head: checkoutHead(check.repoPath) }));
    setMode({
      kind: 'prompt',
      question: `Launch ${check.label} — work id`,
      hint: 'optional, e.g. ENG-123 or fix-login · Enter to go on, Esc to cancel',
      text: '',
      submit: (workId) => {
        if (!workId) return finish({});
        setMode({
          kind: 'prompt',
          question: `Launch ${check.label} for ${workId} — title`,
          hint: 'optional · Enter to go on, Esc to cancel',
          text: '',
          submit: (workTitle) => finish({ workId, workTitle: workTitle || undefined }),
        });
      },
    });
  };

  const runCommand = (text: string) => {
    const raw = text.trim();
    const cmd = raw.toLowerCase();
    if (cmd === 'q' || cmd === 'quit') return exit();
    if (cmd === 'all' || cmd === '0') return setScopes([{ kind: 'all' }]);
    if (cmd.startsWith('open ')) return openPath(raw.slice(5));
    if (cmd === 'pick' || cmd === 'p') return setMode({ kind: 'pick', text: '', sel: 0 });
    const target = TABS.find((t) => t.id === cmd || t.label.toLowerCase() === cmd);
    if (target) return switchTab(target.id);
    const match = pickerItems(data, raw, props.home).find((item) => item.target.kind === 'project');
    if (cmd && match) return pick(match);
    say(`Unknown command: ${text}`, 'yellow');
  };

  useInput((input, key) => {
    if (mode.kind === 'confirm') {
      const word = mode.plan.typeToConfirm;
      if (!word) {
        setMode({ kind: 'normal' });
        if (input === 'y' || input === 'Y') runPlan(mode.plan);
      } else if (key.escape) {
        setMode({ kind: 'normal' });
        say('Cancelled', 'dim');
      } else if (key.return) {
        setMode({ kind: 'normal' });
        if (mode.typed.trim() === word) runPlan(mode.plan);
        else say('Cancelled', 'dim');
      } else if (key.backspace || key.delete) {
        setMode({ ...mode, typed: mode.typed.slice(0, -1) });
      } else if (input && !key.ctrl && !key.meta) {
        setMode({ ...mode, typed: mode.typed + input });
      }
      return;
    }
    if (mode.kind === 'prompt') {
      if (key.escape) {
        setMode({ kind: 'normal' });
        say('Cancelled', 'dim');
      } else if (key.return) {
        setMode({ kind: 'normal' });
        mode.submit(mode.text.trim());
      } else if (key.backspace || key.delete) {
        setMode({ ...mode, text: mode.text.slice(0, -1) });
      } else if (input && !key.ctrl && !key.meta && !key.tab) {
        setMode({ ...mode, text: mode.text + input });
      }
      return;
    }
    if (mode.kind === 'jobs') {
      if (key.escape || input === 'L' || input === 'q') setMode({ kind: 'normal' });
      else if (input === 'j' || key.downArrow) setMode({ ...mode, sel: Math.min(mode.sel + 1, jobs.length - 1) });
      else if (input === 'k' || key.upArrow) setMode({ ...mode, sel: Math.max(mode.sel - 1, 0) });
      return;
    }
    if (mode.kind === 'help') {
      setMode({ kind: 'normal' });
      return;
    }
    if (mode.kind === 'pick') {
      if (key.escape) setMode({ kind: 'normal' });
      else if (key.return) pick(pickItems[mode.sel]);
      else if (key.downArrow || (key.ctrl && input === 'n')) setMode({ ...mode, sel: Math.min(mode.sel + 1, pickItems.length - 1) });
      else if (key.upArrow || (key.ctrl && input === 'p')) setMode({ ...mode, sel: Math.max(mode.sel - 1, 0) });
      else if (key.backspace || key.delete) setMode({ ...mode, text: mode.text.slice(0, -1), sel: 0 });
      else if (input && !key.ctrl && !key.meta && !key.tab) setMode({ ...mode, text: mode.text + input, sel: 0 });
      return;
    }
    if (mode.kind === 'filter' || mode.kind === 'command') {
      if (key.escape) {
        if (mode.kind === 'filter') setFilter('');
        setMode({ kind: 'normal' });
      } else if (key.return) {
        if (mode.kind === 'command') runCommand(mode.text);
        setMode({ kind: 'normal' });
      } else if (key.backspace || key.delete) {
        const text = mode.text.slice(0, -1);
        setMode({ ...mode, text });
        if (mode.kind === 'filter') setFilter(text);
      } else if (input && !key.ctrl && !key.meta) {
        const text = mode.text + input;
        setMode({ ...mode, text });
        if (mode.kind === 'filter') setFilter(text);
      }
      return;
    }

    setFlash(undefined);
    const page = Math.max(1, size.rows - 9);
    if (input === 'q') return exit();
    if (key.escape) {
      if (detail) setDetail(null);
      else if (filter) setFilter('');
      else if (scopes.length > 1) setScopes((prev) => prev.slice(0, -1));
      return;
    }
    if (input === '?') return setMode({ kind: 'help' });
    if (input === 'p') return setMode({ kind: 'pick', text: '', sel: 0 });
    if (input === '/') return setMode({ kind: 'filter', text: filter });
    if (input === ':') return setMode({ kind: 'command', text: '' });
    if (input === '0') return setScopes([{ kind: 'all' }]);
    if (input === 'r') {
      props.refresh();
      void props.loadUsage().then(setUsage);
      return say('Refreshing…', 'dim');
    }
    if (ACTION_KEY_MAP[input]) return act(ACTION_KEY_MAP[input]);
    if (input === 'L') {
      if (!jobs.length) return say('No job yet: n, v, c, x or R on a slot starts one', 'dim');
      return setMode({ kind: 'jobs', sel: 0 });
    }
    const digit = Number(input);
    if (Number.isInteger(digit) && digit >= 1 && digit <= TABS.length) return switchTab(TABS[digit - 1].id);
    if (key.tab) {
      const i = TABS.findIndex((t) => t.id === tab);
      return switchTab(TABS[(i + (key.shift ? TABS.length - 1 : 1)) % TABS.length].id);
    }
    if (detail) return;
    if (input === 'j' || key.downArrow) setSel(sel + 1);
    else if (input === 'k' || key.upArrow) setSel(sel - 1);
    else if (input === 'g' || key.home) setSel(0);
    else if (input === 'G' || key.end) setSel(rows.length - 1);
    else if (key.pageDown) setSel(sel + page);
    else if (key.pageUp) setSel(sel - page);
    else if (key.return) open(current);
  });

  const width = size.columns;
  const inner = Math.max(20, width - 4);
  const ctx = scopeLabel(data, scope, props.home);
  const all = [...projects.values()];
  const running = all.reduce((n, p) => n + (p.status?.slots.filter((s) => s.running).length ?? 0), 0);
  const active = all.reduce((n, p) => n + (p.status?.slots.filter((s) => s.active).length ?? 0), 0);
  const totalCost = usage && !usage.error ? [...usage.rows, ...usage.unassigned].reduce((a, r) => a + (r.costUsd ?? 0), 0) : undefined;
  const labelCol = Math.max(15, ...(detailView?.lines.map((l) => l.label?.length ?? 0) ?? []));
  const jobsRunning = jobs.filter((j) => j.endedAt === undefined).length;
  const detailSlot =
    detail?.kind === 'slot' ? projects.get(detail.repoPath)?.status?.slots.find((s) => s.agentId === detail.agentId) : undefined;
  const jobSel = mode.kind === 'jobs' ? Math.min(mode.sel, jobs.length - 1) : 0;
  const shownJob = mode.kind === 'jobs' ? jobs[jobSel] : undefined;
  const jobListRows = Math.min(jobs.length, 6);
  // Box border 2 + title 1 + job rows + gap 1 + log title 1, inside the 4 rows of header and footer.
  const logRows = Math.max(3, size.rows - 9 - jobListRows);
  const logLines = shownJob ? readLogTail(shownJob.logPath, logRows) : [];

  // Header 2 + box border 2 + title 1 + summary 1 + column header 1 + footer 1.
  const bodyRows = Math.max(3, size.rows - 9);
  const offset = Math.max(0, Math.min(sel - Math.floor(bodyRows / 2), rows.length - bodyRows));
  const visible = rows.slice(offset, offset + bodyRows);
  const widths = columnWidths(view.columns, visible.length ? visible : rows, inner);
  const renderRow = (cells: Cell[], isSelected: boolean, key: string) => (
    <Text key={key} inverse={isSelected} wrap="truncate">
      {view.columns.map((col, i) => (
        <Text key={i} color={isSelected ? undefined : color(cells[i]?.tone)} dimColor={!isSelected && cells[i]?.tone === 'dim'}>
          {fit(cells[i]?.text ?? '', widths[i], col.align)}
          {i < view.columns.length - 1 ? '  ' : ''}
        </Text>
      ))}
    </Text>
  );

  const pickRows = Math.max(3, size.rows - 8);
  const pickOffset = mode.kind === 'pick' ? Math.max(0, Math.min(mode.sel - Math.floor(pickRows / 2), pickItems.length - pickRows)) : 0;
  const labelWidth = Math.min(40, Math.max(12, ...pickItems.map((i) => i.label.length)));
  const crumbs = [...scopes.map((s) => scopeLabel(data, s, props.home)), TABS.find((t) => t.id === tab)!.label, detailView?.title].filter(Boolean);

  return (
    <Box flexDirection="column" width={width} height={size.rows}>
      <Box justifyContent="space-between">
        <Text wrap="truncate">
          <Text bold color="green">
            HAR {props.version}
          </Text>
          <Text>{`  ctx: `}</Text>
          <Text color="blue">{ctx}</Text>
          <Text dimColor>{`  ·  ${order.length} projects · ${running} running · ${active} in use`}</Text>
          {jobsRunning ? <Text color="cyan">{`  ·  ${jobsRunning} job${jobsRunning === 1 ? '' : 's'} (L)`}</Text> : null}
          {usage?.error ? (
            <Text color="yellow">{'  ·  cost: Mission Control offline'}</Text>
          ) : totalCost !== undefined ? (
            <Text color="green">{`  ·  ${formatCost(totalCost)} total`}</Text>
          ) : null}
        </Text>
        <Text dimColor wrap="truncate">
          {'<p> pick  <?> help  <q> quit'}
        </Text>
      </Box>
      <Text wrap="truncate">
        {TABS.map((t, i) => (
          <Text key={t.id} inverse={t.id === tab} color={t.id === tab ? 'cyan' : undefined}>
            {` ${i + 1} ${t.label} `}
          </Text>
        ))}
      </Text>
      <Box flexDirection="column" borderStyle="round" borderColor={mode.kind === 'pick' || mode.kind === 'confirm' || mode.kind === 'prompt' ? 'yellow' : 'cyan'} paddingX={1} flexGrow={1}>
        {mode.kind === 'confirm' ? (
          <>
            <Text bold color="yellow" wrap="wrap">
              {mode.plan.question}
            </Text>
            <Text> </Text>
            {mode.plan.warnings.map((w) => (
              <Text key={w} color="yellow" wrap="wrap">
                {`! ${w}`}
              </Text>
            ))}
            {mode.plan.warnings.length ? <Text> </Text> : null}
            <Text dimColor wrap="truncate">{`$ har ${mode.plan.args.join(' ')}`}</Text>
            <Text dimColor wrap="truncate">{`  in ${mode.plan.harnessRoot}`}</Text>
            <Text> </Text>
            {mode.plan.typeToConfirm ? (
              <Text color="yellow">
                {`Type ${mode.plan.typeToConfirm} and Enter to go on, Esc to cancel: `}
                <Text bold>{`${mode.typed}█`}</Text>
              </Text>
            ) : (
              <Text color="yellow">{'y to go on, any other key to cancel'}</Text>
            )}
          </>
        ) : mode.kind === 'jobs' ? (
          <>
            <Text bold color="cyan" wrap="truncate">
              {`Jobs[${jobs.length}]`}
              <Text dimColor>{'   started here · j/k · Esc back · they keep running if you quit'}</Text>
            </Text>
            {jobs.slice(0, jobListRows).map((job, i) => {
              const mark = jobMark(job, tick);
              return (
                <Text key={job.id} inverse={i === jobSel} wrap="truncate">
                  <Text color={i === jobSel ? undefined : mark.tone}>{`${mark.text} `}</Text>
                  {fit(ACTION_NAMES[job.plan.action], 18)}
                  <Text color={i === jobSel ? undefined : 'blue'}>{fit(job.plan.label, 28)}</Text>
                  <Text dimColor={i !== jobSel}>
                    {`  ${elapsed((job.endedAt ?? now) - job.startedAt)}${job.endedAt !== undefined && job.code !== 0 ? `  exit ${job.code ?? 'signal'}` : ''}`}
                  </Text>
                </Text>
              );
            })}
            <Text> </Text>
            <Text dimColor wrap="truncate">{shownJob ? shownJob.logPath : ''}</Text>
            {logLines.map((ln, i) => (
              <Text key={i} wrap="truncate">
                {ln}
              </Text>
            ))}
          </>
        ) : mode.kind === 'pick' ? (
          <>
            <Text bold color="yellow" wrap="truncate">
              {'Show: all projects, a project or a folder '}
              <Text dimColor>{'  type to filter, a path (~/…, /…) to open any folder · ↑/↓ · Enter · Esc'}</Text>
            </Text>
            <Text color="yellow">{`> ${mode.text}█`}</Text>
            {pickItems.slice(pickOffset, pickOffset + pickRows).map((item, i) => (
              <Text key={item.key} inverse={pickOffset + i === mode.sel} wrap="truncate">
                <Text color={item.target.kind === 'project' ? 'blue' : item.target.kind === 'folder' ? 'magenta' : 'green'}>
                  {fit(item.label, labelWidth)}
                </Text>
                <Text dimColor>{`  ${item.detail}`}</Text>
              </Text>
            ))}
          </>
        ) : mode.kind === 'help' ? (
          <>
            <Text bold color="cyan">
              Keys
            </Text>
            {HELP.map(([keys, what]) => (
              <Text key={keys} wrap="truncate">
                <Text color="yellow">{keys.padEnd(28)}</Text>
                {what}
              </Text>
            ))}
            <Text dimColor>{'\nCost comes from Mission Control (har control up). Press any key.'}</Text>
          </>
        ) : detailView ? (
          <>
            <Text bold color="cyan" wrap="truncate">
              {detailView.title}
              <Text dimColor>{`   <esc> back  ${slotActionHints(detailSlot)}`}</Text>
            </Text>
            {detailView.lines.slice(0, size.rows - 7).map((ln, i) => (
              <Text key={i} wrap="truncate">
                {ln.label !== undefined ? <Text dimColor>{`${ln.label.padEnd(labelCol)} `}</Text> : null}
                <Cells cells={ln.cells} />
              </Text>
            ))}
          </>
        ) : (
          <>
            <Text bold color="cyan" wrap="truncate">
              {`${view.title}[${rows.length}${filter ? `/${view.rows.length}` : ''}]`}
              {filter ? <Text color="yellow">{`  </${filter}>`}</Text> : null}
            </Text>
            {view.summary ? (
              <Text wrap="truncate">
                <Cells cells={view.summary} />
              </Text>
            ) : (
              <Text> </Text>
            )}
            {view.columns.length ? (
              <Text bold wrap="truncate">
                {view.columns.map((col, i) => `${fit(col.title, widths[i], col.align)}${i < view.columns.length - 1 ? '  ' : ''}`).join('')}
              </Text>
            ) : null}
            {visible.map((row, i) => renderRow(row.cells, offset + i === sel, row.key))}
          </>
        )}
      </Box>
      <Text wrap="truncate">
        {mode.kind === 'filter' ? (
          <Text color="yellow">{`/${mode.text}█`}</Text>
        ) : mode.kind === 'command' ? (
          <Text color="yellow">{`:${mode.text}█`}</Text>
        ) : mode.kind === 'confirm' ? (
          <Text color="yellow">{mode.plan.typeToConfirm ? `type ${mode.plan.typeToConfirm} to confirm` : `${mode.plan.question} (y/N)`}</Text>
        ) : mode.kind === 'prompt' ? (
          <Text color="yellow">
            {`${mode.question}: ${mode.text}█`}
            <Text dimColor>{`   ${mode.hint}`}</Text>
          </Text>
        ) : flash ? (
          <Text color={color(flash.tone)} dimColor={flash.tone === 'dim'}>
            {flash.text}
          </Text>
        ) : (
          <Text dimColor>{crumbs.map((c) => `<${c}>`).join(' ')}</Text>
        )}
      </Text>
    </Box>
  );
}
