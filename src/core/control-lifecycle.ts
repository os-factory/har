import { spawnSync } from 'child_process';
import * as path from 'path';
import {
  DEFAULT_CONTROL_IMAGE,
  getControlImageRef,
  shouldBuildControlLocally,
} from './control-image';
import { DEFAULT_CONTROL_API_URL, getControlApiUrl, isControlEnabled } from './control-config';
import { parseControlHostPort } from './control-port';
import { isPortInUse } from './slot-ports';
import { syncAllKnownReposWithControl, waitForControlApi } from './control-sync';
import { compareSemverPrecedence } from '../utils/semver';

/** Mission Control runs as a single self-contained container (SQLite on a volume). */
export const CONTROL_CONTAINER_NAME = 'har-control';
export const CONTROL_DATA_VOLUME = 'har_control_data';
const CONTROL_CONTAINER_PORT = 3847;
/** OTLP/gRPC receiver inside the container (the OTLP default port). */
export const CONTROL_OTLP_GRPC_CONTAINER_PORT = 4317;
/** Host port for Mission Control's OTLP/gRPC receiver; `0`/`off` skips publishing it. */
export const CONTROL_OTLP_GRPC_PORT_ENV = 'HAR_CONTROL_OTLP_GRPC_PORT';
/**
 * One pooled connection. SQLite allows a single writer; a pool of them waits
 * on each other and the wait surfaces as a lock timeout. `db.ts` appends the
 * same parameter when an older `docker run -e` still passes the bare file URL.
 */
const CONTROL_DATA_DB_URL = 'file:/data/har_control.db?connection_limit=1';

export function resolveControlDir(): string {
  // dist/index.js → package root/control (npm install or source checkout)
  return path.resolve(__dirname, '..', 'control');
}

/** Docker build context — the package root (Dockerfile COPYs packages/schemas + control). */
export function resolveControlBuildContext(): string {
  return path.resolve(resolveControlDir(), '..');
}

/** Pure arg builder for `docker run` — kept separate so it can be unit-tested. */
export function buildDockerRunArgs(options: {
  imageRef: string;
  hostPort: number;
  detach: boolean;
  containerName?: string;
  volume?: string;
  /** Host port published for the OTLP/gRPC receiver; omitted → not published. */
  otlpGrpcHostPort?: number | null;
}): string[] {
  const name = options.containerName ?? CONTROL_CONTAINER_NAME;
  const volume = options.volume ?? CONTROL_DATA_VOLUME;
  const args = ['run', '--name', name];
  if (options.detach) {
    args.push('-d', '--restart', 'unless-stopped');
  } else {
    args.push('--rm');
  }
  args.push('-p', `${options.hostPort}:${CONTROL_CONTAINER_PORT}`);
  if (options.otlpGrpcHostPort) {
    args.push('-p', `${options.otlpGrpcHostPort}:${CONTROL_OTLP_GRPC_CONTAINER_PORT}`);
  }
  args.push(
    '-v',
    `${volume}:/data`,
    '-e',
    `DATABASE_URL=${CONTROL_DATA_DB_URL}`,
  );
  args.push(options.imageRef);
  return args;
}

/** Host port for the OTLP/gRPC receiver: 4317 by default, null when `HAR_CONTROL_OTLP_GRPC_PORT` is 0/off/false. */
export function resolveControlOtlpGrpcHostPort(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env[CONTROL_OTLP_GRPC_PORT_ENV]?.trim().toLowerCase();
  if (!raw) return CONTROL_OTLP_GRPC_CONTAINER_PORT;
  if (raw === '0' || raw === 'off' || raw === 'false') return null;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : CONTROL_OTLP_GRPC_CONTAINER_PORT;
}

export interface ControlOtlpGrpcPlan {
  /** Host port to publish, or null when it is not published. */
  hostPort: number | null;
  /** Why it is not published (busy port), for a one-line hint. */
  hint?: string;
}

/** Publish the OTLP/gRPC port unless disabled or already taken on the host (never fails `up`). */
export function planControlOtlpGrpcPort(
  env: Record<string, string | undefined> = process.env,
  portInUse: (port: number) => boolean = isPortInUse,
): ControlOtlpGrpcPlan {
  const hostPort = resolveControlOtlpGrpcHostPort(env);
  if (hostPort === null) return { hostPort: null };
  if (portInUse(hostPort)) {
    return {
      hostPort: null,
      hint:
        `port ${hostPort} is in use, so OTLP/gRPC is not published (OTLP/HTTP still works). ` +
        `Free it, or set ${CONTROL_OTLP_GRPC_PORT_ENV} to another port and run har control up again.`,
    };
  }
  return { hostPort };
}

