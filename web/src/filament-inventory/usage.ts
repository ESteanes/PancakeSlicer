import { appUrl } from '../app-url';
import { jsonWrite, serviceJson } from '../persist/service';
import { acceptInventory } from './store';
import { validId } from './model';

export interface UsageRequest { operationId: string; expectedRevision: number; spoolId: string; kind: 'usage' | 'correction'; grams: number; note: string }
export interface UsageRecord { id: string; kind: string; note: string; at: number; changes: { spoolId: string; name: string; beforeGrams: number; afterGrams: number }[] }
const path = appUrl('/api/filament-inventory/usage'), key = 'pancake.spools.pending-usage';
const pending = new Map<string, UsageRequest>();
try {
  const data: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
  if (Array.isArray(data)) for (const row of data) if (row && validId(row.operationId) && validId(row.spoolId) && Number.isSafeInteger(row.expectedRevision) && row.expectedRevision >= 0 && ['usage', 'correction'].includes(row.kind) && Number.isFinite(row.grams) && row.grams >= 0 && typeof row.note === 'string') pending.set(row.spoolId, row);
} catch { }
const persist = () => sessionStorage.setItem(key, JSON.stringify([...pending.values()]));
export const pendingUsage = (spoolId: string) => pending.get(spoolId) ?? null;
export const rejectedUsage = (code: string | undefined) => !!code && ['revision_conflict', 'invalid_spool_usage', 'inventory_spool_missing', 'insufficient_filament', 'spool_usage_conflict'].includes(code);
export function forgetUsage(spoolId: string) { pending.delete(spoolId); try { persist(); } catch { } }
export const usageHistory = (spoolId: string) => serviceJson<UsageRecord[]>(`${path}?spoolId=${encodeURIComponent(spoolId)}`);
export async function recordUsage(request: UsageRequest) {
  pending.set(request.spoolId, structuredClone(request));
  persist();
  const result = await serviceJson<{ usage: UsageRecord; revision: number; document: unknown }>(path, jsonWrite('POST', request));
  if (result?.usage?.id !== request.operationId) throw new Error('The server did not confirm this adjustment. Retry the same operation.');
  acceptInventory(result);
  forgetUsage(request.spoolId);
  return result.usage;
}
