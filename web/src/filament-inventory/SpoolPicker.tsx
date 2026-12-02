import { useEffect, useRef, useState } from 'react';
import { Dropdown } from '../components/Dropdown';
import { effectiveConfig, getState, markStale, setState, toast, useStore } from '../state/store';
import { documentGeneration, historyEditVersion, recordUndo, sameContents, snapshot } from '../state/history';
import { applySlotColour, reportedTray, setSlotColour, slotColour } from '../profiles/filament-colour';
import { slotAt, slotFilaments, slotMixes, stripOf } from '../profiles/slots';
import { grams, materialKey } from './model';
import { inventorySnapshot, loadInventory, useInventory } from './store';
import './inventory.css';

export function SpoolPicker({ slot }: { slot: number }) {
  const inventory = useInventory();
  const [saving, setSaving] = useState(false), pending = useRef(false);
  const id = useStore((s) => s.slotSpools[slot] ?? '');
  const mixed = useStore((s) => !!slotMixes(s)[slot]);
  const material = useStore((s) => materialKey(String([effectiveConfig(s, 'filament', slot).filament_type].flat()[0] ?? '')));
  const colour = useStore((s) => slotColour(s, slot));
  useEffect(() => { const current = inventorySnapshot(); if (!current.loaded && current.state === 'loading') void loadInventory(); }, []);
  if (mixed) return null;
  const selected = inventory.document.spools.find((spool) => spool.id === id);
  const missing = inventory.loaded && id && !selected;
  const mismatch = selected && materialKey(selected.material) !== material;
  const pick = async (spoolId: string) => {
    if (pending.current) return;
    const source = getState(), printer = source.printer, target = slotAt(source, printer, slot);
    if (!target) return;
    const spool = inventorySnapshot().document.spools.find((item) => item.id === spoolId);
    if (spoolId && (!spool || spool.remainingGrams <= 0 || materialKey(spool.material) !== material)) return;
    const oldColour = slotColour(source, slot), recolour = !!spool && oldColour.toUpperCase() !== spool.colour.toUpperCase();
    const live = !!reportedTray(source, slot), document = documentGeneration(), version = historyEditVersion(), captured = snapshot(source);
    const before = live && recolour ? snapshot({ ...source, records: { ...source.records, printers: source.records.printers.map((p) => p.id === printer
      ? { ...p, slots: p.slots.map((s) => s.id === target.id ? { ...s, colour: oldColour } : s) } : p) } }) : captured;
    const current = () => {
      const s = getState(), now = slotAt(s, printer, slot), strip = stripOf(s), original = stripOf(source);
      return documentGeneration() === document && historyEditVersion() === version && s.printer === printer && now?.id === target.id && now.filament === target.filament
        && materialKey(String([effectiveConfig(s, 'filament', slot).filament_type].flat()[0] ?? '')) === material
        && JSON.stringify(strip.ids) === JSON.stringify(original.ids) && JSON.stringify(strip.filaments) === JSON.stringify(original.filaments)
        && strip.colours.every((colour, i) => i === slot || colour === original.colours[i])
        && sameContents(captured, snapshot({ ...s, records: source.records, slotSpools: source.slotSpools }));
    };
    pending.current = true; setSaving(true);
    try {
      if (spool && recolour) {
        await applySlotColour(slot, spool.colour, printer);
        if (!current()) return;
        if (live) await setSlotColour(slot, spool.colour, printer);
      }
      if (!current()) return;
      const latest = inventorySnapshot().document.spools.find((item) => item.id === spoolId);
      if (spool && (!latest || latest.remainingGrams <= 0 || latest.colour !== spool.colour || materialKey(latest.material) !== material)) return;
      setState((s) => ({ slotSpools: slotFilaments(s).map((_, i) => i === slot ? spoolId || null : s.slotSpools[i] ?? null), job: recolour ? markStale(s.job) : s.job }));
      recordUndo('Select inventory spool', before, live && recolour && spool ? (direction) => {
        const s = getState(), at = s.records.printers.find((p) => p.id === printer)?.slots.findIndex((s) => s.id === target.id) ?? -1;
        if (s.printer !== printer || at < 0) return;
        void applySlotColour(at, direction === 'undo' ? oldColour : spool.colour, printer)
          .catch((error: unknown) => toast('inventory_spool_failed', { detail: error instanceof Error ? error.message : String(error) }));
      } : undefined);
      if (spool) toast('inventory_spool_selected', { slot: slot + 1, name: spool.name, remaining: grams(spool.remainingGrams) });
    } catch (error) { toast('inventory_spool_failed', { detail: error instanceof Error ? error.message : String(error) }); }
    finally { pending.current = false; setSaving(false); }
  };
  const options = inventory.document.spools.filter((spool) => spool.id === id || materialKey(spool.material) === material && spool.remainingGrams > 0)
    .sort((a, b) => a.colourName.localeCompare(b.colourName) || a.name.localeCompare(b.name))
    .map((spool) => ({ value: spool.id, label: `${spool.colourName} · ${spool.name} · ${grams(spool.remainingGrams)}`,
      disabled: spool.remainingGrams <= 0 || materialKey(spool.material) !== material }));
  return <div className="inventory-slot">
    <Dropdown className="combo" aria-label={`Inventory spool for filament ${slot + 1}`} value={id} disabled={saving || inventory.state !== 'ready'}
      onValueChange={(value) => void pick(value)} options={[{ value: '', label: inventory.loaded ? 'Inventory spool: untracked' : 'Loading inventory…' }, ...options,
        ...(missing ? [{ value: id, label: 'Selected spool was deleted', disabled: true }] : [])]} />
    {mismatch && <span className="modal-error">Choose a {material} spool or change the filament profile.</span>}
    {selected && !mismatch && selected.colour.toUpperCase() !== colour.toUpperCase() && <button type="button" className="btn-ghost" disabled={saving || inventory.state !== 'ready' || selected.remainingGrams <= 0} onClick={() => void pick(id)}>Apply updated spool colour</button>}
    {inventory.error && <button type="button" className="btn-ghost" onClick={() => setState({ appDialog: 'inventory' })}>Resolve inventory save issue</button>}
    {inventory.loaded && !options.length && <span className="inventory-hint">Add a {material || 'matching material'} spool in Filament inventory.</span>}
  </div>;
}
