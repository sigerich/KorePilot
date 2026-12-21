// VM tags: Kubernetes labels under tags.korepilot.io/, so kubectl can select them too
// (kubectl get vm -l tags.korepilot.io/env=prod). Typed as "web, env=prod":
//   web       -> tags.korepilot.io/web: ""
//   env=prod  -> tags.korepilot.io/env: "prod"

export const TAG_PREFIX = 'tags.korepilot.io/';

/** A label name part or value: 1-63 of [A-Za-z0-9-_.], starting and ending with a letter or digit. */
const PART = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

export type Tag = { key: string; value: string };

export const tagText = (g: Tag) => (g.value ? `${g.key}=${g.value}` : g.key);

/** Parses "web, env=prod" (commas or spaces between tags). A key given twice keeps its last value. */
export function parseTags(s: string): { tags: Tag[]; bad: string[] } {
  const byKey = new Map<string, Tag>();
  const bad: string[] = [];
  for (const word of s.split(/[\s,]+/).filter(Boolean)) {
    const [key, value = '', ...rest] = word.split('=');
    if (!PART.test(key) || (value !== '' && !PART.test(value)) || rest.length) bad.push(word);
    else byKey.set(key, { key, value });
  }
  return { tags: [...byKey.values()], bad };
}

/** The tags of an object, sorted. */
export function tagsOf(o: { metadata: { labels?: Record<string, string> } }): Tag[] {
  return Object.entries(o.metadata.labels ?? {})
    .filter(([k]) => k.startsWith(TAG_PREFIX))
    .map(([k, value]) => ({ key: k.slice(TAG_PREFIX.length), value }))
    .sort((a, b) => tagText(a).localeCompare(tagText(b)));
}

export function tagLabels(tags: Tag[]): Record<string, string> {
  return Object.fromEntries(tags.map((g) => [TAG_PREFIX + g.key, g.value]));
}

/** Does the object carry this tag ("web", or "env=prod")? */
export function hasTag(o: { metadata: { labels?: Record<string, string> } }, text: string): boolean {
  const [key, value = ''] = text.split('=');
  return o.metadata.labels?.[TAG_PREFIX + key] === value;
}
