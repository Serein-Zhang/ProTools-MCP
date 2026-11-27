import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
const [name = 'get_session_info', argText = '{}'] = process.argv.slice(2);
const args: unknown = JSON.parse(argText);
if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('Arguments must be a JSON object');
// The SDK inherits only basic OS variables. Forward our supported configuration
// explicitly, preserving an empty permissions override instead of re-enabling
// permissions from .env.local. Do not forward unrelated credentials or options.
const configurationKeys = [
  'PT_MCP_PERMISSIONS', 'PT_MCP_EXPECTED_SESSION_PATH', 'PTSL_SERVER_ADDRESS',
  'PTSL_TIMEOUT_MS', 'PTSL_VERSION', 'PTSL_PROTO_PATH', 'PTSL_CATALOG_PATH',
] as const;
const environment = Object.fromEntries(configurationKeys.flatMap(key =>
  process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
const client = new Client({ name: 'protools-mcp-control-local-cli', version: '0.1.0' });
const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('./launch.mjs', import.meta.url))],
  env: environment, stderr: 'inherit' });
try {
  await client.connect(transport);
  const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
  console.log(JSON.stringify(result.structuredContent ?? result.content, null, 2));
  if (result.isError) process.exitCode = 1;
} finally {
  await client.close();
  await transport.close();
}
