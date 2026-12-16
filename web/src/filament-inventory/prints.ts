import { appUrl } from '../app-url';
import { jsonWrite, serviceJson } from '../persist/service';
import { acceptInventory, loadInventory } from './store';
import type { PrintRecord, PrintRequest, PrintUsage } from './model';

const path = appUrl('/api/filament-inventory/prints'), key = 'orca.inventory.pending-prints', partialKey = 'orca.inventory.pending-partial-prints';
const pending = new Map<string, PrintRequest>();
const partials = new Map<string, PartialUsage[]>();
try {
  const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
  if (Array.isArray(saved)) for (const request of saved) {
    if (request && typeof request.jobId === 'string' && typeof request.printId === 'string' && typeof request.name === 'string'
      && Number.isSafeInteger(request.expectedRevision) && Array.isArray(request.assignments)
      && request.assignments.every((row: { slot?: number; spoolId?: string }) => row && Number.isInteger(row.slot) && typeof row.spoolId === 'string')) pending.set(request.jobId, request);
  }
} catch { }
try {
  const saved: unknown = JSON.parse(sessionStorage.getItem(partialKey) ?? '{}');
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) for (const [id, usage] of Object.entries(saved)) {
    if (Array.isArray(usage) && usage.every((row: Partial<PartialUsage>) => row && typeof row.spoolId === 'string' && typeof row.grams === 'number' && Number.isFinite(row.grams))) partials.set(id, usage);
  }
} catch { }
const persist = () => sessionStorage.setItem(key, JSON.stringify([...pending.values()]));
const persistPartials = () => sessionStorage.setItem(partialKey, JSON.stringify(Object.fromEntries(partials)));
const accept = (result: unknown) => { try { acceptInventory(result); } catch { void loadInventory(); } };

export const manualPrintKey = (printId: string) => `manual.${printId}`;
export const pendingPrint = (jobId: string) => pending.get(jobId) ?? null;
export function forgetPrint(jobId: string) {
  pending.delete(jobId);
  try { persist(); } catch { }
}
export async function printHistory(jobId: string): Promise<PrintRecord[]> {
  const records = await serviceJson<PrintRecord[]>(`${path}?jobId=${encodeURIComponent(jobId)}`);
  if (!Array.isArray(records)) throw new Error('Print history could not be read.');
  return records;
}
export async function recordPrint(request: PrintRequest): Promise<PrintRecord> {
  pending.set(request.jobId, structuredClone(request));
  try { persist(); } catch { throw new Error('The pending print could not be kept for retry. Free browser storage and try again.'); }
  const result = await serviceJson<{ print: PrintRecord; revision: number; document: unknown }>(path, jsonWrite('POST', request), false, 'inventory');
  if (!result || result.print?.id !== manualPrintKey(request.printId) || result.print.jobId !== request.jobId) throw new Error('The server did not confirm this print. Retry the same recording.');
  accept(result);
  forgetPrint(request.jobId);
  return result.print;
}

export const rejectedPrint = (code: string | undefined) => !!code && ['inventory_print_tracked', 'revision_conflict', 'inventory_spool_missing', 'invalid_inventory_print', 'inventory_slice_unavailable', 'inventory_print_conflict'].includes(code);

export type TrackedState = 'recorded' | 'void' | 'sending' | 'printing' | 'waiting' | 'finished' | 'unaccounted' | 'review';
export interface TrackedPlan { id: string; name: string; printer: string; completed: boolean; error?: string; usage: PrintUsage[] }
export interface TrackedPrint { state: TrackedState; reason?: '' | 'superseded' | 'failed' | 'cancelled' | 'left_history'; revision: number; recorded: boolean; plan?: TrackedPlan; print?: PrintRecord }
export interface BlockingPrint { id: string; name: string; printer: string; state: TrackedState }
export interface PartialUsage { spoolId: string; grams: number }

const trackedPath = (id: string) => appUrl(`/api/printer-sends/${encodeURIComponent(id)}/usage`);
export async function trackedPrint(id: string): Promise<TrackedPrint> {
  const result = await serviceJson<TrackedPrint>(trackedPath(id));
  if (!result || typeof result.state !== 'string' || !Number.isSafeInteger(result.revision) || (result.recorded ? !result.print : !result.plan || !Array.isArray(result.plan.usage))) throw new Error('This print’s spool usage could not be read.');
  return result;
}
export const pendingPartial = (id: string) => partials.get(id) ?? null;
export function forgetPartial(id: string) {
  partials.delete(id);
  try { persistPartials(); } catch { }
}
async function settle(id: string, body: unknown): Promise<PrintRecord> {
  const result = await serviceJson<{ print: PrintRecord; revision: number; document: unknown }>(trackedPath(id), jsonWrite('POST', body), false, 'inventory');
  if (!result || result.print?.id !== id) throw new Error('The server did not confirm this recording. Retry this print’s usage.');
  accept(result);
  return result.print;
}
export function confirmTrackedPrint(id: string): Promise<PrintRecord> {
  return settle(id, { confirmCompleted: true });
}
export async function recordPartialPrint(id: string, usage: PartialUsage[]): Promise<PrintRecord> {
  partials.set(id, structuredClone(usage));
  try { persistPartials(); } catch { throw new Error('The recording could not be kept for retry. Free browser storage and try again.'); }
  const print = await settle(id, { abandon: true, usage });
  forgetPartial(id);
  return print;
}
export const rejectedTracked = (code: string | undefined) => !!code && ['inventory_print_conflict', 'inventory_print_not_started', 'inventory_print_untracked', 'inventory_print_not_complete', 'invalid_print_usage', 'inventory_print_sending'].includes(code);
