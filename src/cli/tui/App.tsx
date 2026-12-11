import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import type { DashboardProject, DashboardUsage } from '../../core/dashboard';
import { startVerify } from './actions';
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
  type RowRef,
  TABS,
  type TabId,
  type TableView,
  type Tone,
} from './model';

export interface AppProps {
  version: string;
  /** The repo the dashboard was opened in, or null for all projects. */
  initialScope: string | null;
  initialTab: TabId;
  /** `dist/index.js`, to start `har env verify` in the background. */
  cliEntry: string;
  /** Subscribe to projects as the collector reads them; returns an unsubscribe. */
  subscribe: (handlers: { repos: (repoPaths: string[]) => void; project: (p: DashboardProject) => void }) => () => void;
  setFocus: (repoPath: string | null) => void;
  refresh: () => void;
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
  | { kind: 'confirm'; question: string; run: () => void }
  | { kind: 'help' };

interface Flash {
  text: string;
  tone: Tone;
}

const HELP: Array<[string, string]> = [
  ['1-7, Tab, Shift-Tab', 'switch tab'],
  ['j/k, ↑/↓, g/G, PgUp/PgDn', 'move'],
  ['Enter', 'open: a project scopes the tabs to it; a slot, run or work unit shows its details'],
  ['Esc', 'back, or clear the filter'],
  ['/', 'filter rows'],
  [':', 'command: now projects slots work runs health cost, all, q'],
  ['0', 'all projects'],
  ['v / V', 'run har env verify / verify --full on the selected slot'],
  ['r', 'refresh now'],
  ['q, Ctrl-C', 'quit'],
];

export function App(props: AppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [size, setSize] = useState({ columns: stdout.columns || 100, rows: stdout.rows || 30 });
  const [order, setOrder] = useState<string[]>([]);
  const [projects, setProjects] = useState<ReadonlyMap<string, DashboardProject>>(new Map());
  const [usage, setUsage] = useState<DashboardUsage>();
  const [tab, setTab] = useState<TabId>(props.initialTab);
  const [scope, setScope] = useState<string | null>(props.initialScope);
  const [detail, setDetail] = useState<RowRef | null>(null);
  const [selected, setSelected] = useState<Record<string, number>>({});
  const [filter, setFilter] = useState('');
  const [mode, setMode] = useState<Mode>({ kind: 'normal' });
  const [flash, setFlash] = useState<Flash>();
  const [tick, setTick] = useState(0);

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
  const focus = PROJECT_TABS.has(tab) ? focusProject(data, scope) ?? null : scope;
  useEffect(() => props.setFocus(focus), [focus]);

  const view: TableView = buildView(tab, data, scope, now, tick);
  const rows = filterRows(view.rows, filter);
  const selKey = `${tab}:${scope ?? '*'}`;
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

  const say = (text: string, tone: Tone = 'normal') => setFlash({ text, tone });

  const switchTab = (next: TabId) => {
    setTab(next);
    setDetail(null);
    setFilter('');
  };

  const open = (ref: RowRef | undefined) => {
    if (!ref || ref.kind === 'none') return;
    if (ref.kind === 'project') {
      setScope(ref.repoPath);
      switchTab('slots');
      return;
    }
    setDetail(ref);
  };

  const verify = (full: boolean) => {
    const ref = detail ?? current;
    if (ref?.kind !== 'slot') return say('Select a slot to verify', 'yellow');
    const project = projects.get(ref.repoPath);
    const slot = project?.status?.slots.find((s) => s.agentId === ref.agentId);
    if (!project?.status || !slot?.active) return say(`Slot #${ref.agentId} is free: launch it first`, 'yellow');
    if (slot.running) return say(`Slot #${ref.agentId} is already running ${slot.running.stageId}`, 'yellow');
    const label = `${project.label}#${ref.agentId}`;
    setMode({
      kind: 'confirm',
      question: `Run har env verify ${ref.agentId}${full ? ' --full' : ''} on ${label}?`,
      run: () => {
        try {
          const launched = startVerify({
            cliEntry: props.cliEntry,
            harnessRoot: project.status!.harnessRoot,
            repoPath: project.repoPath,
            agentId: ref.agentId,
            full,
          });
          say(`Verify started on ${label} · log: ${launched.logPath}`, 'cyan');
          props.refresh();
        } catch (err) {
          say(`Could not start verify: ${err instanceof Error ? err.message : String(err)}`, 'red');
        }
      },
    });
  };

  const runCommand = (text: string) => {
    const cmd = text.trim().toLowerCase();
    if (cmd === 'q' || cmd === 'quit') return exit();
    if (cmd === 'all' || cmd === '0') {
      setScope(null);
      return;
    }
    const target = TABS.find((t) => t.id === cmd || t.label.toLowerCase() === cmd);
    if (target) return switchTab(target.id);
    const project = order.find((repo) => {
      const p = projects.get(repo);
      return p?.label.toLowerCase().includes(cmd) || repo.toLowerCase().endsWith(cmd);
    });
    if (cmd && project) {
      setScope(project);
      return;
    }
    say(`Unknown command: ${text}`, 'yellow');
  };

  useInput((input, key) => {
    if (mode.kind === 'confirm') {
      if (input === 'y' || input === 'Y') mode.run();
      setMode({ kind: 'normal' });
      return;
    }
    if (mode.kind === 'help') {
      setMode({ kind: 'normal' });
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
      return;
    }
    if (input === '?') return setMode({ kind: 'help' });
    if (input === '/') return setMode({ kind: 'filter', text: filter });
    if (input === ':') return setMode({ kind: 'command', text: '' });
    if (input === '0') return setScope(null);
    if (input === 'r') {
      props.refresh();
      void props.loadUsage().then(setUsage);
      return say('Refreshing…', 'dim');
    }
    if (input === 'v' || input === 'V') return verify(input === 'V');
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
  const scopeLabel = scope ? projects.get(scope)?.label ?? scope : 'all projects';
  const running = [...projects.values()].reduce((n, p) => n + (p.status?.slots.filter((s) => s.running).length ?? 0), 0);
  const active = [...projects.values()].reduce((n, p) => n + (p.status?.slots.filter((s) => s.active).length ?? 0), 0);
  const totalCost = usage && !usage.error ? [...usage.rows, ...usage.unassigned].reduce((a, r) => a + (r.costUsd ?? 0), 0) : undefined;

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

  const crumbs = [scopeLabel, TABS.find((t) => t.id === tab)!.label, detailView?.title].filter(Boolean);

  return (
    <Box flexDirection="column" width={width} height={size.rows}>
      <Box justifyContent="space-between">
        <Text wrap="truncate">
          <Text bold color="green">
            HAR {props.version}
          </Text>
          <Text>{`  ctx: `}</Text>
          <Text color="blue">{scopeLabel}</Text>
          <Text dimColor>{`  ·  ${order.length} projects · ${running} running · ${active} in use`}</Text>
          {usage?.error ? (
            <Text color="yellow">{'  ·  cost: Mission Control offline'}</Text>
          ) : totalCost !== undefined ? (
            <Text color="green">{`  ·  ${formatCost(totalCost)} total`}</Text>
          ) : null}
        </Text>
        <Text dimColor wrap="truncate">
          {'<?> help  <q> quit'}
        </Text>
      </Box>
      <Text wrap="truncate">
        {TABS.map((t, i) => (
          <Text key={t.id} inverse={t.id === tab} color={t.id === tab ? 'cyan' : undefined}>
            {` ${i + 1} ${t.label} `}
          </Text>
        ))}
      </Text>
      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} flexGrow={1}>
        {mode.kind === 'help' ? (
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
              <Text dimColor>{'   <esc> back  <v> verify  <V> verify --full'}</Text>
            </Text>
            {detailView.lines.slice(0, size.rows - 7).map((ln, i) => (
              <Text key={i} wrap="truncate">
                {ln.label !== undefined ? <Text dimColor>{`${ln.label.padEnd(15)} `}</Text> : null}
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
          <Text color="yellow">{`${mode.question} (y/N)`}</Text>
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