/** OTLP endpoints a client on this host points at. */
export function controlOtlpEndpoints(apiUrl: string, otlpGrpcHostPort: number | null): { http: string; grpc?: string } {
  return {
    http: `${apiUrl.replace(/\/+$/, '')}/api/otel`,
    ...(otlpGrpcHostPort ? { grpc: `grpc://localhost:${otlpGrpcHostPort}` } : {}),
  };
}

function runDocker(args: string[], quiet = false): number {
  const result = spawnSync('docker', args, {
    stdio: quiet ? ['ignore', 'ignore', 'inherit'] : 'inherit',
    env: process.env,
  });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

/** True when a container named har-control exists (running or stopped). */
export function controlContainerExists(name = CONTROL_CONTAINER_NAME): boolean {
  const result = spawnSync('docker', ['ps', '-aq', '-f', `name=^${name}$`], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return (result.stdout ?? '').trim().length > 0;
}

/** Stop and remove the Mission Control container (the SQLite volume is preserved). */
export function stopMissionControl(): number {
  if (!controlContainerExists()) {
    return 0;
  }
  return runDocker(['rm', '-f', CONTROL_CONTAINER_NAME]);
}

export async function startMissionControl(options: {
  detach?: boolean;
  build?: boolean;
  quiet?: boolean;
}): Promise<{
  code: number;
  apiUrl: string;
  imageRef: string;
  reason?: string;
  /** Published OTLP/gRPC host port (null when not published) and why not. */
  otlpGrpc?: ControlOtlpGrpcPlan;
}> {
  const quiet = options.quiet ?? false;
  const build = options.build ?? shouldBuildControlLocally();
  const imageRef = getControlImageRef();
  const apiUrl = getControlApiUrl();
  const hostPort = parseControlHostPort(apiUrl);

  // The CLI targets another Mission Control: the default container is not its
  // own. Replacing it would delete the user's running instance and publish its
  // data volume on that other instance's port.
  if (!isDefaultControlUrl(apiUrl) && controlContainerExists()) {
    return {
      code: 1,
      apiUrl,
      imageRef,
      reason:
        `the ${CONTROL_CONTAINER_NAME} container serves ${DEFAULT_CONTROL_API_URL}, not ${apiUrl}; ` +
        `start the Mission Control at ${apiUrl} yourself, or unset HAR_CONTROL_API_URL`,
    };
  }

  if (build) {
    const buildCode = runDocker(
      [
        'build',
        '-t',
        imageRef,
        '-f',
        path.join(resolveControlDir(), 'Dockerfile'),
        resolveControlBuildContext(),
      ],
      quiet,
    );
    if (buildCode !== 0) {
      return { code: buildCode, apiUrl, imageRef };
    }
  } else {
    const pullCode = runDocker(['pull', imageRef], quiet);
    if (pullCode !== 0) {
      return { code: pullCode, apiUrl, imageRef };
    }
  }

  // Replace any stale container so a re-run always lands on the current image.
  if (controlContainerExists()) {
    runDocker(['rm', '-f', CONTROL_CONTAINER_NAME], quiet);
  }

  const detach = options.detach !== false;
  // After the old container is gone, so its own 4317 does not count as taken.
  const otlpGrpc = planControlOtlpGrpcPort();
  const code = runDocker(
    buildDockerRunArgs({ imageRef, hostPort, detach, otlpGrpcHostPort: otlpGrpc.hostPort }),
    quiet,
  );
  return { code, apiUrl, imageRef, otlpGrpc };
}

/** Host port the container publishes for OTLP/gRPC (null when not published or unknown). */
export function controlContainerOtlpGrpcHostPort(name = CONTROL_CONTAINER_NAME): number | null {
  const result = spawnSync('docker', ['port', name, `${CONTROL_OTLP_GRPC_CONTAINER_PORT}/tcp`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const match = /:(\d+)\s*$/m.exec(result.stdout ?? '');
  return match ? Number(match[1]) : null;
}

export function controlContainerImage(name = CONTROL_CONTAINER_NAME): string | null {
  const result = spawnSync('docker', ['inspect', '-f', '{{.Config.Image}}', name], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (result.error || result.status !== 0) return null;
  return (result.stdout ?? '').trim() || null;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Whether `apiUrl` reaches the default container: a loopback host on the default port. */
function isDefaultControlUrl(apiUrl: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(apiUrl).hostname;
  } catch {
    return false;
  }
  return (
    LOOPBACK_HOSTS.has(hostname) &&
    parseControlHostPort(apiUrl) === parseControlHostPort(DEFAULT_CONTROL_API_URL)
  );
}

/**
 * What to do with the default container when its image is not the CLI's:
 * `upgrade` recreates it on the CLI's image, `newer` means it already runs a
 * newer release than this CLI (another, newer CLI on the machine started it),
 * `keep` covers everything else. Upgrades only ever move forward.
 */
export type ControlImageUpgradeDecision = 'upgrade' | 'newer' | 'keep';

/** Tag of a default-repository image ref, or null for any other image. */
function defaultImageTag(ref: string): string | null {
  const prefix = `${DEFAULT_CONTROL_IMAGE}:`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
}

export function decideControlImageUpgrade(
  running: string,
  expected: string,
  env: NodeJS.ProcessEnv = process.env,
): ControlImageUpgradeDecision {
  // Disabled: this CLI must not touch a container another install runs.
  if (env.HAR_CONTROL_DISABLED === 'true') return 'keep';
  if (env.HAR_CONTROL_IMAGE || env.HAR_CONTROL_IMAGE_TAG) return 'keep';
  // The CLI talks to another Mission Control: the default container is not its
  // own, and recreating it would publish it on that other instance's port.
  if (env.HAR_CONTROL_API_URL && !isDefaultControlUrl(env.HAR_CONTROL_API_URL)) return 'keep';
  if (running === expected) return 'keep';
  const runningTag = defaultImageTag(running);
  const expectedTag = defaultImageTag(expected);
  if (runningTag === null || expectedTag === null) return 'keep';
  // Only released (semver) tags are compared; a custom tag is left alone.
  const order = compareSemverPrecedence(runningTag, expectedTag);
  if (order === null || order === 0) return 'keep';
  return order < 0 ? 'upgrade' : 'newer';
}

/** Only an older released default image is replaced; overrides, custom tags and newer images are left alone. */
export function shouldUpgradeControlImage(
  running: string,
  expected: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return decideControlImageUpgrade(running, expected, env) === 'upgrade';
}

/** One line for a container that runs a newer release than this CLI. */
export function newerControlImageHint(running: string, expected: string): string {
  const runningTag = defaultImageTag(running) ?? running;
  const cliTag = defaultImageTag(expected) ?? expected;
  return `Mission Control runs ${runningTag}, newer than this CLI (${cliTag}); left as is. Upgrade the CLI: npm install -g @osfactory/har@${runningTag}`;
}

/**
 * The container outlives CLI upgrades (`--restart unless-stopped`), so
 * recreate it on the CLI's image, but only when that image is newer. A
 * container on a newer release is left running (`newer`), and with
 * `HAR_CONTROL_DISABLED=true` nothing is inspected or touched.
 */
export async function upgradeStaleMissionControl(): Promise<
  | { upgraded: false; newer?: { running: string; expected: string } }
  | { upgraded: true; from: string; to: string; code: number }
> {
  if (!isControlEnabled()) return { upgraded: false };
  const running = controlContainerImage();
  if (!running) return { upgraded: false };
  const expected = getControlImageRef();
  const decision = decideControlImageUpgrade(running, expected);
  if (decision === 'newer') return { upgraded: false, newer: { running, expected } };
  if (decision !== 'upgrade') return { upgraded: false };
  const { code, apiUrl } = await startMissionControl({ detach: true, quiet: true });
  if (code === 0) {
    await waitForControlApi(apiUrl);
  }
  return { upgraded: true, from: running, to: expected, code };
}

export async function syncReposAfterControlStart(cwd?: string): Promise<{
  synced: number;
  failed: number;
  apiReady: boolean;
}> {
  if (!isControlEnabled()) {
    return { synced: 0, failed: 0, apiReady: false };
  }

  const apiUrl = getControlApiUrl();
  const apiReady = await waitForControlApi(apiUrl);
  if (!apiReady) {
    return { synced: 0, failed: 0, apiReady: false };
  }

  const { synced, failed } = await syncAllKnownReposWithControl({ apiUrl, cwd });
  return { synced, failed, apiReady: true };
}

export async function startControlAndSync(options?: {
  detach?: boolean;
  build?: boolean;
  cwd?: string;
}): Promise<{
  code: number;
  apiUrl: string;
  imageRef: string;
  synced: number;
  failed: number;
  apiReady: boolean;
  otlpGrpc?: ControlOtlpGrpcPlan;
}> {
  const { code, apiUrl, imageRef, otlpGrpc } = await startMissionControl({
    detach: options?.detach,
    build: options?.build,
  });
  if (code !== 0) {
    return { code, apiUrl, imageRef, synced: 0, failed: 0, apiReady: false, otlpGrpc };
  }

  const { synced, failed, apiReady } = await syncReposAfterControlStart(options?.cwd ?? process.cwd());
  return { code, apiUrl, imageRef, synced, failed, apiReady, otlpGrpc };
}
