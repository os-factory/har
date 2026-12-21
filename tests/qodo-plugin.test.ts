// The classifier ships as CommonJS inside the template so a target repo runs it
// with node and no install. Tests load that same file.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isOperationReceipt, parseReport, pollInterval, summarize } = require('../src/templates/plugins/qodo/.har/stages/local-review.cjs');

const finding = (id: string, action: string) => ({
  id,
  title: id,
  category: 'Correctness',
  action_level: action,
  location: { file_path: 'src/app.js', start_line: 1, end_line: 1 },
});

describe('qodo local-review result', () => {
  it('passes a clean tree and a skipped review without findings', () => {
    expect(summarize({ mode: 'empty', agentId: '5', totalMs: 3, base: 'abc' }).body).toMatchObject({
      status: 'pass',
      agent_id: 5,
      findings_count: 0,
      reason: 'nothing to review',
      base: 'abc',
    });
    const skipped = summarize({ mode: 'skip', agentId: 2, totalMs: 1 });
    expect(skipped.exitCode).toBe(0);
    expect(skipped.body.skipped).toBe(true);
    expect(skipped.body.reason).toMatch(/not sent to Qodo/);
  });

  it('fails only open findings at the configured level', () => {
    const report = {
      findings: [finding('f1', 'action_required'), finding('f2', 'informational'), finding('f3', 'action_required')],
      finding_state: { introduced: ['f1'], still_open: [{ id: 'f2' }], resolved: ['f3'], complete: true },
      error: null,
    };
    const failed = summarize({ mode: 'review', report, agentId: '1', totalMs: 10 });
    expect(failed.exitCode).toBe(1);
    expect(failed.body).toMatchObject({
      status: 'fail',
      findings_count: 3,
      open_count: 2,
      blocking_count: 1,
    });
    expect(failed.body.findings.map((item: { id: string }) => item.id)).toEqual(['f1', 'f2']);

    const recorded = summarize({ mode: 'review', report, failOn: 'none' });
    expect(recorded.exitCode).toBe(0);
    expect(recorded.body.blocking_count).toBe(0);

    const anyLevel = summarize({ mode: 'review', report, failOn: 'any' });
    expect(anyLevel.body.blocking_count).toBe(2);
    expect(anyLevel.exitCode).toBe(1);
  });

  it('treats a missing inventory as every finding still open', () => {
    const report = { findings: [finding('f9', 'remediation_recommended')], error: null };
    expect(summarize({ mode: 'review', report, failOn: 'remediation_recommended' }).body).toMatchObject({
      status: 'fail',
      blocking_count: 1,
    });
  });

  it('reports auth failures, incomplete coverage, bad JSON and a bare receipt as errors', () => {
    expect(
      summarize({
        mode: 'review',
        report: { error: { message: 'Sign in to Qodo', hint: 'qodo login' } },
      }).body,
    ).toMatchObject({ status: 'error', error: 'Sign in to Qodo qodo login' });

    expect(
      summarize({
        mode: 'review',
        report: { findings: [], finding_state: { introduced: [], still_open: [], complete: false }, error: null },
      }).body.error,
    ).toMatch(/coverage is incomplete/);

    expect(summarize({ mode: 'review', report: null, qodoExit: 2 }).body.error).toMatch(/exited 2 without a JSON result/);

    const receipt = { operation_id: 'op-1', poll_interval: 4.2 };
    expect(isOperationReceipt(receipt)).toBe(true);
    expect(pollInterval(receipt)).toBe(5);
    expect(summarize({ mode: 'review', report: receipt }).body.status).toBe('error');
  });

  it('parses a JSON object after other stdout', () => {
    const parsed = parseReport('working\n{"findings":[],"error":null}\n');
    expect(parsed).toEqual({ findings: [], error: null });
    expect(parseReport('not json')).toBeNull();
  });
});
