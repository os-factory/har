import yargs from 'yargs';
import { HQ_ALIAS_DEPRECATION, hqAliasCommand, kernoCommand } from '../src/cli/commands/kerno';
import { HQ_TRAJECTORY_DEPRECATION, kernoTrajectoryFlag } from '../src/cli/commands/onboard';
import { HQ_PRESET_DEPRECATION, presetFromFlag } from '../src/cli/commands/telemetry-destination';
import { collectIngestHealth } from '../src/core/ingest-health';
import {
  LEGACY_HQ_INGEST_URL_DEPRECATION,
  defaultHqIngestBaseUrl,
  usesLegacyHqIngestUrl,
} from '../src/core/telemetry-destinations';
import { HAR_MCP_TOOLS, handleMcpToolCall } from '../src/mcp/server';

/** HAR HQ is now Kerno: `har kerno` is the command, every 2.x `hq` name still works. */

function cli() {
  return yargs([]).scriptName('har').command(kernoCommand).command(hqAliasCommand).strict().exitProcess(false);
}

/** What `fn` writes to stderr (HAR's warnings go through console.error). */
function stderrOf(fn: () => void): string {
  let stderr = '';
  const err = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr += parts.map(String).join(' ') + '\n';
  });
  try {
    fn();
  } finally {
    err.mockRestore();
  }
  return stderr;
}

async function run(args: string[]): Promise<{ stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const out = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  const err = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr += parts.map(String).join(' ') + '\n';
  });
  try {
    await cli().parseAsync(args);
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  return { stdout, stderr };
}

describe('har kerno', () => {
  it('answers status, and har hq answers the same with a deprecation warning on stderr only', async () => {
    const kerno = await run(['kerno', 'status', '--json']);
    const hq = await run(['hq', 'status', '--json']);

    expect(JSON.parse(kerno.stdout)).toMatchObject({ connection: null });
    expect(JSON.parse(hq.stdout)).toEqual(JSON.parse(kerno.stdout));
    expect(kerno.stderr).not.toContain(HQ_ALIAS_DEPRECATION);
    expect(hq.stderr).toContain(HQ_ALIAS_DEPRECATION);
  });

  it('lists kerno in help and hides the hq alias', async () => {
    const help = await cli().getHelp();
    expect(help).toContain('har kerno <subcommand>');
    expect(help).not.toContain('har hq');
  });

  it('takes --preset kerno, and the 2.x --preset hq with a warning, as the stored hq preset', () => {
    let preset = '';
    expect(stderrOf(() => (preset = presetFromFlag('kerno')))).not.toContain(HQ_PRESET_DEPRECATION);
    expect(preset).toBe('hq');
    expect(stderrOf(() => (preset = presetFromFlag('hq')))).toContain(HQ_PRESET_DEPRECATION);
    expect(preset).toBe('hq');
    expect(presetFromFlag('otlp')).toBe('otlp');
  });

  it('takes --kerno-trajectory, and the 2.x --hq-trajectory with a warning', () => {
    let value: boolean | undefined;
    expect(stderrOf(() => (value = kernoTrajectoryFlag({ kernoTrajectory: false })))).not.toContain(HQ_TRAJECTORY_DEPRECATION);
    expect(value).toBe(false);
    expect(stderrOf(() => (value = kernoTrajectoryFlag({ hqTrajectory: true })))).toContain(HQ_TRAJECTORY_DEPRECATION);
    expect(value).toBe(true);
    expect(kernoTrajectoryFlag({})).toBeUndefined();
  });

  it('reads HAR_KERNO_INGEST_URL first, then the 2.x HAR_HQ_INGEST_URL with a warning once', () => {
    const both = { HAR_KERNO_INGEST_URL: 'https://new.example/ingest/', HAR_HQ_INGEST_URL: 'https://old.example/ingest' };
    const legacy = { HAR_HQ_INGEST_URL: 'https://old.example/ingest' };
    expect(usesLegacyHqIngestUrl(both)).toBe(false);
    expect(usesLegacyHqIngestUrl(legacy)).toBe(true);

    let url: string | undefined;
    expect(stderrOf(() => (url = defaultHqIngestBaseUrl(both)))).not.toContain(LEGACY_HQ_INGEST_URL_DEPRECATION);
    expect(url).toBe('https://new.example/ingest');
    expect(stderrOf(() => (url = defaultHqIngestBaseUrl(legacy)))).toContain(LEGACY_HQ_INGEST_URL_DEPRECATION);
    expect(url).toBe('https://old.example/ingest');
    expect(stderrOf(() => defaultHqIngestBaseUrl(legacy))).toBe('');
  });

  it('har env doctor hints at renaming HAR_HQ_INGEST_URL while only the old name is set', async () => {
    const legacy = await collectIngestHealth({ env: { HAR_HQ_INGEST_URL: 'https://old.example/ingest' }, destinations: [] });
    expect(legacy.hints).toContain(LEGACY_HQ_INGEST_URL_DEPRECATION);
    const renamed = await collectIngestHealth({ env: { HAR_KERNO_INGEST_URL: 'https://new.example/ingest' }, destinations: [] });
    expect(renamed.hints ?? []).not.toContain(LEGACY_HQ_INGEST_URL_DEPRECATION);
  });

  it('lists har_kerno_status over MCP and still answers the unlisted 2.x har_hq_status', async () => {
    const names = HAR_MCP_TOOLS.map((tool) => tool.name);
    expect(names).toContain('har_kerno_status');
    expect(names).not.toContain('har_hq_status');

    const kerno = await handleMcpToolCall('har_kerno_status', {});
    const hq = await handleMcpToolCall('har_hq_status', {});
    expect(kerno.isError).toBeFalsy();
    expect(hq).toEqual(kerno);
  });
});
