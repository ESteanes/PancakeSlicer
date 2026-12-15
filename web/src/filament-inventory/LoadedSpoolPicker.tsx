import { useEffect } from 'react';
import { Dropdown } from '../components/Dropdown';
import { useStore } from '../state/store';
import { grams, spoolDescription } from './model';
import { inventorySnapshot, loadInventory, useInventory } from './store';
import { assignSpool, loadSpoolAssignments, retrySpoolAssignment, spoolAssignmentsSnapshot, useSpoolAssignments } from './assignments';
import './inventory.css';

export function LoadedSpoolPicker({ printer, slotId }: { printer: string; slotId: string }) {
  const inventory = useInventory(), loaded = useSpoolAssignments();
  const printers = useStore((s) => s.records.printers);
  const status = useStore((s) => s.printerConnections.status[printer]);
  const busy = !!status?.online && ['printing', 'paused', 'busy'].includes(status.state);
  useEffect(() => { if (!inventorySnapshot().loaded) void loadInventory(); if (!spoolAssignmentsSnapshot().loaded) void loadSpoolAssignments(); }, []);
  const id = loaded.assignments.find((row) => row.printerId === printer && row.slotId === slotId)?.spoolId ?? '';
  const selected = inventory.document.spools.find((spool) => spool.id === id);
  return <div className="inventory-loaded-spool">
    <Dropdown className="combo" aria-label="Loaded inventory spool" value={id} disabled={busy || inventory.state !== 'ready' || loaded.state !== 'ready'}
      options={[{ value: '', label: 'No inventory spool loaded' }, ...inventory.document.spools.map((spool) => {
        const elsewhere = loaded.assignments.find((row) => row.spoolId === spool.id && (row.printerId !== printer || row.slotId !== slotId));
        return { value: spool.id, label: `${spool.name} · ${spoolDescription(spool)} · ${grams(spool.remainingGrams)}${elsewhere ? ` · loaded in ${printers.find((p) => p.id === elsewhere.printerId)?.name ?? 'another printer'}` : ''}`, disabled: !!elsewhere };
      }), ...(id && !selected ? [{ value: id, label: 'Loaded spool is missing', disabled: true }] : [])]}
      onValueChange={(spoolId) => void assignSpool(printer, slotId, spoolId)} />
    {selected && !selected.filament && <span className="inventory-hint">Attach this spool’s filament properties before printing.</span>}
    {(loaded.error || inventory.error) && <span className="modal-error" role="alert">{loaded.error ?? inventory.error}</span>}
    <span className="inventory-actions">
      {loaded.pending && loaded.state === 'failed' && <button type="button" className="link" onClick={() => void retrySpoolAssignment()}>Retry loaded spool change</button>}
      <button type="button" className="link" disabled={loaded.state === 'saving' || inventory.state === 'saving'} onClick={() => { void loadSpoolAssignments(); if (!inventorySnapshot().pending) void loadInventory(); }}>Refresh loaded spools</button>
    </span>
  </div>;
}
