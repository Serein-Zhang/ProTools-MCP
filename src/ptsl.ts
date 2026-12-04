import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { COMMANDS, type CommandName } from './commands.js';
import { assertCatalogCommandAllowed, assertQuitProToolsBlocked } from './policy.js';

type JsonObject = Record<string, unknown>;

export interface PtslResult {
  body: JsonObject;
  header: JsonObject;
  warnings: unknown[];
}

export interface PtslGateway {
  request(command: CommandName, body?: JsonObject): Promise<PtslResult>;
  requestKnownCommand?(command: { id: number; name: string; effect: string }, body?: JsonObject, options?: { timeoutMs?: number }): Promise<PtslResult>;
  requestKnownCommandStream?(command: { id: number; name: string; effect: string }, body?: JsonObject, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PtslResult>;
  close(): void;
}

export interface PtslClientOptions {
  address?: string;
  protoPath?: string;
  timeoutMs?: number;
  version?: { year: number; minor: number; revision: number };
}

interface Connection {
  client: grpc.Client;
  sessionId: string;
  registration?: Promise<void>;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function loopbackAddress(address: string): string {
  const match = /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]):(\d+)$/.exec(address);
  if (!match) throw new Error('PTSL address must be loopback host:port (127.0.0.1, localhost, or [::1]).');
  const host = match[1]!;
  const port = Number(match[2]);
  if ((host.startsWith('127.') && host.split('.').some((part) => Number(part) > 255)) ||
      !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PTSL address has an invalid loopback address or port.');
  }
  // Avoid relying on the machine's DNS/hosts configuration for localhost.
  return `${host === 'localhost' ? '127.0.0.1' : host}:${port}`;
}

