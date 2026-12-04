/**
 * When the CLI counts Mission Control as a receiver of records, proofs and
 * agent traces. http://localhost:3847 is the machine's shared Mission Control:
 * every slot env file carries it, so it counts only while its `har-control`
 * container exists. Any other URL names a receiver explicitly — including
 * 127.0.0.1:3847, which the control harness's fixture-e2e uses for a slot's
 * own Mission Control on the default port (slot 1 in CI has no container).
 */
jest.mock('../src/core/control-lifecycle', () => ({ controlContainerExists: jest.fn(() => false) }));

import { controlContainerExists } from '../src/core/control-lifecycle';
import { isControlAvailable } from '../src/core/telemetry-route';

const containerExists = controlContainerExists as jest.MockedFunction<typeof controlContainerExists>;

describe('isControlAvailable', () => {
  const saved = process.env.HAR_CONTROL_DISABLED;
  afterEach(() => {
    containerExists.mockReturnValue(false);
    if (saved === undefined) delete process.env.HAR_CONTROL_DISABLED;
    else process.env.HAR_CONTROL_DISABLED = saved;
  });

  it('takes the default URL for the shared container: available only when it exists', () => {
    delete process.env.HAR_CONTROL_DISABLED;
    expect(isControlAvailable({ HAR_CONTROL_API_URL: 'http://localhost:3847' })).toBe(false);
    expect(isControlAvailable({})).toBe(false);
    containerExists.mockReturnValue(true);
    expect(isControlAvailable({ HAR_CONTROL_API_URL: 'http://localhost:3847/' })).toBe(true);
  });

  it('counts any other URL as a named receiver, 127.0.0.1 on the default port included', () => {
    delete process.env.HAR_CONTROL_DISABLED;
    expect(isControlAvailable({ HAR_CONTROL_API_URL: 'http://127.0.0.1:3847' })).toBe(true);
    expect(isControlAvailable({ HAR_CONTROL_API_URL: 'http://localhost:3848' })).toBe(true);
  });

  it('never counts Mission Control while it is disabled', () => {
    process.env.HAR_CONTROL_DISABLED = 'true';
    expect(isControlAvailable({ HAR_CONTROL_API_URL: 'http://127.0.0.1:3847' })).toBe(false);
  });
});
