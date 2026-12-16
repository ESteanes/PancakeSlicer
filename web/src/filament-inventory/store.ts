import { useEffect, useSyncExternalStore } from 'react';
import { appUrl } from '../app-url';
import { projectId } from '../persist/identity';
import { jsonWrite, serviceJson } from '../persist/service';
import { spoolError, type Spool } from './model';

interface Inventory { spools: Spool[] }
interface Snapshot {
  document: Inventory;
  revision: number;
  state: 'loading' | 'ready' | 'saving' | 'failed';
  error: string | null;
  pending: boolean;
  loaded: boolean;
}
export type InventoryChange = { kind: 'add'; spool: Spool } | { kind: 'edit'; before: Spool; spool: Spool } | { kind: 'delete'; spool: Spool };
export interface SaveResult { saved: boolean; latest?: Spool }
type Applied = { spools: Spool[] } | { done: true } | { error: string; latest?: Spool };
interface Operation { change: InventoryChange; document: Inventory; expectedRevision: number; operationId: string }

const path = appUrl('/api/filament-inventory');
let current: Snapshot = { document: { spools: [] }, revision: 0, state: 'loading', error: null, pending: false, loaded: false };
let operation: Operation | null = null;
let busy: { kind: 'load'; promise: Promise<boolean> } | { kind: 'save'; promise: Promise<SaveResult> } | null = null;
const listeners = new Set<() => void>();
const publish = (patch: Partial<Snapshot>) => { current = { ...current, ...patch }; listeners.forEach((listener) => listener()); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useInventory = () => useSyncExternalStore(subscribe, () => current);
export const inventorySnapshot = () => current;
export function useHasSpools() {
  const snapshot = useInventory();
  useEffect(() => { if (!current.loaded && !current.pending && !busy) void loadInventory(); }, []);
  return snapshot.loaded && snapshot.document.spools.length > 0;
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function readInventory(value: unknown): { revision: number; document: Inventory } {
  const data = value as { revision?: number; document?: Partial<Inventory> } | null;
  if (!data || !Number.isSafeInteger(data.revision) || data.revision! < 0 || !data.document || typeof data.document !== 'object' || Array.isArray(data.document)) throw new Error('The saved inventory could not be read.');
  const spools: unknown = data.document.spools ?? (data.revision === 0 && !Object.keys(data.document).length ? [] : null);
  if (!Array.isArray(spools) || spools.length > 10000 || spools.some((spool) => !spool || typeof spool !== 'object' || Array.isArray(spool) || spoolError(spool as Spool))
    || new Set(spools.map((spool: Spool) => spool.id)).size !== spools.length) throw new Error('The saved inventory contains invalid spool data.');
  return { revision: data.revision!, document: { spools: spools as Spool[] } };
}

const spoolKey = (spool: Spool) => JSON.stringify([spool.id, spool.name, spool.capacityGrams, spool.remainingGrams, spool.location, spool.filament ? [spool.filament.brand, spool.filament.material,
  spool.filament.colour.toUpperCase(), spool.filament.colourName, spool.filament.profileId ?? null, spool.filament.diameterMm ?? null, spool.filament.densityGramsCm3 ?? null] : null]);

function applyChange(change: InventoryChange, spools: Spool[]): Applied {
  const at = spools.findIndex((item) => item.id === change.spool.id);
  if (change.kind === 'delete') return at < 0 ? { done: true } : { spools: spools.filter((_, i) => i !== at) };
  if (change.kind === 'add') {
    if (at >= 0) return spoolKey(spools[at]) === spoolKey(change.spool) ? { done: true } : { error: 'Another spool already uses this ID. Close this window and add the spool again.' };
    return spools.length >= 10000 ? { error: 'The inventory already holds 10,000 spools.' } : { spools: [...spools, change.spool] };
  }
  if (at < 0) return { error: 'This spool was deleted in another window, so these edits can’t be saved.' };
  if (spoolKey(spools[at]) !== spoolKey(change.before)) return { error: 'This spool changed in another window. Your edits are kept; save again to replace the latest saved values.', latest: spools[at] };
  return { spools: spools.map((item, i) => i === at ? change.spool : item) };
}

function track<T extends boolean | SaveResult>(kind: 'load' | 'save', promise: Promise<T>): Promise<T> {
  busy = { kind, promise } as typeof busy;
  void promise.then(() => { if (busy?.promise === promise) busy = null; });
  return promise;
}

export function loadInventory(): Promise<boolean> {
  if (busy?.kind === 'load') return busy.promise;
  if (busy?.kind === 'save') return busy.promise.then((result) => result.saved);
  publish({ state: 'loading', error: null });
  return track('load', (async () => {
    try {
      const next = readInventory(await serviceJson(path));
      operation = null;
      publish({ ...next, state: 'ready', error: null, loaded: true, pending: false });
      return true;
    } catch (error) {
      publish({ state: 'failed', error: message(error) });
      return false;
    }
  })());
}

export function acceptInventory(value: unknown) {
  if (operation || busy) return;
  const next = readInventory(value);
  if (next.revision >= current.revision) publish({ ...next, state: 'ready', error: null, pending: false, loaded: true });
}

export function dismissInventoryError() {
  if (!busy && !operation && current.state === 'ready' && current.error) publish({ error: null });
}

export function saveInventory(change: InventoryChange): Promise<SaveResult> {
  if (busy || current.state !== 'ready' || operation) return Promise.resolve({ saved: false });
  return start(change, 0);
}

function start(change: InventoryChange, attempt: number): Promise<SaveResult> {
  const invalid = change.kind === 'delete' ? null : spoolError(change.spool);
  if (invalid) { publish({ error: invalid }); return Promise.resolve({ saved: false }); }
  const applied = applyChange(change, current.document.spools);
  if ('done' in applied) { publish({ error: null }); return Promise.resolve({ saved: true }); }
  if ('error' in applied) { publish({ error: applied.error }); return Promise.resolve({ saved: false, latest: applied.latest }); }
  operation = { change, document: { spools: structuredClone(applied.spools) }, expectedRevision: current.revision, operationId: projectId() };
  return send(attempt);
}

export function retryInventorySave(): Promise<SaveResult> {
  if (busy?.kind === 'save') return busy.promise;
  if (busy || !operation) return Promise.resolve({ saved: false });
  return send(0);
}

const permanent = (status: number | undefined) => status !== undefined && status >= 400 && status < 500 && ![401, 408, 429].includes(status);

function send(attempt: number): Promise<SaveResult> {
  const captured = operation!;
  publish({ state: 'saving', error: null, pending: true });
  return track('save', (async (): Promise<SaveResult> => {
    try {
      const body = { document: captured.document, expectedRevision: captured.expectedRevision, operationId: captured.operationId };
      const ack = await serviceJson<{ revision: number; operationId: string }>(path, jsonWrite('PUT', body), false, 'inventory');
      if (ack?.operationId !== captured.operationId || ack.revision !== captured.expectedRevision + 1) throw new Error('The server did not confirm the inventory save. Retry to check it.');
      operation = null;
      publish({ document: captured.document, revision: ack.revision, state: 'ready', error: null, pending: false, loaded: true });
      return { saved: true };
    } catch (error) {
      const failure = error as { code?: string; status?: number; revision?: number; document?: unknown };
      if (failure.code === 'revision_conflict') return rebase(captured.change, failure, attempt);
      if (permanent(failure.status)) {
        operation = null;
        publish({ state: 'ready', error: message(error), pending: false });
        return { saved: false };
      }
      publish({ state: 'failed', error: `${message(error)} Your change has not been confirmed. Retry the save, or discard it and reload the saved inventory.` });
      return { saved: false };
    }
  })());
}

async function rebase(change: InventoryChange, failure: { revision?: number; document?: unknown }, attempt: number): Promise<SaveResult> {
  operation = null;
  let latest: { revision: number; document: Inventory };
  try {
    latest = readInventory({ revision: failure.revision, document: failure.document });
  } catch {
    try {
      latest = readInventory(await serviceJson(path));
    } catch (error) {
      publish({ state: 'failed', pending: false, error: `Inventory changed in another window and the latest copy couldn’t be loaded (${message(error)}). Reload the saved inventory, then make this change again.` });
      return { saved: false };
    }
  }
  publish({ ...latest, state: 'ready', error: null, pending: false, loaded: true });
  if (attempt >= 3) {
    publish({ error: 'Inventory keeps changing in another window. Review the latest spools and try again.' });
    return { saved: false };
  }
  return start(change, attempt + 1);
}
