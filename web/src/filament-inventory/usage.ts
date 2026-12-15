import { appUrl } from '../app-url';
import { jsonWrite, serviceJson } from '../persist/service';
import { acceptInventory, loadInventory } from './store';
import { validId } from './model';

export interface UsageRequest { operationId: string; expectedRevision: number; spoolId: string; kind: 'usage' | 'correction'; grams: number; note: string }
export interface UsageChange { spoolId: string; name: string; beforeGrams: number; afterGrams: number; requestedGrams?: number; shortfallGrams?: number }
export interface UsageRecord { id: string; kind: string; note: string; at: number; sequence?: number; changes: UsageChange[] }
const path = appUrl('/api/filament-inventory/usage'), key = 'pancake.spools.pending-usage';
const pending = new Map<string, UsageRequest>();
try {
  const data: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
  if (Array.isArray(data)) for (const row of data) if (row && validId(row.operationId) && validId(row.spoolId) && Number.isSafeInteger(row.expectedRevision) && row.expectedRevision >= 0 && ['usage', 'correction'].includes(row.kind) && Number.isFinite(row.grams) && row.grams >= 0 && typeof row.note === 'string') pending.set(row.spoolId, row);
} catch { }
const persist = () => { try { sessionStorage.setItem(key, JSON.stringify([...pending.values()])); } catch { } };
export const pendingUsage = (spoolId: string) => pending.get(spoolId) ?? null;
export const staleUsage = (code: string | undefined) => code === 'revision_conflict' || code === 'inventory_spool_missing';
export const rejectedUsage = (code: string | undefined) => !!code && (staleUsage(code) || ['invalid_spool_usage', 'remaining_exceeds_capacity', 'spool_usage_conflict'].includes(code));
export function forgetUsage(spoolId: string) { pending.delete(spoolId); persist(); }
export const usageHistory = (spoolId: string) => serviceJson<UsageRecord[]>(`${path}?spoolId=${encodeURIComponent(spoolId)}`);
export async function recordUsage(request: UsageRequest) {
  pending.set(request.spoolId, structuredClone(request));
  persist();
  let result: { usage: UsageRecord; revision: number; document: unknown } | null;
  try {
    result = await serviceJson<{ usage: UsageRecord; revision: number; document: unknown }>(path, jsonWrite('POST', request), false, 'inventory');
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (rejectedUsage(code)) forgetUsage(request.spoolId);
    if (staleUsage(code)) void loadInventory();
    throw error;
  }
  if (result?.usage?.id !== request.operationId) throw new Error('The server did not confirm this adjustment. Retry the same operation.');
  forgetUsage(request.spoolId);
  try { acceptInventory(result); } catch { void loadInventory(); }
  return result.usage;
}
