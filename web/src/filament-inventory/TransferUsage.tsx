import { useEffect, useState } from 'react';
import { appUrl } from '../app-url';
import { jsonWrite, serviceJson } from '../persist/service';
import { confirmDialog } from '../components/Ask';
import type { Transfer } from '../flow/transfer';
import { acceptInventory, inventorySnapshot, loadInventory } from './store';
import { grams, type PrintRecord } from './model';

interface Status { revision: number; plan: { name: string; completed: boolean; error?: string; usage: { spoolId: string; name: string; grams: number }[] }; recorded: boolean; print: PrintRecord }
export function TransferUsage({ transfer, running = false }: { transfer: Transfer; running?: boolean }) {
  const [status, setStatus] = useState<Status | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [version, setVersion] = useState(0);
  const path = appUrl(`/api/printer-sends/${encodeURIComponent(transfer.id)}/usage`);
  useEffect(() => {
    if (!transfer.spoolTracking) return;
    let active = true;
    void serviceJson<Status>(path).then((result) => { if (active) { setStatus(result); setError(''); if (result?.recorded && result.revision > inventorySnapshot().revision && !inventorySnapshot().pending) void loadInventory(); } }).catch((e: Error) => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [path, transfer.spoolTracking, transfer.job_end, version]);
  if (!transfer.spoolTracking) return null;
  if (status?.recorded) return <span className="inventory-hint" role="status">Spool usage recorded · {grams(status.print.usage.reduce((total, row) => total + row.grams, 0))}</span>;
  const complete = status?.plan.completed || transfer.job_end === 'finished';
  const record = async () => {
    if (busy || running) return;
    if (!complete && !await confirmDialog('Record completed print', 'Confirm this print finished successfully. Its saved filament estimates will be deducted from the spools loaded when it was sent.', ['Record completed print', 'Cancel'])) return;
    setBusy(true); setError('');
    try {
      const result = await serviceJson<{ print: PrintRecord; revision: number; document: unknown }>(path, jsonWrite('POST', { confirmCompleted: true }));
      if (result?.print?.id !== transfer.id) throw new Error('The server did not confirm this recording. Retry this print’s usage.');
      acceptInventory(result); setVersion((v) => v + 1);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const eligible = transfer.start && transfer.state === 'done' && transfer.job_end !== 'failed' && transfer.job_end !== 'cancelled';
  return <div className="inventory-transfer-usage">
    {eligible && <button type="button" className="link" disabled={busy || running} onClick={() => void record()}>{busy ? 'Recording spool usage…' : complete ? 'Record print usage' : 'Confirm print completed and record usage'}</button>}
    {!eligible && transfer.state !== 'uploading' && transfer.state !== 'starting' && <span className="inventory-hint">Record any failed-print waste manually in spool inventory.</span>}
    {(error || status?.plan.error) && <p className="modal-error" role="alert">{error || status?.plan.error}</p>}
    {error && <button type="button" className="link" disabled={busy} onClick={() => setVersion((v) => v + 1)}>Check usage recording</button>}
  </div>;
}
