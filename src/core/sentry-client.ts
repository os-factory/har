import * as os from 'os';
import * as path from 'path';
import {
  Client,
  type ClientOptions,
  type ErrorEvent,
  type Event,
  type EventHint,
  type ParameterizedString,
  type SeverityLevel,
  type StackLineParser,
  type StackParser,
  type TransportMakeRequestResponse,
  type TransportRequest,
  type BaseTransportOptions,
  captureException,
  createStackParser,
  createTransport,
  dedupeIntegration,
  eventFiltersIntegration,
  eventFromMessage,
  eventFromUnknownInput,
  flush,
  functionToStringIntegration,
  initAndBind,
  linkedErrorsIntegration,
  resolvedSyncPromise,
  setTags,
  setUser,
} from '@sentry/core';

/**
 * A minimal Sentry client for Node built on @sentry/core alone. `@sentry/node` would add ~65 MB
 * to every `npm i -g @osfactory/har` (OpenTelemetry, bundler plugins, native parsers and the
 * Sentry CLI binary) for what HAR needs: capture an error, send it, flush. @sentry/core is a
 * dev dependency bundled into dist/, and this module is only loaded on the failure path.
 */

/** `    at fn (file:line:col)` / `    at file:line:col` / `    at async fn (file:line:col)` */
const V8_FRAME = /^\s*at (?:(?:async )?(.+?) \((.+?):(\d+):(\d+)\)|(?:async )?(.+?):(\d+):(\d+))$/;

export const nodeStackLineParser: StackLineParser = [
  50,
  (line: string) => {
    const match = V8_FRAME.exec(line);
    if (!match) return undefined;
    const [, fn, file, lineNo, colNo, bareFile, bareLine, bareCol] = match;
    const filename = (file ?? bareFile ?? '').replace(/^file:\/\//, '');
    return {
      filename,
      abs_path: filename,
      // Grouping key independent of where HAR is installed (`index` for dist/index.js).
      module: path.basename(filename, path.extname(filename)),
      function: fn ?? '?',
      lineno: Number(lineNo ?? bareLine),
      colno: Number(colNo ?? bareCol),
      in_app: !filename.startsWith('node:') && !filename.includes('/node_modules/'),
    };
  },
];

const stackParser: StackParser = createStackParser(nodeStackLineParser);

type HarClientOptions = ClientOptions<BaseTransportOptions>;

class HarSentryClient extends Client<HarClientOptions> {
  public constructor(options: HarClientOptions) {
    super(options);
  }

  public eventFromException(exception: unknown, hint?: EventHint): PromiseLike<Event> {
    return resolvedSyncPromise(eventFromUnknownInput(this, stackParser, exception, hint));
  }

  public eventFromMessage(
    message: ParameterizedString,
    level: SeverityLevel = 'info',
    hint?: EventHint,
  ): PromiseLike<Event> {
    return resolvedSyncPromise(eventFromMessage(stackParser, message, level, hint));
  }
}

function makeFetchTransport(options: BaseTransportOptions) {
  return createTransport(options, async (request: TransportRequest): Promise<TransportMakeRequestResponse> => {
    const response = await fetch(options.url, {
      method: 'POST',
      body: request.body,
      headers: { 'content-type': 'application/x-sentry-envelope' },
    });
    return {
      statusCode: response.status,
      headers: {
        'x-sentry-rate-limits': response.headers.get('x-sentry-rate-limits'),
        'retry-after': response.headers.get('retry-after'),
      },
    };
  });
}

export interface HarSentryInit {
  dsn: string;
  release: string;
  environment: string;
  userId: string;
  tags: Record<string, string>;
  beforeSend: (event: ErrorEvent) => ErrorEvent | null;
}

export function initHarSentry(init: HarSentryInit): void {
  initAndBind(HarSentryClient, {
    dsn: init.dsn,
    release: init.release,
    environment: init.environment,
    stackParser,
    transport: makeFetchTransport,
    integrations: [
      eventFiltersIntegration(),
      functionToStringIntegration(),
      linkedErrorsIntegration(),
      dedupeIntegration(),
    ],
    beforeSend: (event: ErrorEvent, _hint: EventHint) =>
      init.beforeSend({
        ...event,
        contexts: {
          ...event.contexts,
          os: { name: os.type(), version: os.release() },
          runtime: { name: 'node', version: process.version },
          device: { arch: os.arch() },
        },
        platform: 'node',
      }),
  });
  setUser({ id: init.userId });
  setTags(init.tags);
}

export { captureException, flush };
