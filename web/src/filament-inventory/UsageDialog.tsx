import { useEffect, useState } from 'react';
import { Modal, ModalBody, ModalFooter, ModalTitle } from '../components/Modal';
import { Dropdown } from '../components/Dropdown';
import { projectId } from '../persist/identity';
import { grams, gramsPerMetre, spoolDescription, type Spool } from './model';
import { inventorySnapshot, loadInventory, useInventory } from './store';
import { forgetUsage, pendingUsage, recordUsage, rejectedUsage, staleUsage, usageHistory, type UsageRecord, type UsageRequest } from './usage';

export default function UsageDialog({ spool: opened, revision, mode, close }: { spool: Spool; revision: number; mode: 'usage' | 'correction'; close(): void }) {
  const inventory = useInventory();
  const latest = inventory.loaded ? inventory.document.spools.find((item) => item.id === opened.id) : opened;
  const spool = latest ?? opened;
  const [base, setBase] = useState(revision);
  const [command, setCommand] = useState<UsageRequest | null>(() => pendingUsage(opened.id));
  const [amount, setAmount] = useState(mode === 'correction' ? String(opened.remainingGrams) : ''), [unit, setUnit] = useState('g'), [note, setNote] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [history, setHistory] = useState<UsageRecord[] | null>(null), [historyError, setHistoryError] = useState('');
  const rate = gramsPerMetre(spool.filament), quantity = Number(amount) * (unit === 'm' ? rate ?? NaN : 1);
  const kind = command?.kind ?? mode;
  const after = mode === 'correction' ? quantity : Math.max(0, spool.remainingGrams - quantity), shortfall = mode === 'usage' ? quantity - spool.remainingGrams : 0;
  const title = kind === 'correction' ? 'Correct remaining filament' : 'Record spool usage';
  const refreshHistory = () => usageHistory(opened.id).then((rows) => { setHistory(rows ?? []); setHistoryError(''); }).catch((e: Error) => { setHistory((rows) => rows ?? []); setHistoryError(e.message); });
  useEffect(() => { let active = true; void usageHistory(opened.id).then((rows) => { if (active) setHistory(rows ?? []); }).catch((e: Error) => { if (active) { setHistory([]); setHistoryError(e.message); } }); return () => { active = false; }; }, [opened.id]);
  const reload = async () => {
    await loadInventory();
    setBase(inventorySnapshot().revision);
    void refreshHistory();
  };
  const submit = async () => {
    if (busy || !latest) return;
    if (!command && (!amount.trim() || !Number.isFinite(quantity) || quantity < 0 || mode === 'usage' && quantity <= 0 || mode === 'correction' && quantity > spool.capacityGrams)) {
      setError(mode === 'usage' ? 'Enter the amount of filament used.' : `Enter a measured weight between zero and the spool’s ${grams(spool.capacityGrams)} capacity.`);
      return;
    }
    const request = command ?? { operationId: projectId(), spoolId: spool.id, expectedRevision: base, kind: mode, grams: Math.round(quantity * 1000000) / 1000000, note: note.trim() };
    setCommand(request); setBusy(true); setError('');
    try { await recordUsage(request); close(); }
    catch (reason) {
      const code = (reason as { code?: string }).code;
      setError(reason instanceof Error ? reason.message : String(reason));
      if (rejectedUsage(code)) setCommand(null);
      if (staleUsage(code)) await reload();
    }
    finally { setBusy(false); }
  };
  const discard = async () => {
    if (busy) return;
    forgetUsage(opened.id); setCommand(null); setError(''); setBusy(true);
    try { await reload(); } finally { setBusy(false); }
    setAmount(mode === 'correction' ? String((inventorySnapshot().document.spools.find((item) => item.id === opened.id) ?? spool).remainingGrams) : '');
  };
  const dismiss = () => { if (!busy) close(); };
  return <Modal size="m" label={title} onClose={dismiss}><ModalTitle title={title} onClose={dismiss} /><form onSubmit={(e) => { e.preventDefault(); void submit(); }}><ModalBody>
    <p><strong>{spool.name}</strong> · {spoolDescription(spool)}</p><p>{grams(spool.remainingGrams)} remaining</p>
    {!latest && <p className="modal-error" role="alert">This spool is no longer in your inventory.</p>}
    {command ? <>
      <p role="status">{command.kind === 'correction' ? `Confirm remaining filament of ${grams(command.grams)}. Retrying sets this balance once.` : `Confirm usage of ${grams(command.grams)}. Retrying records this usage once.`}</p>
      <p className="inventory-hint">This adjustment wasn’t confirmed. If you discard it, check the history: it may already have been recorded.</p>
    </> : <fieldset className="inventory-fields" disabled={busy || !latest}>
      <div className="inventory-form-pair"><label className="inventory-field"><span>{mode === 'usage' ? 'Filament used' : 'Measured remaining filament'}</span><input className="text" type="number" min="0" max={mode === 'correction' ? spool.capacityGrams : undefined} step="any" required data-autofocus value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
        <label className="inventory-field"><span>Unit</span><Dropdown aria-label="Filament quantity unit" value={unit} onValueChange={(next) => { setAmount(''); setUnit(next); }} options={[{ value: 'g', label: 'Grams' }, { value: 'm', label: 'Metres', disabled: !rate }]} /></label></div>
      {!rate && <p className="inventory-hint">Attach filament diameter and density to enable length conversion.</p>}
      <label className="inventory-field"><span>Note (optional)</span><input className="text" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      {amount.trim() && Number.isFinite(after) && <p role="status">Remaining after adjustment: {grams(after)}{shortfall > 0 && ` (${grams(shortfall)} more than the tracked balance; the spool will be marked empty)`}</p>}
    </fieldset>}
    <p className="inventory-hint">Record consumption or replace the balance with a measured weight. No printer connection or slice is required.</p>
    {error && <p className="modal-error" role="alert">{error}</p>}
    {command && <button type="button" className="btn" disabled={busy} onClick={() => void discard()}>Discard unconfirmed adjustment</button>}
    <details><summary>Usage history{history ? ` (${history.length})` : ''}</summary>{!history && <p role="status">Loading history…</p>}{historyError && <p className="modal-error">{historyError}</p>}<ul>{(history ?? []).map((row) => <li key={row.id}><time dateTime={new Date(row.at).toISOString()}>{new Date(row.at).toLocaleString()}</time> · {row.kind === 'correction' ? 'Correction' : 'Usage'}: {row.changes.filter((change) => change.spoolId === opened.id).map((change) => `${grams(change.beforeGrams)} → ${grams(change.afterGrams)}${change.shortfallGrams ? ` (${grams(change.shortfallGrams)} over the tracked balance)` : ''}`).join(', ')}{row.note && ` · ${row.note}`}</li>)}</ul></details>
  </ModalBody><ModalFooter><button type="button" className="btn" disabled={busy} onClick={close}>Close</button><button type="submit" className="btn-primary" disabled={busy || !latest || !command && (inventory.state !== 'ready' || inventory.pending)}>{busy ? 'Saving…' : command ? 'Retry adjustment' : 'Save adjustment'}</button></ModalFooter></form></Modal>;
}
