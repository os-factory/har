import yargs from 'yargs';
import { HQ_ALIAS_DEPRECATION, hqAliasCommand, kernoCommand } from '../src/cli/commands/kerno';
import { presetFromFlag } from '../src/cli/commands/telemetry-destination';
import { defaultHqIngestBaseUrl } from '../src/core/telemetry-destinations';
import { HAR_MCP_TOOLS, handleMcpToolCall } from '../src/mcp/server';

/** HAR HQ is now Kerno: `har kerno` is the command, every 2.x `hq` name still works. */

function cli() {
  return yargs([]).scriptName('har').command(kernoCommand).command(hqAliasCommand).strict().exitProcess(false);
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

  it('takes --preset kerno, and the 2.x --preset hq, as the stored hq preset', () => {
    expect(presetFromFlag('kerno')).toBe('hq');
    expect(presetFromFlag('hq')).toBe('hq');
    expect(presetFromFlag('otlp')).toBe('otlp');
  });

  it('reads HAR_KERNO_INGEST_URL first, then the 2.x HAR_HQ_INGEST_URL', () => {
    expect(defaultHqIngestBaseUrl({ HAR_KERNO_INGEST_URL: 'https://new.example/ingest/', HAR_HQ_INGEST_URL: 'https://old.example/ingest' })).toBe(
      'https://new.example/ingest',
    );
    expect(defaultHqIngestBaseUrl({ HAR_HQ_INGEST_URL: 'https://old.example/ingest' })).toBe('https://old.example/ingest');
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
