import { stripVTControlCharacters } from 'util';
import { printGateStages } from '../src/cli/commands/line';
import { printRequiredLines } from '../src/cli/commands/env';
import type { RunLineGateResult, RunLineGatesResult } from '../src/core/lines';

// What `har pipeline gate` and `har env verify --full` print for a line that ran
// nothing because it already passed on the tree: said once, and never "nothing
// ran" for the verify line the same verify just ran.

const VERIFY_RUN = '11111111-2222-3333-4444-555555555555';
const EARLIER_RUN = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function line(fields: Partial<RunLineGateResult>): RunLineGateResult {
  return {
    gateRunId: 'ffffffff-0000-0000-0000-000000000000',
    lineId: 'security',
    scope: 'team',
    station: 'scan',
    stages: [],
    pass: true,
    skipped: false,
    ...fields,
  } as RunLineGateResult;
}

function printed(print: () => void): string[] {
  const out: string[] = [];
  const spy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    out.push(stripVTControlCharacters(args.map(String).join(' ')));
  });
  try {
    print();
  } finally {
    spy.mockRestore();
  }
  return out;
}

describe('a line that already passed on the tree', () => {
  it('har pipeline gate prints which run it reused once, not "already passed" a second time', () => {
    const out = printed(() => printGateStages(line({ reusedFrom: EARLIER_RUN })));
    expect(out).toEqual(['  nothing ran: reuses gate run aaaaaaaa (--rerun runs it again)']);
  });

  it('verify --full says the verify pipeline passed in this run, and other reused pipelines already passed', () => {
    const result: RunLineGatesResult = {
      selection: 'required',
      targets: [],
      lines: [
        line({ lineId: 'security', reusedFrom: EARLIER_RUN }),
        line({ lineId: 'verify', station: 'full', reusedFrom: VERIFY_RUN }),
      ],
      errors: [],
      pass: true,
    } as RunLineGatesResult;

    const out = printed(() => printRequiredLines(result, VERIFY_RUN));

    expect(out).toEqual([
      '',
      'Required pipelines:',
      '  security up to scan: already passed on this tree',
      '  nothing ran: reuses gate run aaaaaaaa (--rerun runs it again)',
      '  verify up to full: passed (this run)',
    ]);
  });
});
