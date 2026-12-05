import { assertCatalogCommandAllowed } from '../policy.js';
import { legacyPtslCoverage } from './ptsl-legacy-coverage.js';
import { findNativeAction } from './ptsl-native-actions.js';

export function getPtslCoverage(name: string, id: number): { tool: string; action?: string } | { blocked: string } | undefined {
  try { assertCatalogCommandAllowed(name, id); }
  catch (error) { return { blocked: error instanceof Error ? error.message : String(error) }; }
  const route = findNativeAction(name);
  if (route) return route.id === id ? { tool: route.tool, action: route.action } : undefined;
  const tool = Object.hasOwn(legacyPtslCoverage, name) ? legacyPtslCoverage[name] : undefined;
  return tool ? { tool } : undefined;
}
