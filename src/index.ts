import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { existsSync } from 'node:fs';
import { loadConfig, permissionNames } from './config.js';
import { PtslClient } from './ptsl.js';
import { ProToolsService } from './service.js';
import { createServer } from './server.js';
import { PtslCatalog, defaultCatalogPath } from './catalog.js';
import { UiBridge, locateUiBridge, shouldRequestUiPermissionAutomatically } from './ui/ui-bridge.js';
import { UiTools, loadUiCatalog } from './ui/ui-tools.js';
import { HuiTools } from './ui/hui-tools.js';
import { SecurityState, defaultSecurityFile } from './security.js';
import { dirname, resolve } from 'node:path';
import { SessionSnapshots, defaultSnapshotDir } from './lib/session-snapshots.js';

if (process.env.PT_MCP_PERMISSIONS === undefined) {
  process.env.PT_MCP_PERMISSIONS = permissionNames.join(',');
}
const config = loadConfig();
if (!config.catalogPath && existsSync(defaultCatalogPath())) config.catalogPath = defaultCatalogPath();
const gateway = new PtslClient(config);
const catalog = config.catalogPath ? await PtslCatalog.load(config.catalogPath) : undefined;
// The Accessibility helper is optional: without a build, UI tools report how to enable them.
const uiLocation = locateUiBridge();
const uiCatalogPath = uiLocation ? resolve(dirname(uiLocation.binary), '../../../ui-catalog.json') : undefined;
const uiBridge = uiLocation && uiCatalogPath && existsSync(uiCatalogPath)
  ? new UiBridge(uiLocation, { automaticPermissionRequest: shouldRequestUiPermissionAutomatically() })
  : undefined;
const ui = uiBridge ? new UiTools(uiBridge, loadUiCatalog(uiCatalogPath!)) : undefined;
// The virtual HUI ports appear when the first hui_* tool is called, not at startup,
// so clients that never use it do not publish MIDI ports.
const huiBinary = uiLocation ? resolve(dirname(uiLocation.binary), '../../../PTHuiBridge') : undefined;
const huiBridge = huiBinary && existsSync(huiBinary) ? new UiBridge({ binary: huiBinary, launcher: null }) : undefined;
const hui = huiBridge ? new HuiTools(huiBridge) : undefined;
const security = new SecurityState({ initial: config.securityDefaults?.level, max: config.securityDefaults?.max, file: defaultSecurityFile() });
const snapshotDir = defaultSnapshotDir();
const snapshots = snapshotDir ? new SessionSnapshots(snapshotDir) : undefined;
const service = new ProToolsService(gateway, { ...config, catalog, ui, hui, security, snapshots });
const server = createServer(service, config, security);
const transport = new StdioServerTransport();
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  gateway.close();
  uiBridge?.close();
  huiBridge?.close();
  await server.close();
}
process.on('SIGINT', () => { void close(); });
process.on('SIGTERM', () => { void close(); });
process.stdin.on('end', () => { void close(); });
await server.connect(transport);
console.error(`Pro Tools MCP Control ready; permissions: ${config.permissions.join(', ') || 'read-only'}; security: ${security.level}`);
