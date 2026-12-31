// What the YAML editor (YamlDrawer.tsx) works on, without React or i18n: an object's editable part as text, what
// changed between two versions, and a three-way merge for when someone else saved first.
import { parse, stringify } from 'yaml';
import type { KObj } from './k8s';

// Set by the API server: hidden from the editor, sent back as they were read.
const SERVER_META = ['uid', 'resourceVersion', 'generation', 'creationTimestamp', 'deletionTimestamp', 'deletionGracePeriodSeconds', 'selfLink'];

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The part a user may change: no status, no managedFields, none of the server's own metadata. */
export function editable(o: KObj): KObj {
  const { apiVersion, kind, metadata, status: _, ...rest } = o as KObj & Record<string, unknown>;
  const meta = Object.fromEntries(Object.entries(metadata ?? {}).filter(([k]) => k !== 'managedFields' && !SERVER_META.includes(k)));
  return { apiVersion, kind, metadata: meta as KObj['metadata'], ...rest };
}

export const toText = (o: KObj) => stringify(editable(o), { lineWidth: 0, aliasDuplicateObjects: false });

/** Throws on a YAML error (with its line); undefined when the text isn't an object with metadata. */
export function fromText(text: string): KObj | undefined {
  const v = parse(text);
  return isObj(v) && isObj(v.metadata) ? editable(v as KObj) : undefined;
}

/**
 * The PUT body: the edited part on top of what was read. The resourceVersion makes the API server answer 409 if
 * the object changed since. Without managedFields it keeps the ones it has.
 */
export function putBody(base: KObj, mine: KObj): KObj {
  const server = Object.fromEntries(Object.entries(base.metadata).filter(([k]) => SERVER_META.includes(k)));
  return { ...editable(mine), metadata: { ...editable(mine).metadata, ...server }, ...(base.status === undefined ? {} : { status: base.status }) };
}

const at = (path: string, k: string | number) =>
  typeof k === 'number' ? `${path}[${k}]` : /^[\w-]+$/.test(k) ? (path ? `${path}.${k}` : k) : `${path}["${k}"]`;

/** Lists compared item by item: same length, and the same names in the same order. Else a list is one value. */
const sameItems = (...ls: unknown[]) =>
  ls.every(Array.isArray) && (ls as any[][]).every((l) => l.length === (ls[0] as any[]).length && l.every((x, i) => x?.name === (ls[0] as any[])[i]?.name));

/** The paths whose values differ, e.g. spec.template.spec.domain.cpu.cores. */
export function diffPaths(a: unknown, b: unknown, path = ''): string[] {
  if (a === b) return [];
  if (isObj(a) && isObj(b)) return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => diffPaths(a[k], b[k], at(path, k)));
  if (sameItems(a, b)) return (a as unknown[]).flatMap((x, i) => diffPaths(x, (b as unknown[])[i], at(path, i)));
  return [path];
}
const same = (a: unknown, b: unknown) => !diffPaths(a, b).length;

export type Overlap = { path: string; mine: unknown; theirs: unknown };

/** Both sides' changes since base. Where both changed the same value differently: mine, listed in overlaps. */
export function merge3(base: unknown, mine: unknown, theirs: unknown, path = '', overlaps: Overlap[] = []): { value: any; overlaps: Overlap[] } {
  const done = (value: unknown) => ({ value, overlaps });
  if (same(mine, theirs) || same(base, theirs)) return done(mine);
  if (same(base, mine)) return done(theirs);
  if (isObj(mine) && isObj(theirs) && (base === undefined || isObj(base))) {
    const b: Record<string, any> = base ?? {};
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
      const v = merge3(b[k], mine[k], theirs[k], at(path, k), overlaps).value;
      if (v !== undefined) out[k] = v;
    }
    return done(out);
  }
  if (sameItems(base, mine, theirs))
    return done((mine as unknown[]).map((x, i) => merge3((base as unknown[])[i], x, (theirs as unknown[])[i], at(path, i), overlaps).value));
  overlaps.push({ path, mine, theirs });
  return done(mine);
}
