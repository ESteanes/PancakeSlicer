import { useEffect, useId, useState } from 'react';
import { confirmDialog } from '../components/Ask';
import type { Transfer } from '../flow/transfer';
import { inventorySnapshot, loadInventory } from './store';
import { grams, type PrintRecord, type PrintUsage as Usage } from './model';
import { confirmTrackedPrint, forgetPartial, pendingPartial, recordPartialPrint, rejectedTracked, trackedPrint, type PartialUsage, type TrackedPrint } from './prints';

const total = (rows: { grams: number }[]) => rows.reduce((sum, row) => sum + row.grams, 0);
const tenth = (value: number) => Math.round(value * 10) / 10;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const errorCode = (error: unknown) => (error as { code?: string } | null)?.code;

export function recordedSummary(print: PrintRecord) {
  const parts = [`${print.outcome === 'partial' ? 'Partial print recorded' : 'Spool usage recorded'} · ${grams(total(print.usage))}`];
  const lost = total(print.missing ?? []);
  if (lost > 0) parts.push(`${grams(lost)} on deleted spools wasn’t deducted`);
  if (print.usage.some((row) => (row.shortfallGrams ?? 0) > 0)) parts.push('some spools are now empty');
  return parts.join(' · ');
}

function spoolsOf(usage: Usage[]) {
  const rows = new Map<string, Usage>();
  for (const row of usage) {
    const prior = rows.get(row.spoolId);
    rows.set(row.spoolId, { ...row, grams: (prior?.grams ?? 0) + row.grams });
  }
  return [...rows.values()];
}

function PartialForm({ usage, prefill, busy, submit, cancel }: { usage: Usage[]; prefill: number; busy: boolean; submit(rows: PartialUsage[]): void; cancel(): void }) {
  const [percent, setPercent] = useState(prefill), [edits, setEdits] = useState<Record<string, string>>({});
  const id = useId(), spools = spoolsOf(usage);
  const text = (row: Usage) => edits[row.spoolId] ?? String(tenth(row.grams * percent / 100));
  const rows = spools.map((row) => ({ spoolId: row.spoolId, grams: Number(text(row)) }));
  const invalid = rows.some((row) => !Number.isFinite(row.grams) || row.grams < 0 || row.grams > 1000000) || spools.some((row) => text(row).trim() === '');
  const setShare = (value: number) => { setPercent(Math.min(100, Math.max(0, Math.round(value)))); setEdits({}); };
  return <fieldset className="inventory-partial" disabled={busy}>
    <legend>How much of this print completed?</legend>
    <div className="inventory-partial-share">
      <input type="range" min={0} max={100} step={1} value={percent} aria-label="Share of the print that completed" onChange={(e) => setShare(Number(e.target.value))} />
      <label htmlFor={`${id}-percent`} className="inventory-partial-percent"><input id={`${id}-percent`} className="text" type="number" min={0} max={100} step={1} value={percent} onChange={(e) => setShare(Number(e.target.value) || 0)} />%</label>
    </div>
    <div className="inventory-print-table-wrap"><table className="inventory-print-table"><thead><tr><th>Spool</th><th>Sliced estimate</th><th>Used</th></tr></thead>
      <tbody>{spools.map((row) => <tr key={row.spoolId}><th scope="row">{row.name || 'Spool'}</th><td>{grams(row.grams)}</td>
        <td><input className="text inventory-partial-grams" type="number" min={0} step={0.1} aria-label={`Grams used from ${row.name || 'spool'}`} value={text(row)} onChange={(e) => setEdits((prior) => ({ ...prior, [row.spoolId]: e.target.value }))} /> g</td></tr>)}</tbody></table></div>
    <p className="inventory-hint">Only these amounts are deducted, and spools never go below zero. Use Correct remaining on a spool to adjust it later.</p>
    <div className="inventory-actions">
      <button type="button" className="btn-primary" disabled={busy || invalid} onClick={() => submit(rows)}>{busy ? 'Recording…' : 'Record usage'}</button>
      <button type="button" className="btn" disabled={busy} onClick={() => submit([])}>Nothing was used</button>
      <button type="button" className="btn" disabled={busy} onClick={cancel}>Cancel</button>
    </div>
  </fieldset>;
}

const reviewText: Record<string, string> = {
  superseded: 'A newer print started on this printer before this one reported finishing.',
  failed: 'The printer reported this print failed.',
  cancelled: 'This print was cancelled.',
  left_history: 'This print is no longer in the printer history.',
};

