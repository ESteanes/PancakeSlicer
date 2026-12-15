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
export const metres = (length: number) => `${length.toLocaleString(undefined, { maximumFractionDigits: 2 })} m`;
export const materialKey = (value: string) => value.trim().toUpperCase();
export const stockStatus = (spool: Spool) => spool.remainingGrams === 0 ? 'empty' : spool.remainingGrams <= spool.capacityGrams * 0.1 ? 'low' : 'available';
export const spoolColour = (spool: Spool) => spool.filament?.colour ?? '#808080';
export const spoolDescription = (spool: Spool) => spool.filament ? [spool.filament.brand, spool.filament.material, spool.filament.colourName].filter(Boolean).join(' · ') : 'No filament attached';
export const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(value) && value !== '.' && value !== '..';

export const validReferenceId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value) && value !== '.' && value !== '..';

export function migrateSpool(value: unknown): Spool {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid spool.');
  const data = value as Spool & Partial<FilamentProperties>;
  const { id, name, capacityGrams, remainingGrams, location } = data;
  const filament = data.filament ?? (data.material !== undefined ? {
    brand: data.brand!, material: data.material, colour: data.colour!, colourName: data.colourName!,
    diameterMm: data.diameterMm, densityGramsCm3: data.densityGramsCm3,
  } : undefined);
  return { id, name, capacityGrams, remainingGrams, location, ...(filament != null ? { filament } : {}) };
}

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
