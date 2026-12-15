import { useSyncExternalStore } from 'react';
import { appUrl } from '../app-url';
import { projectId } from '../persist/identity';
import { jsonWrite, serviceJson } from '../persist/service';
import { validId } from './model';

export interface LoadedSpool { printerId: string; slotId: string; spoolId: string }
interface Snapshot { assignments: LoadedSpool[]; revision: number; state: 'loading' | 'ready' | 'saving' | 'failed'; loaded: boolean; error: string | null; pending: boolean }
interface Command { operationId: string; expectedRevision: number; printerId: string; slotId: string; spoolId: string }
const path = appUrl('/api/spool-assignments');
let current: Snapshot = { assignments: [], revision: 0, state: 'loading', loaded: false, error: null, pending: false };
let running: Promise<boolean> | null = null, operation: Command | null = null;
const listeners = new Set<() => void>();
const publish = (patch: Partial<Snapshot>) => { current = { ...current, ...patch }; listeners.forEach((listener) => listener()); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useSpoolAssignments = () => useSyncExternalStore(subscribe, () => current);
export const spoolAssignmentsSnapshot = () => current;
function read(value: { revision: number; document: { assignments: LoadedSpool[] } } | null) {
  const rows = value?.document?.assignments;
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0 || !Array.isArray(rows) || rows.some((row) => !row || !validId(row.printerId) || !validId(row.slotId) || !validId(row.spoolId)) || new Set(rows.map((row) => row.spoolId)).size !== rows.length || new Set(rows.map((row) => `${row.printerId}\0${row.slotId}`)).size !== rows.length) throw new Error('Loaded spool assignments could not be read.');
  return { assignments: rows, revision: value.revision };
}
export function loadSpoolAssignments(): Promise<boolean> {
  if (running) return running;
  publish({ state: 'loading', error: null });
  running = (async () => {
    try { const next = read(await serviceJson(path)); operation = null; publish({ ...next, state: 'ready', loaded: true, pending: false }); return true; }
    catch (error) { publish({ state: 'failed', error: error instanceof Error ? error.message : String(error) }); return false; }
    finally { running = null; }
  })();
  return running;
}
export function assignSpool(printerId: string, slotId: string, spoolId: string): Promise<boolean> {
  if (running || operation || current.state !== 'ready') return Promise.resolve(false);
  operation = { operationId: projectId(), expectedRevision: current.revision, printerId, slotId, spoolId };
  return retrySpoolAssignment();
}
export function retrySpoolAssignment(): Promise<boolean> {
  if (running) return running;
  if (!operation) return Promise.resolve(false);
  const command = operation;
  publish({ state: 'saving', pending: true, error: null });
  running = (async () => {
    try {
      const result = await serviceJson<{ revision: number; document: { assignments: LoadedSpool[] }; operationId: string }>(path, jsonWrite('PUT', command));
      if (result?.operationId !== command.operationId || result.revision !== command.expectedRevision + 1) throw new Error('The server did not confirm this loaded spool. Retry or refresh to check it.');
      const next = read(result); operation = null; publish({ ...next, state: 'ready', pending: false, loaded: true }); return true;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code && ['revision_conflict', 'spool_already_loaded', 'spool_slot_missing', 'spool_printer_busy', 'inventory_spool_missing', 'invalid_spool_assignment'].includes(code)) operation = null;
      publish({ state: 'failed', pending: !!operation, error: error instanceof Error ? error.message : String(error) }); return false;
    } finally { running = null; }
  })();
  return running;
}
