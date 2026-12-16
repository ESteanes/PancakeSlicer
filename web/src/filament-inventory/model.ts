export interface FilamentProperties {
  brand: string;
  material: string;
  colour: string;
  colourName: string;
  profileId?: string;
  diameterMm?: number;
  densityGramsCm3?: number;
}

export interface Spool {
  id: string;
  name: string;
  capacityGrams: number;
  remainingGrams: number;
  location: string;
  filament?: FilamentProperties;
}

export const grams = (weight: number) => `${weight.toLocaleString(undefined, { maximumFractionDigits: 1 })} g`;
export const materialKey = (value: string) => value.trim().toUpperCase();
export const stockStatus = (spool: Spool) => spool.remainingGrams === 0 ? 'empty' : spool.remainingGrams <= spool.capacityGrams * 0.1 ? 'low' : 'available';
export const spoolColour = (spool: Spool) => spool.filament?.colour ?? '#808080';
export const spoolDescription = (spool: Spool) => spool.filament ? [spool.filament.brand, spool.filament.material, spool.filament.colourName].filter(Boolean).join(' · ') : 'No filament attached';
export const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(value) && value !== '.' && value !== '..';

export const validReferenceId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value) && value !== '.' && value !== '..';

type Dimensions = Pick<FilamentProperties, 'diameterMm' | 'densityGramsCm3'>;
export function dimensionError(filament: Dimensions): string | null {
  if (filament.diameterMm !== undefined && (!Number.isFinite(filament.diameterMm) || filament.diameterMm <= 0 || filament.diameterMm > 10)) return 'Diameter must be greater than zero and no more than 10 mm.';
  if (filament.densityGramsCm3 !== undefined && (!Number.isFinite(filament.densityGramsCm3) || filament.densityGramsCm3 <= 0 || filament.densityGramsCm3 > 30)) return 'Density must be greater than zero and no more than 30 g/cm³.';
  return null;
}
export function gramsPerMetre(filament: Dimensions | undefined): number | null {
  if (!filament || dimensionError(filament) || filament.diameterMm === undefined || filament.densityGramsCm3 === undefined) return null;
  return Math.PI * (filament.diameterMm / 2) ** 2 * filament.densityGramsCm3;
}

export function spoolError(spool: Spool): string | null {
  if (!validId(spool.id)) return 'Invalid spool ID.';
  if (typeof spool.name !== 'string' || !spool.name.trim() || spool.name.length > 100) return 'Spool name is required (up to 100 characters).';
  if (typeof spool.location !== 'string' || spool.location.length > 200) return 'Location must be at most 200 characters.';
  if (!Number.isFinite(spool.capacityGrams) || spool.capacityGrams <= 0 || spool.capacityGrams > 1000000) return 'Capacity must be greater than zero and no more than 1,000,000 g.';
  if (!Number.isFinite(spool.remainingGrams) || spool.remainingGrams < 0 || spool.remainingGrams > spool.capacityGrams) return 'Remaining weight must be between zero and the spool capacity.';
  const filament = spool.filament;
  if (filament === undefined) return null;
  if (!filament || typeof filament !== 'object' || Array.isArray(filament)) return 'Invalid filament properties.';
  for (const key of ['material', 'colourName'] as const) if (typeof filament[key] !== 'string' || !filament[key].trim() || filament[key].length > 100) return 'Material and colour name are required (up to 100 characters).';
  if (typeof filament.brand !== 'string' || filament.brand.length > 100) return 'Brand must be at most 100 characters.';
  if (typeof filament.colour !== 'string' || !/^#[\da-f]{6}$/i.test(filament.colour)) return 'Enter a 6-digit HEX colour, such as #FF6B00.';
  if (filament.profileId !== undefined && !validReferenceId(filament.profileId)) return 'Invalid filament profile ID.';
  return dimensionError(filament);
}

export interface FilamentUsage { slot: number; grams: number }
export interface SpoolAssignment { slot: number; spoolId: string }
export interface PrintRequest { printId: string; jobId: string; name: string; expectedRevision: number; assignments: SpoolAssignment[] }
export interface PrintUsage { spoolId: string; name: string; grams: number; shortfallGrams?: number }
export interface PrintRecord { id: string; jobId: string; sliceId?: string; name: string; at: number; outcome?: 'completed' | 'partial'; usage: PrintUsage[]; missing?: PrintUsage[] }

export function sliceFilamentUsage(record: unknown): FilamentUsage[] | null {
  const rows = (record as { statistics?: { per_extruder?: unknown } } | null)?.statistics?.per_extruder;
  if (!Array.isArray(rows) || !rows.length || rows.length > 256) return null;
  const seen = new Set<number>(), usage: FilamentUsage[] = [];
  for (const row of rows) {
    if (!row || !Number.isInteger(row.extruder_id) || row.extruder_id < 0 || row.extruder_id > 255 || seen.has(row.extruder_id)
      || typeof row.used_filament_g !== 'number' || !Number.isFinite(row.used_filament_g) || row.used_filament_g < 0 || row.used_filament_g > 1000000) return null;
    seen.add(row.extruder_id);
    if (row.used_filament_g > 0) usage.push({ slot: row.extruder_id, grams: row.used_filament_g });
  }
  return usage.length ? usage.sort((a, b) => a.slot - b.slot) : null;
}

export function spoolUsage(usage: FilamentUsage[], assignments: SpoolAssignment[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const row of usage) {
    const id = assignments.find((assignment) => assignment.slot === row.slot)?.spoolId;
    if (id) totals.set(id, (totals.get(id) ?? 0) + row.grams);
  }
  return new Map([...totals].map(([id, weight]) => [id, Math.ceil(weight * 1000) / 1000]));
}
