import { useEffect, useId, useMemo, useState } from 'react';
import { Modal, ModalBody, ModalFooter, ModalTitle } from '../components/Modal';
import { Dropdown } from '../components/Dropdown';
import { FILAMENT_PALETTE } from '../components/filament-palette';
import { projectId } from '../persist/identity';
import { canExport } from '../actions';
import { setState, useStore } from '../state/store';
import { dismissInventoryError, loadInventory, retryInventorySave, saveInventory, useInventory, type SaveResult } from './store';
import { grams, materialKey, spoolColour, spoolDescription, spoolError, stockStatus, sliceFilamentUsage, type FilamentProperties, type Spool } from './model';
import UsageDialog from './UsageDialog';
import { liveAssignment, loadSpoolAssignments, spoolAssignmentsSnapshot, useSpoolAssignments } from './assignments';
import { spoolPlace } from './place';
import './inventory.css';

const MATERIALS = ['PLA', 'PLA+', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PC', 'PVA', 'HIPS'];
const STATUS = { available: 'In stock', low: 'Low stock', empty: 'Empty' };
type Selection = { kind: 'edit' | 'delete'; spool: Spool } | { kind: 'usage' | 'correction'; spool: Spool; revision: number } | { kind: 'add' };

function Recovery({ settled }: { settled?(result: SaveResult): void }) {
  const inventory = useInventory(), busy = inventory.state === 'saving' || inventory.state === 'loading';
  if (!inventory.error) return null;
  return <div className="inventory-error" role="alert"><p>{inventory.error}</p><div className="inventory-actions">
    {inventory.pending && inventory.state === 'failed' && <button type="button" className="btn" disabled={busy} onClick={() => void retryInventorySave().then((result) => settled?.(result))}>Retry save</button>}
    <button type="button" className="btn" disabled={busy} onClick={() => void loadInventory()}>{inventory.pending ? 'Discard change and reload' : 'Reload saved inventory'}</button>
  </div></div>;
}

function SpoolEditor({ spool, close }: { spool?: Spool; close(): void }) {
  const inventory = useInventory(), listId = useId();
  const filaments = useStore((s) => s.records.filaments);
  const profiles = useMemo(() => filaments.filter((f) => !f.archived), [filaments]);
  const [before, setBefore] = useState(spool);
  const [draft, setDraft] = useState<Spool>(() => spool ?? { id: projectId(), name: '', capacityGrams: 1000, remainingGrams: 1000, location: '' });
  const [filament, setFilament] = useState<FilamentProperties>(() => spool?.filament ?? { brand: '', material: 'PLA', colour: '#FFFFFF', colourName: 'White' });
  const [attached, setAttached] = useState(!!spool?.filament);
  const [capacity, setCapacity] = useState(String(draft.capacityGrams)), [remaining, setRemaining] = useState(String(draft.remainingGrams));
  const [diameter, setDiameter] = useState(String(filament.diameterMm ?? '')), [density, setDensity] = useState(String(filament.densityGramsCm3 ?? ''));
  const [error, setError] = useState<string | null>(null);
  const busy = inventory.state === 'saving' || inventory.state === 'loading', locked = inventory.state !== 'ready';
  const leave = () => { dismissInventoryError(); close(); };
  const dismiss = () => { if (!busy) leave(); };
  const settled = (result: SaveResult) => { if (result.saved) close(); else if (result.latest) { setBefore(result.latest); setRemaining(String(result.latest.remainingGrams)); } };
  const property = (key: 'brand' | 'material' | 'colourName', label: string, required = false) => <label className="inventory-field"><span>{label}</span>
    <input className="text" value={filament[key]} required={required} maxLength={100} list={key === 'material' ? listId : undefined} onChange={(e) => setFilament({ ...filament, [key]: e.target.value })} /></label>;
  const submit = async () => {
    if (locked) return;
    const next: Spool = { ...draft, name: draft.name.trim(), location: draft.location.trim(), capacityGrams: Number(capacity), remainingGrams: before ? before.remainingGrams : Number(remaining),
      filament: attached ? { ...filament, brand: filament.brand.trim(), material: materialKey(filament.material), colour: filament.colour.toUpperCase(), colourName: filament.colourName.trim(),
        diameterMm: diameter.trim() ? Number(diameter) : undefined, densityGramsCm3: density.trim() ? Number(density) : undefined } : undefined };
    const invalid = !capacity.trim() || !remaining.trim() ? 'Enter capacity and remaining weight in grams.'
      : spool && next.capacityGrams < next.remainingGrams ? `Capacity can’t be less than the ${grams(next.remainingGrams)} remaining. Use Correct remaining to lower the balance first, then reduce the capacity.` : spoolError(next);
    if (invalid) { setError(invalid); return; }
    setError(null);
    settled(await saveInventory(before ? { kind: 'edit', before, spool: next } : { kind: 'add', spool: next }));
  };
  const title = spool ? 'Edit spool' : 'Add spool';
  return <Modal size="m" label={title} onClose={dismiss}><ModalTitle title={title} onClose={dismiss} />
    <form onSubmit={(e) => { e.preventDefault(); void submit(); }}><ModalBody>
      <fieldset className="inventory-fields" disabled={locked}>
        <label className="inventory-field"><span>Spool name</span><input className="text" required maxLength={100} data-autofocus value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
        <div className="inventory-form-pair">
          <label className="inventory-field"><span>Filament capacity (g)</span><input className="text" type="number" required min="0" max="1000000" step="any" value={capacity} onChange={(e) => {
            if (!spool && remaining === capacity) setRemaining(e.target.value);
            setCapacity(e.target.value);
          }} /></label>
          <label className="inventory-field"><span>Remaining filament (g)</span><input className="text" type="number" required disabled={!!spool} min="0" max={Number(capacity) || 1000000} step="any" value={remaining} onChange={(e) => setRemaining(e.target.value)} /></label>
        </div>
        <p className="inventory-hint">Enter filament weight only, excluding the empty spool. Use Correct remaining to adjust an existing spool’s balance.</p>
        <label className="inventory-field"><span>Storage location (optional)</span><input className="text" maxLength={200} value={draft.location} onChange={(e) => setDraft({ ...draft, location: e.target.value })} /></label>
        <label><input type="checkbox" checked={attached} onChange={(e) => setAttached(e.target.checked)} /> Attach filament properties</label>
        {attached && <>
          <div className="inventory-form-pair">{property('brand', 'Brand (optional)')}{property('material', 'Material', true)}</div>
          <datalist id={listId}>{MATERIALS.map((material) => <option key={material} value={material} />)}</datalist>
          <div className="inventory-form-pair">{property('colourName', 'Colour name', true)}
            <label className="inventory-field"><span>Colour</span><span className="inventory-colour-input">
              <input type="color" aria-label="Pick filament colour" value={/^#[\da-f]{6}$/i.test(filament.colour) ? filament.colour : '#FFFFFF'} onChange={(e) => setFilament({ ...filament, colour: e.target.value })} />
              <input className="text" aria-label="HEX colour" value={filament.colour} maxLength={7} required pattern="#[0-9a-fA-F]{6}" onChange={(e) => setFilament({ ...filament, colour: e.target.value })} />
            </span></label>
          </div>
          <div className="inventory-palette" role="group" aria-label="Common filament colours">{FILAMENT_PALETTE.map((colour) => <button key={colour.hex} type="button" className="inventory-swatch" style={{ backgroundColor: colour.hex }} aria-label={colour.name} aria-pressed={filament.colour.toUpperCase() === colour.hex.toUpperCase()} onClick={() => setFilament({ ...filament, colour: colour.hex, colourName: colour.name })} />)}</div>
          <label className="inventory-field"><span>Filament profile (optional)</span><Dropdown aria-label="Spool filament profile" value={filament.profileId ?? ''}
            options={[{ value: '', label: 'No linked profile' }, ...profiles.map((f) => ({ value: f.id, label: f.name })), ...(filament.profileId && !profiles.some((f) => f.id === filament.profileId) ? [{ value: filament.profileId, label: 'Unavailable profile', disabled: true }] : [])]}
            onValueChange={(value) => setFilament({ ...filament, profileId: value || undefined })} /></label>
          <div className="inventory-form-pair">
            <label className="inventory-field"><span>Diameter (mm, optional)</span><input className="text" type="number" min="0" max="10" step="any" value={diameter} onChange={(e) => setDiameter(e.target.value)} /></label>
            <label className="inventory-field"><span>Density (g/cm³, optional)</span><input className="text" type="number" min="0" max="30" step="any" value={density} onChange={(e) => setDensity(e.target.value)} /></label>
          </div>
        </>}
      </fieldset>
      {error && <p className="modal-error" role="alert">{error}</p>}<Recovery settled={settled} />
    </ModalBody><ModalFooter><button type="button" className="btn" disabled={busy} onClick={leave}>Cancel</button><button type="submit" className="btn-primary" disabled={locked}>{inventory.state === 'saving' ? 'Saving…' : spool ? 'Save changes' : 'Add spool'}</button></ModalFooter></form>
  </Modal>;
}

function DeleteDialog({ spool, place, close }: { spool: Spool; place?: string; close(): void }) {
  const inventory = useInventory(), busy = inventory.state === 'saving' || inventory.state === 'loading';
  const leave = () => { dismissInventoryError(); close(); };
  const dismiss = () => { if (!busy) leave(); };
  return <Modal size="s" label="Delete spool" onClose={dismiss} alert><ModalTitle title="Delete spool?" onClose={dismiss} />
    <ModalBody>{place ? <p><strong>{spool.name}</strong> is loaded in {place}. Unload it there before deleting it.</p>
      : <p>Remove <strong>{spool.name}</strong> ({grams(spool.remainingGrams)} remaining) from your inventory?</p>}<Recovery settled={(result) => { if (result.saved) close(); }} /></ModalBody>
    <ModalFooter><button type="button" className="btn" disabled={busy} onClick={leave}>Cancel</button><button type="button" className="btn-danger" disabled={inventory.state !== 'ready' || !!place} onClick={() => void saveInventory({ kind: 'delete', spool }).then((result) => { if (result.saved) close(); })}>Delete spool</button></ModalFooter>
  </Modal>;
}

export default function InventoryDialog({ close }: { close(): void }) {
  const inventory = useInventory();
  const recordEnabled = useStore((s) => canExport(s) && !s.job.calib && !!sliceFilamentUsage(s.job.status?.record));
  const [query, setQuery] = useState(''), [material, setMaterial] = useState(''), [stock, setStock] = useState('all');
  const [selection, setSelection] = useState<Selection | null>(null);
  const assignments = useSpoolAssignments(), printers = useStore((s) => s.records.printers);
  useEffect(() => { if (!inventory.pending) void loadInventory(); if (!spoolAssignmentsSnapshot().pending) void loadSpoolAssignments(); }, []);
  const places = useMemo(() => new Map(assignments.assignments.filter((row) => liveAssignment(printers, row)).map((row) => [row.spoolId, spoolPlace(printers, row)])), [assignments.assignments, printers]);
  const { spools } = inventory.document, ready = inventory.state === 'ready', busy = inventory.state === 'saving' || inventory.state === 'loading';
  const available = spools.filter((spool) => spool.remainingGrams > 0);
  const materials = [...new Set(spools.flatMap((spool) => spool.filament ? [spool.filament.material] : []))].sort();
  const search = query.trim().toLowerCase();
  const shown = spools.filter((spool) => (!search || [spool.name, spoolDescription(spool), spool.filament?.colour ?? '', spool.location].some((value) => value.toLowerCase().includes(search)))
    && (!material || spool.filament?.material === material) && (stock === 'all' || stock === 'available' && spool.remainingGrams > 0 || stock === stockStatus(spool)))
    .sort((a, b) => Number(a.remainingGrams === 0) - Number(b.remainingGrams === 0) || a.name.localeCompare(b.name));
  const choose = (kind: 'edit' | 'delete' | 'usage' | 'correction', spool: Spool) => setSelection(kind === 'usage' || kind === 'correction' ? { kind, spool, revision: inventory.revision } : { kind, spool });
  const dismiss = () => { if (!busy) close(); };
  return <><Modal size="xl" className="inventory-dialog" label="Spool inventory" onClose={dismiss}><ModalTitle title="Spool inventory" onClose={dismiss} /><ModalBody>
    <p>Manage physical spools and attach their filament properties when known.</p>
    <button type="button" className="btn" disabled={!ready || !recordEnabled || !inventory.document.spools.length} onClick={() => setState({ appDialog: 'recordPrint' })}>Record sliced print</button>
    <p className="inventory-hint">Completed connected prints record usage automatically when the printer confirms completion. Use Record sliced print for exported files, and Record usage for other consumption or waste.</p><Recovery />
    {inventory.loaded && <>
      <dl className="inventory-summary"><div><dt>In-stock spools</dt><dd>{available.length}<small> / {spools.length} total</small></dd></div>
        <div><dt>Filament remaining</dt><dd>{grams(spools.reduce((total, spool) => total + spool.remainingGrams, 0))}</dd></div>
        <div><dt>Running low</dt><dd>{available.filter((spool) => stockStatus(spool) === 'low').length}<small> at 10% or less</small></dd></div></dl>
      {!!spools.length && <div className="inventory-filters">
        <input className="text" type="search" placeholder="Search spools, colours, brands…" aria-label="Search spool inventory" value={query} onChange={(e) => setQuery(e.target.value)} />
        <Dropdown className="combo" aria-label="Filter by material" value={material} onValueChange={setMaterial} options={[{ value: '', label: 'All materials' }, ...materials.map((value) => ({ value, label: value }))]} />
        <Dropdown className="combo" aria-label="Filter by stock" value={stock} onValueChange={setStock} options={[{ value: 'all', label: 'All spools' }, { value: 'available', label: 'In stock' }, { value: 'low', label: 'Low stock' }, { value: 'empty', label: 'Empty' }]} />
      </div>}
      <ul className="inventory-list" aria-label="Spools">{shown.map((spool) => <li key={spool.id} className="inventory-spool" data-stock={stockStatus(spool)}>
        <span className="inventory-reel" style={{ borderColor: spoolColour(spool) }} aria-hidden="true" />
        <div className="inventory-spool-details"><h3>{spool.name}</h3><p>{spoolDescription(spool)}</p>{spool.location && <p className="inventory-location">{spool.location}</p>}{places.has(spool.id) && <p className="inventory-loaded-in">Loaded in {places.get(spool.id)}</p>}</div>
        <div className="inventory-weight"><div><strong>{grams(spool.remainingGrams)}</strong><span>{STATUS[stockStatus(spool)]}</span></div><progress value={spool.remainingGrams} max={spool.capacityGrams} aria-label={`${spool.name} remaining filament`} /><span>of {grams(spool.capacityGrams)}</span></div>
        <div className="inventory-spool-actions"><button type="button" className="btn" disabled={!ready} onClick={() => choose('usage', spool)}>Record usage</button><button type="button" className="btn" disabled={!ready} onClick={() => choose('correction', spool)}>Correct remaining</button><button type="button" className="btn-ghost" disabled={!ready} onClick={() => choose('edit', spool)}>Edit</button><button type="button" className="btn-ghost" disabled={!ready} onClick={() => choose('delete', spool)}>Delete</button></div>
      </li>)}</ul>
      {!spools.length && <div className="inventory-empty"><h3>No spools yet</h3><p>Add a spool to start tracking your stock.</p></div>}
      {!!spools.length && !shown.length && <p className="inventory-empty">No spools match these filters.</p>}
    </>}
    {inventory.state === 'loading' && <p role="status">Loading inventory…</p>}{inventory.state === 'saving' && <p role="status">Saving inventory…</p>}
  </ModalBody><ModalFooter lead={inventory.loaded ? `${spools.length} ${spools.length === 1 ? 'spool' : 'spools'}` : undefined}>
    <button type="button" className="btn" disabled={!ready} onClick={() => void loadInventory()}>Refresh</button><button type="button" className="btn" disabled={busy} onClick={close}>Close</button>
    <button type="button" className="btn-primary" disabled={!ready || spools.length >= 10000} onClick={() => setSelection({ kind: 'add' })}>Add spool</button>
  </ModalFooter></Modal>
    {selection?.kind === 'add' && <SpoolEditor close={() => setSelection(null)} />}
    {selection?.kind === 'edit' && <SpoolEditor spool={selection.spool} close={() => setSelection(null)} />}
    {(selection?.kind === 'usage' || selection?.kind === 'correction') && <UsageDialog spool={selection.spool} revision={selection.revision} mode={selection.kind} close={() => setSelection(null)} />}
    {selection?.kind === 'delete' && <DeleteDialog spool={selection.spool} place={places.get(selection.spool.id)} close={() => setSelection(null)} />}
  </>;
}
