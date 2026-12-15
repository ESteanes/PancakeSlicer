import { useEffect, useState } from 'react';
import { Modal, ModalBody, ModalFooter, ModalTitle } from '../components/Modal';
import { Dropdown } from '../components/Dropdown';
import { projectId } from '../persist/identity';
import { grams, gramsPerMetre, spoolDescription, type Spool } from './model';
import { inventorySnapshot, useInventory } from './store';
import { forgetUsage, pendingUsage, recordUsage, rejectedUsage, usageHistory, type UsageRecord, type UsageRequest } from './usage';

export default function UsageDialog({ spool, revision, mode, close }: { spool: Spool; revision: number; mode: 'usage' | 'correction'; close(): void }) {
  const inventory = useInventory();
  const [command, setCommand] = useState<UsageRequest | null>(() => pendingUsage(spool.id));
  const [amount, setAmount] = useState(mode === 'correction' ? String(spool.remainingGrams) : ''), [unit, setUnit] = useState('g'), [note, setNote] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [code, setCode] = useState<string>(), [history, setHistory] = useState<UsageRecord[]>([]), [historyError, setHistoryError] = useState('');
  const rate = gramsPerMetre(spool.filament), quantity = Number(amount) * (unit === 'm' ? rate ?? NaN : 1);
  const after = mode === 'correction' ? quantity : spool.remainingGrams - quantity;
  const title = command?.kind === 'correction' || !command && mode === 'correction' ? 'Correct remaining filament' : 'Record spool usage';
  useEffect(() => { let active = true; void usageHistory(spool.id).then((rows) => { if (active) setHistory(rows ?? []); }).catch((e: Error) => { if (active) setHistoryError(e.message); }); return () => { active = false; }; }, [spool.id]);
  const submit = async () => {
    if (busy) return;
    if (!command && (!amount.trim() || !Number.isFinite(quantity) || quantity < 0 || mode === 'usage' && quantity <= 0 || after < 0 || after > spool.capacityGrams)) { setError('Enter an amount within the spool’s available weight and capacity.'); return; }
    const request = command ?? { operationId: projectId(), spoolId: spool.id, expectedRevision: revision, kind: mode, grams: Math.round(quantity * 1000000) / 1000000, note: note.trim() };
    setCommand(request); setBusy(true); setError(''); setCode(undefined);
    try { await recordUsage(request); close(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); setCode((reason as { code?: string }).code); }
    finally { setBusy(false); }
  };
  const dismiss = () => { if (!busy) close(); };
  return <Modal size="m" label={title} onClose={dismiss}><ModalTitle title={title} onClose={dismiss} /><form onSubmit={(e) => { e.preventDefault(); void submit(); }}><ModalBody>
    <p><strong>{spool.name}</strong> · {spoolDescription(spool)}</p><p>{grams(spool.remainingGrams)} remaining</p>
    {command ? <p role="status">Confirm {command.kind === 'correction' ? 'remaining filament of' : 'usage of'} {grams(command.grams)}. Retrying this adjustment deducts stock once.</p> : <fieldset className="inventory-fields" disabled={busy}>
      <div className="inventory-form-pair"><label className="inventory-field"><span>{mode === 'usage' ? 'Filament used' : 'Measured remaining filament'}</span><input className="text" type="number" min="0" step="any" required data-autofocus value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
        <label className="inventory-field"><span>Unit</span><Dropdown aria-label="Filament quantity unit" value={unit} onValueChange={(next) => { setAmount(''); setUnit(next); }} options={[{ value: 'g', label: 'Grams' }, { value: 'm', label: 'Metres', disabled: !rate }]} /></label></div>
      {!rate && <p className="inventory-hint">Attach filament diameter and density to enable length conversion.</p>}
      <label className="inventory-field"><span>Note (optional)</span><input className="text" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      {amount.trim() && Number.isFinite(after) && <p role="status">Remaining after adjustment: {grams(after)}</p>}
    </fieldset>}
    <p className="inventory-hint">Record consumption or replace the balance with a measured weight. No printer connection or slice is required.</p>
    {error && <p className="modal-error" role="alert">{error}</p>}
    {command && rejectedUsage(code) && <button type="button" className="btn" onClick={() => { forgetUsage(spool.id); close(); }}>Discard rejected adjustment</button>}
    <details><summary>Usage history ({history.length})</summary>{historyError && <p className="modal-error">{historyError}</p>}<ul>{history.map((row) => <li key={row.id}><time dateTime={new Date(row.at).toISOString()}>{new Date(row.at).toLocaleString()}</time> · {row.kind === 'correction' ? 'Correction' : 'Usage'}: {row.changes.filter((change) => change.spoolId === spool.id).map((change) => `${grams(change.beforeGrams)} → ${grams(change.afterGrams)}`).join(', ')}{row.note && ` · ${row.note}`}</li>)}</ul></details>
  </ModalBody><ModalFooter><button type="button" className="btn" disabled={busy} onClick={close}>Close</button><button type="submit" className="btn-primary" disabled={busy || command && rejectedUsage(code) || !command && (inventory.state !== 'ready' || inventorySnapshot().pending)}>{busy ? 'Saving…' : command ? 'Retry adjustment' : 'Save adjustment'}</button></ModalFooter></form></Modal>;
}
