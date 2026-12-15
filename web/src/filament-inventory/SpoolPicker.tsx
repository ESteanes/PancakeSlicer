import { useEffect } from 'react';
import { Dropdown } from '../components/Dropdown';
import { undoable } from '../state/history';
import { effectiveConfig, markStale, setState, useStore } from '../state/store';
import { slotFilaments, slotMixes } from '../profiles/slots';
import { grams, materialKey, spoolDescription } from './model';
import { inventorySnapshot, loadInventory, useInventory } from './store';
import './inventory.css';

export function SpoolPicker({ slot }: { slot: number }) {
  const inventory = useInventory();
  const id = useStore((s) => s.slotSpools[slot] ?? '');
  const requested = useStore((s) => s.slotSpoolProperties[slot]);
  const mixed = useStore((s) => !!slotMixes(s)[slot]);
  const profile = useStore((s) => slotFilaments(s)[slot]);
  const material = useStore((s) => materialKey(String([effectiveConfig(s, 'filament', slot).filament_type].flat()[0] ?? '')));
  useEffect(() => { if (!inventorySnapshot().loaded) void loadInventory(); }, []);
  if (mixed) return null;
  const selected = inventory.document.spools.find((spool) => spool.id === id);
  const eligible = (spool: typeof selected) => !!spool?.filament && spool.remainingGrams > 0 && materialKey(spool.filament.material) === material && (!spool.filament.profileId || spool.filament.profileId === profile);
  const pick = (spoolId: string) => {
    const spool = inventorySnapshot().document.spools.find((item) => item.id === spoolId);
    if (spoolId && !eligible(spool)) return;
    undoable('Choose print spool', () => setState((s) => ({
      slotSpools: slotFilaments(s).map((_, i) => i === slot ? spoolId || null : s.slotSpools[i] ?? null),
      slotSpoolProperties: slotFilaments(s).map((_, i) => i === slot ? structuredClone(spool?.filament ?? null) : s.slotSpoolProperties[i] ?? null),
      job: markStale(s.job),
    })));
  };
  return <div className="inventory-slot">
    <Dropdown className="combo" aria-label={`Requested spool for filament ${slot + 1}`} value={id} disabled={inventory.state !== 'ready'}
      options={[{ value: '', label: 'Use configured filament colour' }, ...inventory.document.spools.filter((spool) => spool.id === id || eligible(spool)).map((spool) => ({ value: spool.id, label: `${spool.name} · ${spoolDescription(spool)} · ${grams(spool.remainingGrams)}`, disabled: !eligible(spool) })), ...(id && !selected ? [{ value: id, label: 'Selected spool was deleted', disabled: true }] : [])]}
      onValueChange={pick} />
    {selected && requested && selected.filament && JSON.stringify(requested) !== JSON.stringify(selected.filament) && <button type="button" className="link" disabled={!eligible(selected) || inventory.state !== 'ready'} onClick={() => pick(id)}>Use updated filament properties</button>}
    {id && !eligible(selected) && <span className="modal-error">Choose an available spool matching this filament profile.</span>}
  </div>;
}
