import type { PrinterRecord } from '../profiles/records';
import { layoutSetup, slotLabels } from '../printers/feeds';

export interface SpoolSlot { printerId: string; slotId: string }

export function spoolPlace(printers: readonly PrinterRecord[], row: SpoolSlot): string {
  const printer = printers.find((p) => p.id === row.printerId);
  if (!printer) return 'a removed printer';
  const setup = layoutSetup(printer), at = setup.slots.findIndex((slot) => slot.id === row.slotId);
  return `${printer.name}, ${at < 0 ? 'a removed slot' : slotLabels(setup, setup.model, setup.slots.length)[at].label}`;
}

export const liveSpoolSlot = (printers: readonly PrinterRecord[], row: SpoolSlot) =>
  printers.some((printer) => printer.id === row.printerId && !printer.archived && printer.slots.some((slot) => slot.id === row.slotId));
