import type { State } from '../state/store';
import { slotColour } from '../profiles/filament-colour';

export const filamentColor = (s: State, extruder: number): string => s.slotSpoolProperties[extruder - 1]?.colour ?? slotColour(s, extruder - 1);
