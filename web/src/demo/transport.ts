import { LIBRARY_SCHEMA, type LibraryRecords } from '../profiles/records';
import type { DemoCatalog } from './resolver';
import { NO_ENGINE, SAMPLE_JOB } from './config';
import { GITHUB_URL } from '../build-info';
import { liveSpoolSlot, spoolPlace } from '../filament-inventory/place';
import { sliceFilamentUsage, spoolError, spoolUsage, validId, validReferenceId, type PrintRecord, type Spool, type SpoolAssignment } from '../filament-inventory/model';
type Row = Record<string, any>;
interface Seed { library: LibraryRecords; preferences: Row; session: Row; printCatalog: Row[]; projects: Row[] }
interface DemoState { library: LibraryRecords; preferences: Row; session: Row; projects: Record<string, Row>; drafts: Record<string, Row>;
  spoolAssignments?: { revision: number; document: { assignments: { printerId: string; slotId: string; spoolId: string }[] } };
  spoolAssignmentOperations?: Record<string, { digest: string; response: Row }>;
  spoolUsage?: Record<string, Row>;
  inventoryPrints?: Record<string, PrintRecord & { digest: string }>;
  inventory?: Row; inventoryOperations?: Record<string, { input: string; response: Row }>;
  assets: Record<string, string>; versions: Record<string, Row[]>; folders: Row[]; folderRevision: number }
type Resolve = (library: LibraryRecords, body: unknown, options: unknown, catalog: DemoCatalog) => Promise<unknown>;
let hooks: { notice?(code: 'demo_storage_full'): void; resolve?: Resolve; slotOffer?: Resolve } = {};
export const configureDemo = (value: typeof hooks) => { hooks = value; };
const STORAGE = 'pancake.demo.v1';
const files = import.meta.glob(['./fixtures/*', './fixtures/assets/*', './fixtures/sample/*'], { eager: true, query: '?url&no-inline', import: 'default' }) as Record<string, string>;
const nativeFetch = globalThis.fetch.bind(globalThis), mainThread = typeof window !== 'undefined';
let installed = false, seedRead: Promise<Seed> | undefined, stateRead: Promise<DemoState> | undefined;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const missing = () => json({ error: 'This item isn\'t available in the live demo.' }, 404);
const assetUrl = (name: string) => { const url = files[`./fixtures/${name}`]; if (!url) throw new Error(`Oops! Demo sample not found: ${name}`); return url; };
async function compressed(name: string) {
  const response = await nativeFetch(assetUrl(name));
  if (!response.ok || !response.body) throw new Error(`Oops! Couldn't load demo sample: ${name}`);
  return new Response(response.body.pipeThrough(new DecompressionStream('gzip')));
}
const sampleAsset = (key: string) => files[`./fixtures/assets/${key}.gz`] ? compressed(`assets/${key}.gz`) : null;
const seed = () => seedRead ??= compressed('seed.json.gz').then(r => r.json() as Promise<Seed>);
const later = <T,>(name: string) => { let read: Promise<T> | undefined; return () => read ??= compressed(name).then(r => r.json() as Promise<T>); };
const covers = later<Record<string, string>>('covers.json.gz'), engine = later<{ health: Row; options: Row; tooltips: Row }>('sample/engine.json.gz');
const sampleStatus = later<Row>('sample/status.json.gz');
const sampleProject = later<{ project: string }>('sample/project.json.gz');
let sampleLines: Promise<string[]> | undefined;
async function sampleJob(action: string | undefined, url: URL, signal: AbortSignal): Promise<Response> {
  const status = { ...await sampleStatus(), id: SAMPLE_JOB, download_url: `/api/jobs/${SAMPLE_JOB}/download`, events_url: `/api/jobs/${SAMPLE_JOB}/events` };
  if (!action) return json(status);
  if (action === 'events') {
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      if (!signal.aborted) controller.enqueue(new TextEncoder().encode(`id: 0\nevent: done\ndata: ${JSON.stringify(status)}\n\n`));
      controller.close();
    } });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  }
  if (action === 'moves') return compressed('sample/moves.gz');
  if (action === 'download') return compressed('sample/gcode.gz');
  if (action === 'surface-grid') return compressed('sample/surface.json.gz');
  if (action === 'transitions') return json([]);
  if (action === 'gcode-lines') {
    const lines = await (sampleLines ??= compressed('sample/gcode.gz').then(r => r.text()).then(t => t.split('\n')));
    const at = Number(url.searchParams.get('block') ?? 0) * 1024;
    return json({ total: lines.length, lines: lines.slice(at, at + 1024) });
  }
  return json({ error: NO_ENGINE }, 503);
}
let catalogRead: Promise<DemoCatalog> | undefined;
const catalog = () => catalogRead ??= compressed('catalog.json.gz').then(r => r.json() as Promise<DemoCatalog>);
const current = (library: LibraryRecords): LibraryRecords => Number(library.schema) === 13 ? { ...library, schema: LIBRARY_SCHEMA } : library;
function initial(s: Seed): DemoState { return structuredClone({ library: current(s.library), preferences: s.preferences, session: s.session,
  projects: Object.fromEntries(s.projects.map(p => [p.meta.id, p])), drafts: {}, assets: {}, versions: {}, folders: [], folderRevision: 0 }); }