function parseJsonObject(value: unknown, field: string): JsonObject {
  if (value === undefined || value === '') return {};
  if (typeof value !== 'string') throw new Error(`PTSL ${field} is not a JSON string.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`PTSL ${field} contains malformed JSON.`);
  }
  if (!isObject(parsed)) throw new Error(`PTSL ${field} must contain a JSON object.`);
  return parsed;
}

/** Decode both wire integer statuses and official SDK enum aliases. */
export function normalizeTaskStatus(status: unknown): number | undefined {
  if (typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 7) return status;
  if (typeof status !== 'string') return undefined;
  if (/^[0-7]$/.test(status)) return Number(status);
  const name = status.toLowerCase().replace(/[^a-z]/g, '').replace(/^(?:taskstatus|tstatus)/, '');
  const names = ['queued', 'pending', 'inprogress', 'completed', 'failed', 'waitingforuserinput',
    'completedwithbadresponse', 'failedwithbaderrorresponse'];
  const index = names.indexOf(name);
  return index < 0 ? undefined : index;
}

function commandErrorSummary(error: unknown): string {
  if (!isObject(error)) return 'invalid command error';
  const message = error.command_error_message ?? error.message;
  const type = error.command_error_type ?? error.type;
  return [type, message].filter((part) => typeof part === 'string' || typeof part === 'number').join(': ') ||
    'unspecified command error';
}

export type PtslOutcome = 'pending' | 'waiting_for_user_input' | 'failed' | 'unknown';

export interface PtslCommandErrorContext {
  command: string;
  outcome: PtslOutcome;
  header?: JsonObject;
  body?: JsonObject;
  warnings?: unknown[];
  commandErrors?: unknown[];
  registrationRequired?: boolean;
}

/** Non-completed operations remain errors to callers that require a completed write. */
export class PtslCommandError extends Error {
  readonly command: string;
  readonly outcome: PtslOutcome;
  readonly header: JsonObject;
  readonly body: JsonObject | undefined;
  readonly warnings: unknown[];
  readonly commandErrors: unknown[];
  readonly registrationRequired: boolean;

  constructor(message: string, context: PtslCommandErrorContext, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PtslCommandError';
    this.command = context.command;
    this.outcome = context.outcome;
    this.header = context.header ?? {};
    this.body = context.body;
    this.warnings = context.warnings ?? [];
    this.commandErrors = context.commandErrors ?? [];
    this.registrationRequired = context.registrationRequired ?? false;
  }

  get taskId(): string | undefined {
    return typeof this.header.task_id === 'string' && this.header.task_id ? this.header.task_id : undefined;
  }
}

/** Structured MCP error detail; undefined means the error did not originate from PTSL. */
export function ptslErrorDetails(error: unknown): JsonObject | undefined {
  if (!(error instanceof PtslCommandError)) return undefined;
  const taskAdvice = error.taskId ? 'Query this task_id with GetTaskStatus' : 'No task_id was returned; inspect Pro Tools';
  const advice = error.outcome === 'pending'
    ? `The operation is not complete. ${taskAdvice}; do not resubmit the original command.`
    : error.outcome === 'waiting_for_user_input'
      ? `Inspect Pro Tools for required user input. ${taskAdvice}; do not resubmit the original command.`
      : 'Inspect Pro Tools and query task_id if available before deciding whether a new command is appropriate. The original command was not retried.';
  const rejection = ptslReadRejection(error, error.command.replace(/^CId_/, ''));
  return {
    type: 'ptsl_command_error', command: error.command, outcome: error.outcome,
    task_id: error.taskId ?? null, status: error.header.status ?? null, progress: error.header.progress ?? null,
    header: error.header, body: error.body ?? null, warnings: error.warnings, errors: error.commandErrors,
    ...(rejection === 'private_api_not_enabled' ? { error_code: rejection, authorization: ptslPrivateApiAuthorization } : {}),
    retry_advice: advice,
  };
}

export const ptslPrivateApiAuthorization = Object.freeze({
  contact: 'audiosdk@avid.com',
  sdk_url: 'https://developer.avid.com/scripting/',
  instructions: 'Ask Avid about Private API eligibility, required licenses or certificates, and official enablement for the relevant commands and your Pro Tools/PTSL versions. A public SDK download alone does not grant Private API access.',
});

/** Classify native read rejection, never transport errors or an unrelated command. */
export function ptslReadRejection(error: unknown, command: string): 'private_api_not_enabled' | 'unsupported_command' | undefined {
  if (!(error instanceof PtslCommandError) || error.outcome !== 'failed' || error.command.replace(/^CId_/, '') !== command) return;
  let unsupported = false;
  for (const detail of error.commandErrors) {
    if (!isObject(detail)) continue;
    const type = detail.command_error_type ?? detail.type;
    const message = detail.command_error_message ?? detail.message;
    if ((type === 135 || type === 'CEType_PT_CannotBeDone' || type === 'PT_CannotBeDone') &&
        typeof message === 'string' && /^Private API has not been enabled in this session\.?$/i.test(message.trim())) {
      return 'private_api_not_enabled';
    }
    if (type === 133 || type === 'CEType_PT_UnsupportedCommand' || type === 'PT_UnsupportedCommand') unsupported = true;
  }
  if (unsupported) return 'unsupported_command';
}

function requiresRegistration(error: unknown): boolean {
  if (!isObject(error)) return false;
  const message = error.command_error_message ?? error.message;
  // Observed PTSL rejection after its connection registry is lost. A missing
  // open Pro Tools document is unrelated, so do not match generic "session"
  // failures or guess undocumented numeric command-error enum values.
  return typeof message === 'string' && /\buse\s+(?:the\s+)?RegisterConnection\s+command\s+first\b/i.test(message);
}

function decodeResponse(response: unknown, command: string, changesState: boolean, streamCommandId?: number): PtslResult {
  const header = isObject(response) && isObject(response.header) ? response.header : {};
  // Proto3 omits the zero (Queued) enum value on a valid initial stream frame.
  const queued = streamCommandId !== undefined && header.command === streamCommandId && header.status === undefined
    && typeof header.task_id === 'string' && header.task_id.length > 0;
  const status = queued ? 0 : normalizeTaskStatus(header.status);
  const problems: string[] = [];
  if (!isObject(response) || !isObject(response.header)) problems.push('missing response header');
  let body: JsonObject | undefined;
  let errorBody: JsonObject = {};
  if (isObject(response)) {
    try { body = parseJsonObject(response.json_response_body ?? response.response_body_json, 'response body'); }
    catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
    try { errorBody = parseJsonObject(response.json_response_error ?? response.response_error_json, 'error response'); }
    catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
  }
  const errors: unknown[] = [];
  if (Object.keys(errorBody).length) {
    if (!Array.isArray(errorBody.errors)) problems.push('unrecognized command error response');
    else errors.push(...errorBody.errors);
  }
  const warnings = errors.filter((error) => isObject(error) && error.is_warning === true);
  const failures = errors.filter((error) => !isObject(error) || error.is_warning !== true);
  if (status === 3 && problems.length === 0 && failures.length === 0) return { header, body: body!, warnings };
  // A malformed response or the SDK's bad-response terminal states do not establish
  // whether a write happened. Preserve every decodable part and its task handle.
  const outcome: PtslOutcome = problems.length || status === undefined || status === 6 || status === 7 ? 'unknown'
    : status <= 2 ? 'pending' : status === 5 ? 'waiting_for_user_input' : 'failed';
  const detail = [...problems, ...failures.map(commandErrorSummary)].join('; ');
  const uncertainty = outcome === 'unknown' && changesState ? ' Operation result is unknown; inspect Pro Tools before any retry.' : '';
  throw new PtslCommandError(
    `PTSL ${command} ${outcome.replaceAll('_', ' ')} (status ${String(header.status)})${detail ? `: ${detail}` : '.'}${uncertainty}`,
    { command, outcome, header, body, warnings, commandErrors: failures,
      registrationRequired: failures.some(requiresRegistration) },
  );
}

/** Local PTSL transport. A failed call is never replayed automatically. */
export class PtslClient implements PtslGateway {
  private readonly address: string;
  private readonly timeoutMs: number;
  private readonly version: NonNullable<PtslClientOptions['version']>;
  private readonly method: grpc.MethodDefinition<JsonObject, JsonObject>;
  private readonly streamMethod?: grpc.MethodDefinition<JsonObject, JsonObject>;
  private connection: Connection | undefined;
  private closed = false;

  constructor(options: PtslClientOptions = {}) {
    this.address = loopbackAddress(options.address ?? '127.0.0.1:31416');
    this.timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 2_147_483_647) {
      throw new Error('PTSL timeoutMs must be a positive integer no greater than 2147483647.');
    }
    this.version = options.version ?? { year: 2026, minor: 4, revision: 0 };
    if (!Number.isInteger(this.version.year) || this.version.year < 1 ||
        !Number.isInteger(this.version.minor) || this.version.minor < 0 ||
        !Number.isInteger(this.version.revision) || this.version.revision < 0) {
      throw new Error('PTSL protocol version must contain an integer year, minor, and revision.');
    }
    // Source and built modules each have a sibling protocol.proto.
    const protoPath = options.protoPath ?? fileURLToPath(new URL('./protocol.proto', import.meta.url));
    const definition = loadSync(protoPath, { keepCase: true, longs: String, enums: String, defaults: false });
    const service = definition['ptsl.PTSL'] as grpc.ServiceDefinition | undefined;
    const method = service?.SendGrpcRequest;
    if (!method || method.path !== '/ptsl.PTSL/SendGrpcRequest' || method.requestStream || method.responseStream) {
      throw new Error('PTSL proto must define unary ptsl.PTSL.SendGrpcRequest.');
    }
    this.method = method as grpc.MethodDefinition<JsonObject, JsonObject>;
    const stream = service?.SendGrpcStreamingRequest;
    if (stream && stream.path === '/ptsl.PTSL/SendGrpcStreamingRequest' && !stream.requestStream && stream.responseStream) {
      this.streamMethod = stream as grpc.MethodDefinition<JsonObject, JsonObject>;
    }
  }

  async request(command: CommandName, body: JsonObject = {}): Promise<PtslResult> {
    if (!Object.hasOwn(COMMANDS, command)) throw new Error(`PTSL command is not allowed: ${String(command)}`);
    assertQuitProToolsBlocked(command, COMMANDS[command].id);
    if (!isObject(body)) throw new Error('PTSL command body must be an object.');
    const connection = await this.connect();
    return this.invoke(connection, COMMANDS[command].id, command, body, COMMANDS[command].effect !== 'read');
  }

  /** Internal bridge: the service must resolve, validate, and authorize a catalog command first. */
  async requestKnownCommand(command: { id: number; name: string; effect: string }, body: JsonObject = {}, options: { timeoutMs?: number } = {}): Promise<PtslResult> {
    if (!Number.isInteger(command.id) || command.id < 0 || command.id > 2_147_483_647 ||
        !/^[A-Za-z][A-Za-z0-9_]*$/.test(command.name) || typeof command.effect !== 'string' || !command.effect) {
      throw new Error('Invalid catalog command descriptor.');
    }
    assertCatalogCommandAllowed(command.name, command.id);
    if (!isObject(body)) throw new Error('PTSL command body must be an object.');
    const connection = await this.connect();
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error('PTSL timeoutMs must be a positive integer no greater than 2147483647.');
    return this.invoke(connection, command.id, command.name, body, command.effect !== 'read', timeoutMs);
  }

  /** Return one terminal frame; never replay or close the shared connection on local stream cancellation. */
  async requestKnownCommandStream(
    command: { id: number; name: string; effect: string }, body: JsonObject = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<PtslResult> {
    if (!Number.isInteger(command.id) || command.id < 0 || command.id > 2_147_483_647 ||
        !/^[A-Za-z][A-Za-z0-9_]*$/.test(command.name) || typeof command.effect !== 'string' || !command.effect) {
      throw new Error('Invalid catalog command descriptor.');
    }
    assertCatalogCommandAllowed(command.name, command.id);
    if (!isObject(body)) throw new Error('PTSL command body must be an object.');
    const method = this.streamMethod;
    if (!method) throw new Error('PTSL proto does not define server-streaming ptsl.PTSL.SendGrpcStreamingRequest.');
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error('PTSL timeoutMs must be a positive integer no greater than 2147483647.');
    const json = JSON.stringify(body);
    options.signal?.throwIfAborted();
    const connection = await this.connect();
    options.signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const call = connection.client.makeServerStreamRequest(method.path, method.requestSerialize, method.responseDeserialize,
        this.envelope(connection, command.id, json), { deadline: startedAt + timeoutMs });
      let settled = false;
      let latestHeader: JsonObject = {};
      const warnings: unknown[] = [];
      const finish = () => {
        if (settled) return false;
        settled = true;
        options.signal?.removeEventListener('abort', abort);
        return true;
      };
      const abort = () => {
        if (!finish()) return;
        call.cancel();
        reject(options.signal?.reason);
      };
      const streamError = (message: string, cause?: unknown) => new PtslCommandError(`PTSL ${command.name}: ${message}.`,
        { command: command.name, outcome: 'unknown', header: latestHeader, warnings }, { cause });
      call.on('error', (error: grpc.ServiceError) => {
        if (!finish()) return;
        if (command.name === 'PollEvents' && error.code === grpc.status.DEADLINE_EXCEEDED) {
          call.cancel();
          resolve({ body: { events: [], timed_out: true, waited_ms: Date.now() - startedAt }, header: latestHeader, warnings });
          return;
        }
        reject(streamError(`gRPC ${error.code}: ${error.details}`, error));
      });
      call.on('end', () => {
        if (finish()) reject(streamError('stream ended without a completed response'));
      });
      call.on('data', (response: JsonObject) => {
        if (settled) return;
        if (isObject(response.header)) latestHeader = response.header;
        try {
          const result = decodeResponse(response, command.name, command.effect !== 'read', command.id);
          if (!finish()) return;
          call.cancel();
          resolve(warnings.length ? { ...result, warnings: [...warnings, ...result.warnings] } : result);
        } catch (error) {
          if (error instanceof PtslCommandError && error.outcome === 'pending' && !error.commandErrors.length) {
            warnings.push(...error.warnings);
            return;
          }
          if (!finish()) return;
          call.cancel();
          if (error instanceof PtslCommandError && error.registrationRequired) this.invalidate(connection);
          reject(error);
        }
      });
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
    });
  }

  close(): void {
    this.closed = true;
    if (this.connection) this.invalidate(this.connection);
  }

  private async connect(): Promise<Connection> {
    if (this.closed) throw new Error('PTSL client is closed.');
    let connection = this.connection;
    if (!connection) {
      connection = {
        client: new grpc.Client(this.address, grpc.credentials.createInsecure(), {
          'grpc.enable_http_proxy': 0,
          'grpc.enable_retries': 0,
          'grpc.max_receive_message_length': 16 * 1024 * 1024,
        }),
        sessionId: '',
      };
      this.connection = connection;
      const current = connection;
      current.registration = this.invoke(current, 70, 'RegisterConnection', {
        company_name: 'Personal', application_name: 'ProToolsMcpControl',
      }, false).then((result) => {
        if (typeof result.body.session_id !== 'string' || !result.body.session_id.trim()) {
          throw new Error('PTSL registration did not return a session_id.');
        }
        current.sessionId = result.body.session_id;
      }).catch((error: unknown) => {
        this.invalidate(current);
        throw error;
      });
    }
    await connection.registration;
    if (this.closed) throw new Error('PTSL client is closed.');
    return connection;
  }

  private invalidate(connection: Connection): void {
    if (this.connection === connection) this.connection = undefined;
    connection.client.close();
  }

  private envelope(connection: Connection, id: number, json: string): JsonObject {
    return {
      header: { command: id, version: this.version.year, version_minor: this.version.minor,
        version_revision: this.version.revision, session_id: connection.sessionId },
      // The minimal envelope and official SDK use different aliases for wire field 2.
      json_request_body: json, request_body_json: json,
    };
  }

  private invoke(connection: Connection, id: number, name: string, body: JsonObject, changesState: boolean, timeoutMs = this.timeoutMs): Promise<PtslResult> {
    // Serialize before creating the call so invalid/circular input sends nothing.
    const jsonBody = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      connection.client.makeUnaryRequest(this.method.path, this.method.requestSerialize, this.method.responseDeserialize,
        this.envelope(connection, id, jsonBody), { deadline: Date.now() + timeoutMs }, (error, response) => {
        if (error) {
          this.invalidate(connection);
          const deadline = error.code === grpc.status.DEADLINE_EXCEEDED;
          const detail = deadline ? 'deadline exceeded' : `gRPC ${error.code}: ${error.details}`;
          const uncertainty = changesState ? ' Operation result is unknown; inspect Pro Tools before any retry.' : '';
          reject(new PtslCommandError(`PTSL ${name}: ${detail}.${uncertainty}`,
            { command: name, outcome: 'unknown' }, { cause: error }));
          return;
        }
        try {
          resolve(decodeResponse(response, name, changesState));
        } catch (error) {
          if (error instanceof PtslCommandError && error.registrationRequired) this.invalidate(connection);
          reject(error);
        }
      });
    });
  }
}
