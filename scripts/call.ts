import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
const [name = 'get_session_info', argText = '{}'] = process.argv.slice(2);
const args: unknown = JSON.parse(argText);
if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('Arguments must be a JSON object');
const fields = args as Record<string, unknown>;
const boundedInt = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;

// Allow time for the tool's declared wait and the PTSL checks around it.
function requestTimeoutMs(): number | undefined {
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
  const result = await client.callTool({ name, arguments: fields }, undefined, { timeout: requestTimeoutMs() });
  const payload = result.structuredContent;
  console.log(JSON.stringify(payload ?? result.content, null, 2));
  if (result.isError || (payload && typeof payload === 'object' && 'ok' in payload && payload.ok === false)) process.exitCode = 1;
} finally {
  await client.close();
  await transport.close();
}
