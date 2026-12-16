import { useEffect } from 'react';
import { Dropdown } from '../components/Dropdown';
import { toast, useStore } from '../state/store';
import { saveLaidOutSlot } from '../printers/device-slots';
import { grams, spoolDescription } from './model';
import { inventorySnapshot, loadInventory, useInventory } from './store';
import { assignSpool, discardSpoolAssignment, liveAssignment, loadSpoolAssignments, retrySpoolAssignment, spoolAssignmentsSnapshot, useSpoolAssignments } from './assignments';
import { spoolPlace } from './place';
import './inventory.css';

const ensureLoaded = () => { if (!inventorySnapshot().loaded) void loadInventory(); if (!spoolAssignmentsSnapshot().loaded) void loadSpoolAssignments(); };

async function pick(printer: string, slotId: string, spoolId: string) {
  try {
    if (!await saveLaidOutSlot(printer, slotId)) return;
  } catch (error) {
    toast('deviceslots_failed', { detail: error instanceof Error ? error.message : String(error) });
    return;
  }
  if (spoolAssignmentsSnapshot().state === 'loading') await loadSpoolAssignments();
  await assignSpool(printer, slotId, spoolId);
}

export function LoadedSpoolPicker({ printer, slotId, label }: { printer: string; slotId: string; label: string }) {
  const inventory = useInventory(), loaded = useSpoolAssignments();
  const printers = useStore((s) => s.records.printers);
  const status = useStore((s) => s.printerConnections.status[printer]);
  const busy = !!status?.online && ['printing', 'paused', 'busy'].includes(status.state);
  useEffect(ensureLoaded, []);
  const id = loaded.assignments.find((row) => row.printerId === printer && row.slotId === slotId)?.spoolId ?? '';
  const selected = inventory.document.spools.find((spool) => spool.id === id);
  const live = loaded.assignments.filter((row) => liveAssignment(printers, row));
  return <div className="inventory-loaded-spool">
    <Dropdown className="combo" aria-label={`${label} loaded inventory spool`} value={id} disabled={busy || inventory.state !== 'ready' || loaded.state !== 'ready'}
      options={[{ value: '', label: 'No inventory spool loaded' }, ...inventory.document.spools.map((spool) => {
        const elsewhere = live.find((row) => row.spoolId === spool.id && (row.printerId !== printer || row.slotId !== slotId));
        return { value: spool.id, label: `${spool.name} · ${spoolDescription(spool)} · ${grams(spool.remainingGrams)}${elsewhere ? ` · loaded in ${spoolPlace(printers, elsewhere)}` : ''}`, disabled: !!elsewhere };
      }), ...(id && !selected ? [{ value: id, label: 'Loaded spool is missing', disabled: true }] : [])]}
      onValueChange={(spoolId) => void pick(printer, slotId, spoolId)} />
    {selected && !selected.filament && <span className="inventory-hint">Attach this spool’s filament properties before printing.</span>}
  </div>;
}

export function LoadedSpoolsStatus() {
  const inventory = useInventory(), loaded = useSpoolAssignments();
  const error = loaded.error ?? (inventory.state === 'failed' || !inventory.loaded ? inventory.error : null);
  if (!error) return null;
  const saving = loaded.state === 'saving' || inventory.state === 'saving';
  const refresh = () => { void (loaded.pending ? discardSpoolAssignment() : loadSpoolAssignments()); if (!inventorySnapshot().pending) void loadInventory(); };
  return <div className="inventory-loaded-status">
    <span className="modal-error" role="alert">{error}</span>
    <span className="inventory-actions">
      {loaded.pending && loaded.state === 'failed' && <button type="button" className="link" onClick={() => void retrySpoolAssignment()}>Retry loaded spool change</button>}
      <button type="button" className="link" disabled={saving} onClick={refresh}>{loaded.pending ? 'Discard change and refresh loaded spools' : 'Refresh loaded spools'}</button>
    </span>
  </div>;
}
