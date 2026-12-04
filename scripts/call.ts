import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
const [name = 'get_session_info', argText = '{}'] = process.argv.slice(2);
const sessionMode = name === '--session';
const oneShotArgs = sessionMode ? undefined : objectArgs(JSON.parse(argText));

function objectArgs(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Arguments must be a JSON object');
  return value as Record<string, unknown>;
}

const boundedInt = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;

// Allow time for the tool's declared wait and the PTSL checks around it.
function requestTimeoutMs(name: string, fields: Record<string, unknown>): number | undefined {
  let seconds = 0;
  if (name === 'session_command' && fields.action === 'open') seconds = boundedInt(fields.wait_seconds, 10, 14400) ?? 600;
  if (name === 'media_command') {
    const bounce = fields.action === 'export_mix' || fields.action === 'bounce_track';
    seconds = boundedInt(fields.wait_seconds, 10, 14400) ?? (bounce ? 3600 : 0);
  }
  if (name === 'hui_write_fader_ramp' && Array.isArray(fields.points)) {
    seconds = (boundedInt(fields.points.at(-1)?.ms, 0, 600_000) ?? 0) / 1000;
  }
  if (name === 'qc_audio_files') {
    const files = boundedInt(fields.max_files, 1, 500) ?? 200;
    seconds = files * (fields.analysis === 'metadata' ? 30 : 1830);
  }
  return seconds ? (seconds + 300) * 1000 : undefined;
}

// The SDK inherits only basic OS variables. Forward our supported configuration
// explicitly, preserving an empty permissions override instead of re-enabling
// permissions from .env.local. Do not forward unrelated credentials or options.
const configurationKeys = [
  'PT_MCP_PERMISSIONS', 'PT_MCP_EXPECTED_SESSION_PATH', 'PTSL_SERVER_ADDRESS',
  'PTSL_TIMEOUT_MS', 'PTSL_VERSION', 'PTSL_PROTO_PATH', 'PTSL_CATALOG_PATH',
  'PT_MCP_UI_BRIDGE', 'PT_MCP_UI_LAUNCHER', 'PT_MCP_FFMPEG', 'PT_MCP_FFPROBE',
] as const;
const environment = Object.fromEntries(configurationKeys.flatMap(key =>
  process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
const client = new Client({ name: 'protools-mcp-control-local-cli', version: '0.1.0' });
const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('./launch.mjs', import.meta.url))],
  env: environment, stderr: 'inherit' });
try {
  await client.connect(transport);
  if (oneShotArgs) {
    const result = await invoke(name, oneShotArgs);
    console.log(JSON.stringify(result.payload, null, 2));
    if (result.isError) process.exitCode = 1;
  } else {
    // One CLI and one registration for subscription, triggering edit, poll, and cleanup.
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of lines) {
      let tool: string | undefined;
      try {
        const request = objectArgs(JSON.parse(line));
        if (typeof request.name !== 'string' || !request.name) throw new Error('A nonempty tool name is required');
        tool = request.name;
        const result = await invoke(tool, objectArgs(request.arguments ?? {}));
        console.log(JSON.stringify({ name: tool, ...result }));
      } catch (error) {
        console.log(JSON.stringify({ name: tool, isError: true,
          payload: { error: error instanceof Error ? error.message : String(error) } }));
      }
    }
  }
} finally {
  await client.close();
  await transport.close();
}

async function invoke(name: string, fields: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: fields }, undefined, { timeout: requestTimeoutMs(name, fields) });
  const payload = result.structuredContent ?? result.content;
  const isError = result.isError === true || (payload && typeof payload === 'object' && 'ok' in payload && payload.ok === false);
  return { payload, isError: Boolean(isError) };
}
