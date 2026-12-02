import { getState, subscribeStore, toast, type State } from '../state/store';
import { commitRecords } from './transactions';
import { recordWithStrip, stripOf, type Strip } from './slots';
import type { FlushingRecord, PrinterRecord } from './records';

export function writeStrip(strip: Strip, label = 'Printer setup', s: State = getState(), flushing?: FlushingRecord): boolean {
  let record;
  try {
    record = recordWithStrip(s, strip);
  } catch (e) {
    toast('slot_writes_failed', { detail: (e as Error).message });
    return false;
  }
  if (record) commitRecords([{ kind: 'printer', record: flushing ? { ...record, flushing } : record }], { label, optimistic: true })
    .catch((e: unknown) => toast('slot_write_not_saved', { label, detail: e instanceof Error ? e.message : String(e) }));
  return true;
}

export const editStrip = (edit: (strip: Strip) => Strip, label?: string) => { writeStrip(edit(stripOf(getState())), label); };

export function adoptStrip(record: PrinterRecord, base: PrinterRecord, current: () => boolean): void {
  const write = () => {
    if (current()) void commitRecords([{ kind: 'printer', record, base }], { label: 'Undo', optimistic: true })
      .catch((e: unknown) => toast('slot_write_not_saved', { label: 'Undo', detail: e instanceof Error ? e.message : String(e) }));
  };
  if (getState().profileLibraryLoad.state === 'ready') { write(); return; }
  const stop = subscribeStore(() => { if (!current()) { stop(); return; } if (getState().profileLibraryLoad.state !== 'ready') return; stop(); write(); });
}
