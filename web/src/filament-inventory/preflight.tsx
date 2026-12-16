import { useEffect, useState } from 'react';
import { appUrl } from '../app-url';
import { serviceJson } from '../persist/service';
import { useStore } from '../state/store';
import { useInventory } from './store';
import { useSpoolAssignments } from './assignments';
import { grams } from './model';

export interface SpoolCheckIssue { code: string; confirm?: boolean; message: string }
export interface SpoolCheckSlot { filament: number; slotId?: string; place?: string; spoolId?: string; name?: string; tracked: boolean; grams: number; expected: { type?: string; color?: string }; loaded?: { type?: string; color?: string }; issues: SpoolCheckIssue[] }
export interface SpoolCheck { ready: boolean; checked: boolean; confirm?: string; revision: number; assignmentRevision: number; warnings: string[]; slots: SpoolCheckSlot[] }

const readable = (value: SpoolCheck | null | undefined): value is SpoolCheck => !!value && typeof value.ready === 'boolean' && Array.isArray(value.warnings) && Array.isArray(value.slots)
  && value.slots.every((row) => !!row && Number.isInteger(row.filament) && Array.isArray(row.issues)) && (value.ready || typeof value.confirm === 'string');

export const spoolConfirmations = (plan: SpoolCheck | null) => plan?.slots.flatMap((row) => row.issues.filter((issue) => issue.confirm).map((issue) => issue.message)) ?? [];

export function useSpoolPreflight(jobId: string | null | undefined, printer: string) {
  const [plan, setPlan] = useState<SpoolCheck | null>(null), [error, setError] = useState(''), [version, setVersion] = useState(0);
  const inventory = useInventory(), assignments = useSpoolAssignments();
  const job = useStore((s) => `${s.job.id ?? ''}:${s.job.state}:${s.job.stale ? 1 : 0}`);
  const sliced = useStore((s) => s.job.state === 'done' && !s.job.stale);
  const trays = useStore((s) => JSON.stringify(s.printerConnections.status[printer]?.trays));
  const spools = useStore((s) => JSON.stringify(s.slotSpools));
  const active = !!jobId && sliced;
  const key = `${jobId ?? ''}:${job}:${printer}:${inventory.revision}:${assignments.revision}:${trays}:${spools}:${version}`;
  const [readKey, setReadKey] = useState('');
  useEffect(() => {
    if (!active || !jobId) return;
    let live = true;
    const query = new URLSearchParams({ printer });
    for (const id of JSON.parse(spools) as (string | null)[]) query.append('spool', id ?? '');
    void serviceJson<SpoolCheck>(appUrl(`/api/jobs/${encodeURIComponent(jobId)}/spools?${query}`))
      .then((result) => { if (!readable(result)) throw new Error('The loaded spool check could not be read.'); if (live) { setPlan(result); setError(''); setReadKey(key); } })
      .catch((e: Error) => { if (live) { setPlan(null); setError(e.message); setReadKey(key); } });
    return () => { live = false; };
  }, [key, active]);
  const current = active && readKey === key;
  return { plan: current ? plan : null, error: current ? error : '', loading: active && !current, refresh: () => setVersion((v) => v + 1) };
}

export function SpoolPreflight({ check, manage }: { check: ReturnType<typeof useSpoolPreflight>; manage(): void }) {
  const plan = check.plan;
  return <section className="send-section" aria-label="Loaded spool check"><h3>Loaded spools</h3>
    {plan ? <>
      {plan.warnings.map((warning) => <p key={warning} className="send-meta">{warning}</p>)}
      {plan.slots.length > 0 && <ul>{plan.slots.map((row) => <li key={row.filament}>
        <strong>Filament {row.filament}</strong>{row.place ? ` · ${row.place}` : ''}: {row.name ?? 'No inventory spool'} · {grams(row.grams)}
        {row.issues.map((issue) => <p key={`${issue.code}:${issue.message}`} className={issue.confirm ? 'warning-text' : 'send-meta'}>{issue.message}</p>)}
      </li>)}</ul>}
      {!plan.ready && <p className="warning-text">Print will ask you to confirm these differences.</p>}
    </> : <p className={check.error ? 'warning-text' : 'send-meta'} role={check.error ? 'alert' : 'status'}>{check.error || (check.loading ? 'Checking loaded spools…' : 'Loaded spools are checked once slicing finishes.')}</p>}
    <button type="button" className="link" onClick={manage}>Manage loaded spools</button>{' · '}<button type="button" className="link" onClick={check.refresh}>Check again</button>
  </section>;
}
