import { useEffect, useState } from 'react';
import { appUrl } from '../app-url';
import { serviceJson } from '../persist/service';
import { useStore } from '../state/store';
import { useInventory } from './store';
import { useSpoolAssignments } from './assignments';
import { grams } from './model';

export interface SpoolCheck { ready: boolean; revision: number; assignmentRevision: number; slots: { filament: number; slotId: string; spoolId?: string; name?: string; grams: number; message?: string; expected: { type: string; color: string }; loaded?: { type: string; color: string } }[] }
export function useSpoolPreflight(jobId: string | null | undefined, printer: string) {
  const [plan, setPlan] = useState<SpoolCheck | null>(null), [error, setError] = useState(''), [version, setVersion] = useState(0);
  const inventory = useInventory(), assignments = useSpoolAssignments();
  const trays = useStore((s) => JSON.stringify(s.printerConnections.status[printer]?.trays));
  const key = `${jobId ?? ''}:${printer}:${inventory.revision}:${assignments.revision}:${trays}:${version}`;
  const [readKey, setReadKey] = useState('');
  useEffect(() => {
    if (!jobId) return;
    let active = true;
    setPlan(null); setError('');
    void serviceJson<SpoolCheck>(appUrl(`/api/jobs/${encodeURIComponent(jobId)}/spools?printer=${encodeURIComponent(printer)}`))
      .then((result) => { if (!result || !Array.isArray(result.slots) || typeof result.ready !== 'boolean') throw new Error('The loaded spool check could not be read.'); if (active) { setPlan(result); setReadKey(key); } })
      .catch((e: Error) => { if (active) { setError(e.message); setReadKey(key); } });
    return () => { active = false; };
  }, [key, jobId, printer]);
  return { plan: readKey === key ? plan : null, error: readKey === key ? error : '', refresh: () => setVersion((v) => v + 1) };
}

export function SpoolPreflight({ check, manage }: { check: ReturnType<typeof useSpoolPreflight>; manage(): void }) {
  return <section className="send-section" aria-label="Loaded spool check"><h3>Loaded spools</h3>
    {check.plan ? <ul>{check.plan.slots.map((row) => <li key={row.filament}>
      <strong>Filament {row.filament}</strong>: {row.expected.color} {row.expected.type} → {row.name ?? 'No spool loaded'} · {grams(row.grams)}
      {row.message && <p className="warning-text" role="alert">{row.message}</p>}
    </li>)}</ul> : <p className={check.error ? 'warning-text' : 'send-meta'} role={check.error ? 'alert' : 'status'}>{check.error || 'Checking loaded spools…'}</p>}
    <button type="button" className="link" onClick={manage}>Manage loaded spools</button>{' · '}<button type="button" className="link" onClick={check.refresh}>Check again</button>
  </section>;
}
