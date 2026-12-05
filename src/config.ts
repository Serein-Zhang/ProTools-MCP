import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { Permission } from './policy.js';
import { parseSecurityLevel, type SecurityLevel } from './security.js';

export const permissionNames = ['navigation', 'markers', 'transport', 'editing', 'tracks', 'mix', 'routing', 'session', 'export', 'recording', 'advanced'] as const satisfies readonly Permission[];
export type { Permission } from './policy.js';
export interface Config {
  address: string;
  timeoutMs: number;
  version: { year: number; minor: number; revision: number };
  protoPath?: string;
  catalogPath?: string;
  permissions: Permission[];
  expectedSessionPath?: string;
  /** 启动时的安全档位与运行时可调到的上限；见 src/security.ts。 */
  securityDefaults?: { level: SecurityLevel; max: SecurityLevel };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const raw = (env.PT_MCP_PERMISSIONS ?? '').trim();
  const permissions = [...new Set(raw ? raw.split(',').map(x => x.trim()) : [])]
    .map(x => z.enum(permissionNames).parse(x));
  const versionText = env.PTSL_VERSION ?? '2026.4.0';
  if (!/^\d{4}\.\d{1,2}\.\d+$/.test(versionText)) throw new Error('PTSL_VERSION must be year.month.revision');
  const [year, minor, revision] = versionText.split('.').map(Number) as [number, number, number];
  if (minor < 1 || minor > 12) throw new Error('PTSL_VERSION month must be 1..12');
  const timeoutMs = z.coerce.number().int().min(100).max(60000).parse(env.PTSL_TIMEOUT_MS ?? 10000);
  const expectedSessionPath = env.PT_MCP_EXPECTED_SESSION_PATH?.trim() || undefined;
  const protoPath = env.PTSL_PROTO_PATH?.trim() || undefined;
  const catalogPath = env.PTSL_CATALOG_PATH?.trim() || undefined;
  for (const [key, value] of Object.entries({ PT_MCP_EXPECTED_SESSION_PATH: expectedSessionPath, PTSL_PROTO_PATH: protoPath, PTSL_CATALOG_PATH: catalogPath })) {
    if (value && !isAbsolute(value)) throw new Error(`${key} must be an absolute path`);
  }
  const security = { level: parseSecurityLevel(env.PT_MCP_SECURITY?.trim() || 'GUARDED'), max: parseSecurityLevel(env.PT_MCP_SECURITY_MAX?.trim() || 'FULL') };
  return { securityDefaults: security, address: env.PTSL_SERVER_ADDRESS ?? '127.0.0.1:31416', timeoutMs, version: { year, minor, revision }, protoPath, catalogPath, permissions, expectedSessionPath };
}