async function state(): Promise<DemoState> {
  return stateRead ??= seed().then(s => {
    if (mainThread) { try { const saved = sessionStorage.getItem(STORAGE); if (saved) { const data = JSON.parse(saved) as DemoState; return { ...data, library: current(data.library) }; } } catch {  } }
    return initial(s);
  });
}
function save(s: DemoState) {
  if (!mainThread) return;
  try { sessionStorage.setItem(STORAGE, JSON.stringify(s)); }
  catch { hooks.notice?.('demo_storage_full'); }
}
export async function resetDemo() {
  const next = initial(await seed());
  next.preferences = { revision: 0, document: {} };
  next.session = { revision: 0, document: { demoOnboarding: true } };
  stateRead = Promise.resolve(next); save(next);
}
// Firefox has no Request.body, so read the payload through blob() in every browser.
async function body(request: Request): Promise<Row> {
  const blob = await request.blob();
  const text = request.headers.get('content-encoding') === 'gzip'
    ? await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text() : await blob.text();
  return text ? JSON.parse(text) : {};
}
function version(s: DemoState, id: string) {
  const p = s.projects[id]; if (!p) return null;
  const list = s.versions[id] ??= []; let v = list.at(-1);
  if (!v || v.revision !== p.meta.revision) {
    v = { id: list.length + 1, revision: p.meta.revision, at: p.meta.savedAt, until: p.meta.savedAt, name: p.meta.name,
      objects: p.meta.objects, record: String(p.meta.revision), change: [{ label: list.length ? 'Edited' : 'Created' }], project: structuredClone(p) }; list.push(v);
  }
  return v;
}
async function base64(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer()), pieces: string[] = [];
  for (let at = 0; at < bytes.length; at += 16384) pieces.push(String.fromCharCode(...bytes.subarray(at, at + 16384)));
  return btoa(pieces.join(''));
}
function printerEntry(p: Row, captured: Record<string, string>) {
  const defaults = (p.variants as Row[]).filter(v => v.default), first = defaults.find(v => v.nozzle === '0.4') ?? defaults[0];
  const shot = captured[`printer-catalog/covers/${p.vendor}/${p.id}`], values = { ...p.base, ...first?.values };
  const area = String(values.printable_area ?? '').split(',').map(pt => pt.split('x').map(Number));
  const span = (k: 0 | 1) => Math.max(...area.map(a => a[k])) - Math.min(...area.map(a => a[k]));
  return { id: p.id, vendor: p.vendor, vendorName: p.vendor_name || p.vendor, family: p.model?.family, bed: area.length > 2 ? `${span(0)}x${span(1)}x${values.printable_height}` : undefined,
    cover: shot ? `data:image/png;base64,${shot}` : undefined, extruders: String(values.nozzle_diameter ?? '0.4').split(',').length,
    nozzles: defaults.map(v => String(v.nozzle)).sort((a, b) => Number(a) - Number(b)) };
}
const from64 = (value: string) => new Response(Uint8Array.from(atob(value), c => c.charCodeAt(0)));
function inventorySpool(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { id, name, capacityGrams, remainingGrams, location, filament } = value as Row;
  const spool: Row = { id, name, capacityGrams, remainingGrams, location };
  if (filament == null) return spool;
  if (typeof filament !== 'object' || Array.isArray(filament)) return { ...spool, filament };
  const { brand, material, colour, colourName, profileId, diameterMm, densityGramsCm3 } = filament as Row;
  return { ...spool, filament: { brand, material, colour, colourName, ...(profileId !== '' && profileId != null ? { profileId } : {}),
    ...(diameterMm != null ? { diameterMm } : {}), ...(densityGramsCm3 != null ? { densityGramsCm3 } : {}) } };
}
function inventoryDocument(value: unknown): { spools: Spool[] } | string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Inventory must be a JSON object with a spools list.';
  const raw = (value as Row).spools;
  if (raw == null) return 'Inventory must contain a spools list.';
  if (!Array.isArray(raw)) return 'Inventory field spools must be a list.';
  if (raw.length > 10000) return 'Inventory can hold up to 10,000 spools.';
  const spools = raw.map(inventorySpool), ids = new Set<string>();
  for (const spool of spools) {
    if (!spool || typeof spool !== 'object' || Array.isArray(spool)) return 'Each spool must be an object.';
    const invalid = spoolError(spool as Spool);
    if (invalid) return invalid;
    if (ids.has((spool as Spool).id)) return 'Each spool must have a unique, valid ID and a name of up to 100 characters.';
    ids.add((spool as Spool).id);
  }
  return { spools: spools as Spool[] };
}
async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url), path = decodeURIComponent(url.pathname).slice(5), method = request.method, data = await seed();
  if (path === 'healthz') return json((await engine()).health);
  if (path === 'update') return json({ release: null });
  if (path === 'options') return json({ ...(await engine()).options, devReset: false });
  if (path === 'options/tooltips') return json((await engine()).tooltips);
  if (path === 'print-catalog') return json(data.printCatalog);
  if (path.startsWith('catalog/')) {
    const [, kind, id] = path.split('/') as [string, keyof Omit<DemoCatalog, 'version'>, string | undefined], c = await catalog(), list = c[kind];
    if (!Array.isArray(list)) return missing();
    if (id === undefined) {
      const shots = kind === 'printers' ? await covers() : {};
      return json({ version: c.version, [kind]: list.map(p => kind === 'printers' ? printerEntry(p, shots) : { id: p.id, brand: p.brand, type: p.type }) });
    }
    const line = list.find(p => p.id === id); return line ? json(line) : missing();
  }
  if (path === 'user-heads' || path === 'printer-sends') return json([]);
  if (path === 'emboss-fonts') return json({ fonts: [] });
  if (path === 'printer-connections') return json({ enabled: true, connections: [] });
  if (path.startsWith('printer-connections/')) return json({ error: 'Not available in demo mode' }, 400);
  if (path.startsWith('project-leases/')) return json({ granted: true, heartbeatMs: 60000 });
  if (path.startsWith('handy-models/')) {
    const model = path.slice('handy-models/'.length).toLowerCase();
    const sample = data.projects.find(p => /benchy/.test(model) ? /benchy/i.test(p.meta.name) : /cube/i.test(p.meta.name));
    const key = sample?.doc.objects[0]?.source;
    return (key && sampleAsset(key)) || missing();
  }
  if (path === 'about') return json({ name: 'PancakeSlicer Demo', version: 'Client-side demo', source_url: GITHUB_URL, source_configured: true, license: 'AGPL-3.0', revision: (await engine()).health.server_revision });
  const s = await state();
  if (path === 'resolve' || path === 'slot-offer') {
    const run = path === 'resolve' ? hooks.resolve : hooks.slotOffer;
    if (!run) return json({ error: 'The demo resolver only runs right here on the page.' }, 500);
    try { return json(await run(s.library, await body(request), (await engine()).options.options, await catalog())); }
    catch (error) { return json({ error: error instanceof Error ? error.message : String(error) }, 500); }
  }
  if (path === 'library') {
    if (method === 'GET') return json({ document: s.library, problems: {}, notices: [] });
    const input = await body(request); s.library = { ...input.document, revision: input.expectedRevision + 1 };
    if (s.spoolAssignments) {
      const kept = s.spoolAssignments.document.assignments.filter(row => liveSpoolSlot(s.library.printers ?? [], row));
      if (kept.length !== s.spoolAssignments.document.assignments.length) s.spoolAssignments = { revision: s.spoolAssignments.revision + 1, document: { assignments: kept } };
    }
    save(s);
    return json({ revision: s.library.revision, operationId: input.operationId, document: s.library, problems: {}, notices: [] });
  }
  if (path === 'session' || path === 'preferences') {
    if (method === 'GET') return json(s[path]);
    const input = await body(request); s[path] = { revision: input.expectedRevision + 1, document: input.document }; save(s);
    return json({ revision: s[path].revision, operationId: input.operationId });
  }
  if (path === 'spool-assignments') {
    const saved = s.spoolAssignments ?? { revision: 0, document: { assignments: [] } };
    const printers = s.library.printers ?? [];
    const failure = (status: number, code: string, error: string, recovery: string, revision = saved.revision) => json({ error, name: code === 'revision_conflict' ? 'ProjectConflictError' : 'WorkspaceError', code, recovery, revision }, status);
    if (method === 'GET') return json({ revision: saved.revision, document: { assignments: saved.document.assignments.filter(row => liveSpoolSlot(printers, row)) } });
    if (method !== 'PUT') return json({ error: 'Method not allowed.' }, 405);
    const input = await body(request);
    if (!validId(input.operationId) || !validReferenceId(input.printerId) || !validReferenceId(input.slotId) || input.spoolId !== '' && !validId(input.spoolId) || !Number.isSafeInteger(input.expectedRevision)) return failure(400, 'invalid_spool_assignment', 'Provide a printer slot, optional spool, revision and operation ID.', 'review_spool', 0);
    const digest = JSON.stringify(input), prior = s.spoolAssignmentOperations?.[input.operationId];
    if (prior) return prior.digest === digest ? json(prior.response) : failure(409, 'operation_conflict', 'Heads up — this operationId was already used for different data.', 'reload_and_reapply', 0);
    if (input.expectedRevision !== saved.revision) return failure(409, 'revision_conflict', 'Loaded spools changed. Refresh before changing this slot.', 'reload_and_reapply');
    const here = (row: { printerId: string; slotId: string }) => row.printerId === input.printerId && row.slotId === input.slotId;
    if (!input.spoolId && !saved.document.assignments.some(here)) return json({ ...saved, operationId: input.operationId, changed: false });
    let rows = saved.document.assignments;
    if (input.spoolId) {
      if (!printers.some(p => p.id === input.printerId && !p.archived && p.slots.some(slot => slot.id === input.slotId))) return failure(409, 'spool_slot_missing', 'This printer slot no longer exists. Refresh the printer.', 'review_spool');
      const other = rows.find(row => row.spoolId === input.spoolId && !here(row) && liveSpoolSlot(printers, row));
      if (other) return failure(409, 'spool_already_loaded', `This spool is already loaded in ${spoolPlace(printers, other)}. Unload it there before moving it.`, 'unload_spool');
      if (!s.inventory?.document.spools.some((spool: Spool) => spool.id === input.spoolId)) return failure(409, 'inventory_spool_missing', 'The selected spool no longer exists.', 'reload_and_reapply');
      rows = rows.filter(row => liveSpoolSlot(printers, row));
    }
    const assignments = rows.filter(row => !here(row));
    if (input.spoolId) assignments.push({ printerId: input.printerId, slotId: input.slotId, spoolId: input.spoolId });
    s.spoolAssignments = { revision: saved.revision + 1, document: { assignments } };
    const response = { ...s.spoolAssignments, operationId: input.operationId, changed: true };
    s.spoolAssignmentOperations ??= {}; s.spoolAssignmentOperations[input.operationId] = { digest, response };
    const ids = Object.keys(s.spoolAssignmentOperations);
    for (const id of ids.slice(0, Math.max(0, ids.length - 100))) delete s.spoolAssignmentOperations[id];
    save(s);
    return json(response);
  }
  if (path === 'filament-inventory/usage') {
    const records: Record<string, Row> = s.spoolUsage ?? {};
    const failure = (status: number, code: string, error: string, recovery: string, revision = 0) => json({ error, name: code === 'revision_conflict' ? 'ProjectConflictError' : 'WorkspaceError', code, recovery, revision }, status);
    const visible = ({ digest: _, ...row }: Row) => row;
    if (method === 'GET') {
      const spoolId = url.searchParams.get('spoolId');
      return json(Object.values(records).filter(row => !spoolId || row.changes.some((change: Row) => change.spoolId === spoolId))
        .sort((a, b) => (b.sequence ?? 0) - (a.sequence ?? 0) || b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).map(visible));
    }
    if (method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
    const input = await body(request);
    if (!validId(input.operationId) || !validId(input.spoolId) || !['usage', 'correction'].includes(input.kind) || input.kind === 'correction' && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) || !Number.isFinite(input.grams) || input.grams < 0 || input.kind === 'usage' && input.grams === 0 || input.grams > 1000000 || typeof input.note !== 'string' || input.note.length > 500)
      return failure(400, 'invalid_spool_usage', 'Provide a spool, amount, usage or correction, inventory revision and operation ID.', 'review_spool');
    const digest = JSON.stringify([input.spoolId, input.kind, input.grams, input.note]), prior = records[input.operationId];
    const inventory = s.inventory ?? { revision: 0, document: null };
    if (prior) return prior.digest === digest ? json({ usage: visible(prior), ...inventory }) : failure(409, 'spool_usage_conflict', 'This usage ID was already recorded with different details.', 'review_spool', inventory.revision);
    if (input.kind === 'correction' && inventory.revision !== input.expectedRevision) return failure(409, 'revision_conflict', 'Inventory changed. Review the latest balance and save again.', 'reload_and_reapply', inventory.revision);
    const spools: Spool[] = structuredClone(inventory.document?.spools ?? []), spool = spools.find(row => row.id === input.spoolId);
    if (!spool) return failure(409, 'inventory_spool_missing', 'A selected spool no longer exists. Reload inventory.', 'reload_and_reapply', inventory.revision);
    const before = spool.remainingGrams, change: Row = { spoolId: spool.id, name: spool.name, beforeGrams: before, afterGrams: 0, requestedGrams: input.grams };
    if (input.kind === 'correction') {
      change.afterGrams = Math.round(input.grams * 1000000) / 1000000;
      if (change.afterGrams > spool.capacityGrams) return failure(409, 'remaining_exceeds_capacity', `Measured remaining filament can’t exceed ${spool.name}’s capacity of ${spool.capacityGrams} g.`, 'review_spool', inventory.revision);
    } else {
      change.afterGrams = Math.round((before - input.grams) * 1000000) / 1000000;
      if (change.afterGrams < 0) { change.shortfallGrams = Math.round(-change.afterGrams * 1000000) / 1000000; change.afterGrams = 0; }
    }
    spool.remainingGrams = change.afterGrams;
    const sequence = Math.max(0, ...Object.values(records).map(row => row.sequence ?? 0)) + 1;
    const usage = { id: input.operationId, kind: input.kind, note: input.note, at: Date.now(), sequence, digest, changes: [change] };
    s.spoolUsage = { ...records, [input.operationId]: usage };
    s.inventory = { revision: inventory.revision + 1, document: { spools } }; save(s);
    return json({ usage: visible(usage), ...s.inventory });
  }
  if (path === 'filament-inventory/prints') {
    const failure = (status: number, code: string, error: string, recovery: string, revision = 0) => json({ error, name: code === 'revision_conflict' ? 'ProjectConflictError' : 'WorkspaceError', code, recovery, revision }, status);
    if (method === 'GET') {
      const jobId = url.searchParams.get('jobId');
      const identity = jobId === SAMPLE_JOB ? String((await sampleStatus()).slice_id ?? SAMPLE_JOB) : jobId;
      return json(Object.values(s.inventoryPrints ?? {}).filter(row => !jobId || row.jobId === jobId || (row.sliceId ?? row.jobId) === identity).sort((a, b) => b.at - a.at));
    }
    if (method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
    const input = await body(request), assignments = input.assignments as SpoolAssignment[];
    const inventory = s.inventory ?? { revision: 0, document: null };
    if (!validId(input.printId) || !validId(input.jobId) || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 200 || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
      || !Array.isArray(assignments) || !assignments.length || assignments.length > 256 || assignments.some(row => !row || !Number.isInteger(row.slot) || row.slot < 0 || row.slot > 255 || !validId(row.spoolId)) || new Set(assignments.map(row => row.slot)).size !== assignments.length)
      return failure(400, 'invalid_inventory_print', 'Provide a print ID, slice, name, inventory revision and spool assignments.', 'review_print');
    const key = `manual.${input.printId}`;
    const digest = JSON.stringify([input.jobId, input.name, [...assignments].sort((a, b) => a.slot - b.slot)]);
    const replay = () => {
      const prior = s.inventoryPrints?.[key];
      return prior ? prior.digest === digest ? json({ print: prior, ...(s.inventory ?? inventory) }) : failure(409, 'inventory_print_conflict', 'This print was already recorded with different spool assignments.', 'review_spool', inventory.revision) : null;
    };
    const first = replay(); if (first) return first;
    const result = input.jobId === SAMPLE_JOB ? await sampleStatus() : null, usage = result?.state === 'done' ? sliceFilamentUsage(result.record) : null;
    if (!result || !usage) return failure(410, 'inventory_slice_unavailable', 'Open the saved slice or slice the plate again before recording this print.', 'open_saved_slice', inventory.revision);
    const again = replay(); if (again) return again;
    if (!inventory.document) return failure(409, 'inventory_spool_missing', 'A selected spool no longer exists. Reload inventory.', 'reload_and_reapply', inventory.revision);
    const colour = (value: unknown) => { const text = String(value ?? '').trim().replace(/^#/, '').slice(0, 8); const hex = text.length === 8 ? text.slice(0, 6) : text; return /^[0-9a-f]{6}$/i.test(hex) ? `#${hex.toUpperCase()}` : ''; };
    const requirements: { material?: string; colour?: string; profileId?: string }[] = Array.isArray(result.request?.spoolRequirements) ? result.request.spoolRequirements : [];
    const spools: Spool[] = structuredClone(inventory.document.spools ?? []);
    for (const row of usage) {
      const spoolId = assignments.find(assignment => assignment.slot === row.slot)?.spoolId;
      if (!spoolId) return failure(400, 'invalid_inventory_print', 'Choose a spool for every filament used by the slice.', 'review_print', inventory.revision);
      const spool = spools.find(item => item.id === spoolId);
      if (!spool) return failure(409, 'inventory_spool_missing', 'A selected spool no longer exists. Reload inventory.', 'reload_and_reapply', inventory.revision);
      const expected = requirements[row.slot];
      if (expected && (!spool.filament || spool.filament.material.trim().toUpperCase() !== String(expected.material ?? '').trim().toUpperCase() || colour(spool.filament.colour) !== colour(expected.colour) || !!spool.filament.profileId && spool.filament.profileId !== expected.profileId))
        return failure(409, 'invalid_inventory_print', `The spool for filament ${row.slot + 1} does not match the saved slice’s material, colour and profile.`, 'review_print', inventory.revision);
    }
    if (usage.length !== assignments.length) return failure(400, 'invalid_inventory_print', 'Spool assignments must match the slice’s used filaments.', 'review_print', inventory.revision);
    if (input.expectedRevision !== inventory.revision) return failure(409, 'revision_conflict', 'Inventory changed. Review the latest balance and save again.', 'reload_and_reapply', inventory.revision);
    const totals = spoolUsage(usage, assignments), deductions: PrintRecord['usage'] = [], changes: Row[] = [];
    for (const spool of spools) {
      const weight = totals.get(spool.id);
      if (weight === undefined) continue;
      const change: Row = { spoolId: spool.id, name: spool.name, beforeGrams: spool.remainingGrams, afterGrams: Math.round((spool.remainingGrams - weight) * 1000000) / 1000000, requestedGrams: weight };
      if (change.afterGrams < 0) { change.shortfallGrams = Math.round(-change.afterGrams * 1000000) / 1000000; change.afterGrams = 0; }
      spool.remainingGrams = change.afterGrams;
      deductions.push({ spoolId: spool.id, name: spool.name, grams: weight, ...(change.shortfallGrams ? { shortfallGrams: change.shortfallGrams } : {}) });
      changes.push(change);
    }
    const sliceId = String(result.slice_id ?? SAMPLE_JOB);
    const record = { id: key, jobId: input.jobId, sliceId, name: input.name, at: Date.now(), outcome: 'completed' as const, usage: deductions, digest };
    const sequence = Math.max(0, ...Object.values(s.spoolUsage ?? {}).map(row => row.sequence ?? 0)) + 1;
    s.inventory = { revision: inventory.revision + 1, document: { spools } };
    s.spoolUsage ??= {}; s.spoolUsage[`print.${key}`] = { id: `print.${key}`, kind: 'print', note: input.name, at: record.at, sequence, changes, digest };
    s.inventoryPrints ??= {}; s.inventoryPrints[key] = record;
    save(s);
    return json({ print: record, ...s.inventory });
  }
  if (path === 'filament-inventory') {
    const inventory = s.inventory ?? { revision: 0, document: { spools: [] } };
    if (method === 'GET') return json(inventory);
    if (method !== 'PUT') return json({ error: 'Method not allowed.' }, 405);
    const input = await body(request), document = inventoryDocument(input.document);
    if (typeof document === 'string') return json({ error: document, code: 'invalid_inventory', recovery: 'correct_inventory' }, 400);
    if (!input.operationId || typeof input.operationId !== 'string' || input.operationId.length > 200) return json({ error: 'We need a stable operationId to retry safely.', code: 'operation_required', recovery: 'retry_same_operation' }, 400);
    const receipt = s.inventoryOperations?.[input.operationId], encoded = JSON.stringify({ operationId: input.operationId, expectedRevision: input.expectedRevision, document });
    if (receipt) return receipt.input === encoded ? json(receipt.response) : json({ error: 'Heads up — this operationId was already used for different data.', code: 'operation_conflict', recovery: 'reload_and_reapply' }, 409);
    if (input.expectedRevision !== inventory.revision) return json({ error: 'Heads up — someone else changed saved filament-inventory. Reload before applying your changes!', code: 'revision_conflict', recovery: 'reload_and_reapply', ...inventory }, 409);
    const loaded = s.spoolAssignments?.document.assignments.find(row => !document.spools.some(spool => spool.id === row.spoolId) && liveSpoolSlot(s.library.printers ?? [], row));
    if (loaded) return json({ error: `${(inventory.document.spools as Spool[]).find(spool => spool.id === loaded.spoolId)?.name ?? 'This spool'} is loaded in ${spoolPlace(s.library.printers ?? [], loaded)}. Unload it there before deleting it.`, name: 'WorkspaceError', code: 'spool_is_loaded', recovery: 'unload_spool', revision: inventory.revision }, 409);
    if ((inventory.document.spools as Spool[]).some(old => document.spools.some(spool => spool.id === old.id && spool.remainingGrams !== old.remainingGrams))) return json({ error: 'Use Record usage or Correct remaining to change an existing spool’s balance.', name: 'WorkspaceError', code: 'spool_balance_changed', recovery: 'record_spool_usage', revision: inventory.revision }, 409);
    const response = { revision: inventory.revision + 1, operationId: input.operationId };
    s.inventory = { revision: response.revision, document };
    s.inventoryOperations ??= {};
    s.inventoryOperations[input.operationId] = { input: encoded, response };
    const ids = Object.keys(s.inventoryOperations);
    for (const id of ids.slice(0, Math.max(0, ids.length - 100))) delete s.inventoryOperations[id];
    save(s);
    return json(response);
  }
  if (path.startsWith('assets/') || path.startsWith('blobs/')) {
    const key = path.slice(path.indexOf('/') + 1); if (key === 'missing') return json({ missing: [] });
    if (method === 'PUT') { let blob = await request.blob(); if (request.headers.get('content-encoding') === 'gzip') blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob(); s.assets[key] = await base64(blob); save(s); return json({}); }
    if (s.assets[key]) return method === 'HEAD' ? new Response(null) : from64(s.assets[key]);
    if (!files[`./fixtures/assets/${key}.gz`]) return missing();
    return method === 'HEAD' ? new Response(null) : (sampleAsset(key) ?? missing());
  }
  if (path === 'drafts') return json(Object.values(s.drafts));
  if (path.startsWith('drafts/')) {
    const id = path.slice(7);
    if (method === 'DELETE') { delete s.drafts[id]; save(s); return json({}); }
    if (method === 'PUT') { const input = await body(request); s.drafts[id] = { ...input, id }; save(s); return json({ sequence: input.sequence }); }
    return s.drafts[id] ? json(s.drafts[id]) : missing();
  }
  if (path === 'projects/references') return json({ complete: true, documents: Object.values(s.projects).map(p => ({ id: p.meta.id, name: p.meta.name, doc: p.doc, trashed: !!p.archived })) });
  if (path === 'projects') return json(Object.values(s.projects).filter(p => !!p.archived === (url.searchParams.get('archived') === '1')).map(p => p.meta).sort((a, b) => b.savedAt - a.savedAt));
  if (path.startsWith('projects/')) {
    const [, id, action] = path.split('/'), p = s.projects[id];
    if (method === 'GET') return p ? json(p) : missing();
    const input = await body(request);
    if (method === 'PUT') { const revision = input.expectedRevision + 1; s.projects[id] = { ...input.record, meta: { ...input.record.meta, id, revision } }; version(s, id); save(s); return json({ revision, operationId: input.operationId }); }
    if (!p) return missing();
    if (action === 'duplicate') { const copy = structuredClone(p); copy.meta = { ...copy.meta, id: input.newId, name: input.name, revision: 1, savedAt: Date.now() }; s.projects[input.newId] = copy; version(s, input.newId); save(s); return json(copy.meta); }
    if (action === 'archive' || action === 'restore') p.archived = action === 'archive';
    if (action === 'rename') p.meta.name = input.name;
    p.meta.revision = input.expectedRevision + 1; version(s, id); save(s); return json({ revision: p.meta.revision, operationId: input.operationId });
  }
  if (path.startsWith('versions/')) {
    const [, id, v, action] = path.split('/'), latest = version(s, id), list = s.versions[id] ?? [];
    if (v === 'seal') { if (latest) latest.sealed = true; save(s); return json(latest); }
    if (!v) return json({ revision: s.projects[id]?.meta.revision ?? 0, versions: [...list].reverse().map(({ project: _, ...row }) => row) });
    const found = list.find(row => row.id === Number(v)); if (!found) return missing();
    if (action === 'summary') return json(found.project);
    return json(found.project);
  }
  if (path === 'folders') {
    if (method === 'GET') return json({ revision: s.folderRevision, folders: s.folders });
    const input = await body(request), folder = { id: input.id, name: input.name, parentId: input.parentId ?? null, revision: 1, createdAt: Date.now(), updatedAt: Date.now() }; s.folders.push(folder); s.folderRevision++; save(s); return json({ revision: s.folderRevision, folder });
  }
  if (path.startsWith('folders/')) {
    const [, id, action] = path.split('/'), input = await body(request);
    if (id === 'move') { for (const key of input.ids ?? input.projectIds ?? []) if (s.projects[key]) s.projects[key].meta.folderId = input.folderId; }
    else if (action === 'delete') {
      const parent = s.folders.find(f => f.id === id)?.parentId ?? null;
      s.folders = s.folders.filter(f => f.id !== id).map(f => f.parentId === id ? { ...f, parentId: parent } : f);
      for (const p of Object.values(s.projects)) if (p.meta.folderId === id) p.meta.folderId = null;
    }
    else { const folder = s.folders.find(f => f.id === id); if (folder) Object.assign(folder, input); }
    s.folderRevision++; save(s); return json({ revision: s.folderRevision });
  }
  if (path === 'demo/sample') return json({ ...await sampleProject(), job: SAMPLE_JOB });
  if (path.startsWith(`jobs/${SAMPLE_JOB}`)) return sampleJob(path.split('/')[2], url, request.signal);
  if (path === 'jobs' || path === 'patch-preview' || path.startsWith('jobs/')) return json({ error: NO_ENGINE }, 503);
  return missing();
}
export function installDemoTransport() {
  if (installed) return; installed = true;
  globalThis.fetch = async (input, init) => {
    const raw = input instanceof Request ? input.url : String(input), url = new URL(raw, globalThis.location.href);
    if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init);
    const request = new Request(url, input instanceof Request ? input : init);
    if (request.signal.aborted) throw new DOMException('Request aborted', 'AbortError');
    return handle(request);
  };
  if (mainThread) {
    const beacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, data) => new URL(String(url), location.href).pathname.startsWith('/api/') || beacon(url, data);
    if (!location.hash) void state().then(s => {
      const id = s.session.document.demoProject ?? Object.keys(s.projects)[0];
      if (id && !s.session.document.demoOnboarding && s.library.printers?.length) history.replaceState(null, '', `${location.pathname}#/p/${id}`);
    });
  }
}
