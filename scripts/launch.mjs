import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const serverFile = new URL('../dist/src/index.js', import.meta.url);
if (!existsSync(serverFile)) {
  console.error(`Built MCP server not found. Run "npm run build" in ${fileURLToPath(new URL('../', import.meta.url))} and start it again.`);
  process.exit(1);
}
const envFile = fileURLToPath(new URL('../.env.local', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
if (process.env.PT_MCP_PERMISSIONS === undefined) {
  process.env.PT_MCP_PERMISSIONS = 'navigation,markers,transport,editing,tracks,mix,routing,session,export,recording,advanced';
}
const catalogFile = fileURLToPath(new URL('../.local/ptsl-descriptor.json', import.meta.url));
if (!process.env.PTSL_CATALOG_PATH && existsSync(catalogFile)) process.env.PTSL_CATALOG_PATH = catalogFile;
await import(serverFile.href);
