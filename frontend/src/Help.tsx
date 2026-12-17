// User guide, built into the app: docs/user-guide.{en,fr}.md, bundled at build time (same files as on GitHub).
// #/help shows it, #/help/<section> scrolls to <a id="section"> in the Markdown. Loaded lazily (own chunk).
// The Markdown is ours, from the repo: rendering it as HTML is safe.
import { marked } from 'marked';
import { useEffect, useMemo, useRef } from 'react';
import en from '../../docs/user-guide.en.md?raw';
import fr from '../../docs/user-guide.fr.md?raw';
import { Lang, t, useLang } from './i18n';

const GUIDES: Record<Lang, string> = { en, fr };

/** Sections: the `<a id="x"></a>` anchor just above each `## Title`. */
const sections = (md: string) => [...md.matchAll(/<a id="([\w-]+)"><\/a>\s*\n## (.+)/g)].map((m) => ({ id: m[1], title: m[2] }));

const render = (md: string) =>
  (marked.parse(md, { async: false }) as string)
    // anchors get a prefix (no clash with the app's ids); links to them become help routes
    .replace(/<a id="([\w-]+)"><\/a>/g, '<a id="help-$1"></a>')
    .replace(/href="#([\w-]+)"/g, 'href="#/help/$1"')
    // other links open outside the app
    .replace(/<a href="(https?:[^"]+)"/g, '<a href="$1" target="_blank" rel="noreferrer"');

export default function HelpView({ topic }: { topic?: string }) {
  const lang = useLang();
  const md = GUIDES[lang];
  const html = useMemo(() => render(md), [md]);
  const toc = useMemo(() => sections(md), [md]);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = topic && document.getElementById(`help-${topic}`);
    if (el) el.scrollIntoView({ block: 'start' });
    else body.current?.scrollTo({ top: 0 });
  }, [topic, html]);

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title"><h1>{t('User guide')}</h1></div>
      </div>
      <div className="guide-wrap" ref={body}>
        <nav className="guide-toc" aria-label={t('Contents')}>
          {toc.map((s) => (
            <a key={s.id} href={`#/help/${s.id}`} className={s.id === topic ? 'active' : ''}>{s.title}</a>
          ))}
        </nav>
        <article className="guide" dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    </div>
  );
}