export function PrintUsage({ id, refresh = '', live = false, onResolved }: { id: string; refresh?: string; live?: boolean; onResolved?(print: PrintRecord): void }) {
  const [status, setStatus] = useState<TrackedPrint | null>(null), [error, setError] = useState(''), [code, setCode] = useState<string>();
  const [busy, setBusy] = useState(false), [version, setVersion] = useState(0), [editing, setEditing] = useState(false);
  const [waiting, setWaiting] = useState<PartialUsage[] | null>(() => pendingPartial(id));
  useEffect(() => {
    let active = true;
    void trackedPrint(id).then((result) => {
      if (!active) return;
      setStatus(result); setError(''); setCode(undefined);
      if (result.recorded) { forgetPartial(id); setWaiting(null); setEditing(false); }
      if (result.recorded && result.revision > inventorySnapshot().revision && !inventorySnapshot().pending) void loadInventory();
    }).catch((reason: unknown) => { if (active) { setError(message(reason)); setCode(errorCode(reason)); } });
    return () => { active = false; };
  }, [id, refresh, version]);
  if (code === 'inventory_print_untracked' && !status) return null;
  if (status?.recorded && status.print) return <span className="inventory-hint" role="status">{recordedSummary(status.print)}</span>;
  if (!status) return error ? <div className="inventory-transfer-usage"><p className="modal-error" role="alert">{error}</p>
    <button type="button" className="link" onClick={() => setVersion((v) => v + 1)}>Check usage recording</button></div> : null;
  if (status.state === 'void' || status.state === 'sending' || !status.plan) return null;
  const plan = status.plan, state = status.state;
  const run = async (work: () => Promise<PrintRecord>) => {
    setBusy(true); setError(''); setCode(undefined);
    try { const print = await work(); setWaiting(null); setEditing(false); onResolved?.(print); }
    catch (reason) { const failed = errorCode(reason); setError(message(reason)); setCode(failed); if (rejectedTracked(failed)) { forgetPartial(id); setWaiting(null); } }
    finally { setBusy(false); setVersion((v) => v + 1); }
  };
  const confirm = async () => {
    if (busy || live) return;
    if (state === 'printing' && !await confirmDialog('Record completed print', 'Confirm this print finished successfully. Its saved filament estimates will be deducted from the spools loaded when it was sent.', ['Record completed print', 'Cancel'])) return;
    await run(() => confirmTrackedPrint(id));
  };
  const record = (usage: PartialUsage[]) => { setWaiting(usage); void run(() => recordPartialPrint(id, usage)); };
  const hint = state === 'printing' ? 'Usage is recorded automatically when the printer reports this print finished.'
    : state === 'waiting' ? 'The printer hasn’t reported this print running yet. If it already ended, record how much of it printed.'
    : state === 'finished' ? 'The printer reported this print finished.'
    : state === 'review' ? `${reviewText[status.reason ?? ''] ?? 'This print didn’t report finishing.'} Record how much of it printed to settle its filament use.`
    : '';
  const prefill = state === 'finished' || state === 'unaccounted' || plan.completed ? 100 : 0;
  return <div className="inventory-transfer-usage">
    {hint && <span className="inventory-hint">{hint}</span>}
    {(state === 'unaccounted' && plan.error) && <p className="modal-error" role="alert">{plan.error}</p>}
    {waiting ? <div className="inventory-actions">
      <span className="inventory-hint">A recording of {grams(total(waiting))} is waiting to be confirmed.</span>
      <button type="button" className="link" disabled={busy} onClick={() => record(waiting)}>{busy ? 'Recording…' : 'Retry recording'}</button>
      <button type="button" className="link" disabled={busy} onClick={() => { forgetPartial(id); setWaiting(null); setVersion((v) => v + 1); }}>Discard (it may already be recorded)</button>
    </div> : editing ? <PartialForm usage={plan.usage} prefill={prefill} busy={busy} submit={record} cancel={() => setEditing(false)} />
      : <div className="inventory-actions">
        {state === 'printing' && <button type="button" className="link" disabled={busy || live} title={live ? 'The printer is still printing.' : undefined} onClick={() => void confirm()}>Confirm print completed</button>}
        {(state === 'finished' || state === 'unaccounted') && <button type="button" className="link" disabled={busy} onClick={() => void confirm()}>{busy ? 'Recording spool usage…' : state === 'unaccounted' ? 'Retry recording' : 'Record print usage'}</button>}
        <button type="button" className="link" disabled={busy} onClick={() => setEditing(true)}>{state === 'printing' ? 'Print didn’t finish…' : 'Record how much printed…'}</button>
      </div>}
    {error && <p className="modal-error" role="alert">{error}</p>}
  </div>;
}

export function TransferUsage({ transfer, running = false }: { transfer: Transfer; running?: boolean }) {
  if (!transfer.spool_tracking || !transfer.start || transfer.state === 'uploading' || transfer.state === 'starting') return null;
  if (transfer.state !== 'done') return <span className="inventory-hint">{transfer.total > 0 && transfer.sent >= transfer.total
    ? 'This print didn’t start, so no filament was used and there’s nothing to record.'
    : 'The file never reached the printer, so there’s nothing to record.'}</span>;
  return <PrintUsage id={transfer.id} refresh={`${transfer.job_end ?? ''}:${transfer.running ? 1 : 0}:${transfer.outcome ?? ''}`} live={running} />;
}
