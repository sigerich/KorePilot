// Small building blocks shared by the detail pages (Headlamp-style cards).
import { ReactNode, useState } from 'react';
import { stringify } from 'yaml';
import { t } from './i18n';
import { IconAuto, IconHelp, IconMoon, IconSun, IconX } from './Icons';
import { KObj } from './k8s';
import { setTheme, THEMES, useTheme } from './theme';
import { fmtBytes } from './vm';

/** Labelled form field (wizard and dialogs). */
export function Field({ label, hint, children, wide }: { label: string; hint?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`field ${wide ? 'wide' : ''}`}>
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function Card({ title, children, full, extra }: { title: string; children: ReactNode; full?: boolean; extra?: ReactNode }) {
  return (
    <section className={`card ${full ? 'full' : ''}`}>
      <header className="card-head"><h3>{title}</h3>{extra}</header>
      <div className="card-body">{children}</div>
    </section>
  );
}

/** Key/value list; rows with an empty value are skipped. */
export function KV({ rows, cols }: { rows: [string, ReactNode][]; cols?: 2 }) {
  const shown = rows.filter(([, v]) => v !== undefined && v !== null && v !== '');
  // cols2 fills column by column: each column gets half the rows (rounded up)
  const style = cols === 2 ? ({ '--kv-rows': Math.ceil(shown.length / 2) } as React.CSSProperties) : undefined;
  return (
    <dl className={`kv ${cols === 2 ? 'cols2' : ''}`} style={style}>
      {shown.map(([k, v]) => (
        <div key={k} className="kv-row"><dt>{k}</dt><dd>{v}</dd></div>
      ))}
    </dl>
  );
}

/** Usage bar: "used / total" with a coloured fill; fmt formats both numbers (bytes by default). */
export function Usage({ used, total, fmt = fmtBytes }: { used?: number; total?: number; fmt?: (n?: number) => string | undefined }) {
  if (!total) return null;
  const pct = Math.min(100, Math.round(((used ?? 0) / total) * 100));
  return (
    <div className="usage" title={`${pct}%`}>
      <div className="usage-bar"><div className={pct > 90 ? 'hot' : pct > 75 ? 'warm' : ''} style={{ width: `${pct}%` }} /></div>
      <span>{fmt(used)} / {fmt(total)}</span>
    </div>
  );
}

/** Copies text to the clipboard. navigator.clipboard needs https or localhost; plain http falls back to execCommand. */
export function CopyButton({ text, label, title }: { text: string; label?: string; title?: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const copy = async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    }
    setState(ok ? 'ok' : 'fail');
    setTimeout(() => setState('idle'), 1500);
  };
  return (
    <button className="btn btn-sm" onClick={copy} title={title}>
      {state === 'ok' ? t('Copied') : state === 'fail' ? t('Copy failed') : label ?? t('Copy')}
    </button>
  );
}

/** An object's YAML in a side drawer, read-only, without managedFields. */
export function YamlDrawer({ o, onClose }: { o: KObj; onClose: () => void }) {
  const text = stringify({ ...o, metadata: { ...o.metadata, managedFields: undefined } });
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div className="drawer-title">
            <h2>{o.metadata.name}</h2>
            <div className="key-line">{o.apiVersion} · {o.kind} · {o.metadata.namespace}</div>
          </div>
          <CopyButton text={text} />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <pre className="code">{text}</pre>
      </div>
    </div>
  );
}

const THEME_ICON = { auto: IconAuto, light: IconSun, dark: IconMoon };
const THEME_LABEL = { auto: 'Theme: follow the system', light: 'Theme: light', dark: 'Theme: dark' };

/** Auto / light / dark, next to the language switch (sidebar footer and login screen). */
export function ThemeSwitch({ light }: { light?: boolean }) {
  const cur = useTheme();
  return (
    <div className={`lang-switch theme ${light ? 'light' : ''}`} role="group" aria-label={t('Theme')}>
      {THEMES.map((th) => {
        const Icon = THEME_ICON[th];
        return (
          <button type="button" key={th} className={th === cur ? 'active' : ''} aria-pressed={th === cur} title={t(THEME_LABEL[th])} onClick={() => setTheme(th)}>
            <Icon width={13} height={13} />
          </button>
        );
      })}
    </div>
  );
}

/**
 * The "?" next to a page's title: opens the user guide (Help.tsx) at that page's section.
 * From a dialog (wizard, console), newTab keeps the dialog and what was typed in it.
 */
export function HelpLink({ topic, newTab }: { topic: string; newTab?: boolean }) {
  return (
    <a
      className="help-link"
      href={newTab ? `${location.pathname}#/help/${topic}` : `#/help/${topic}`}
      target={newTab ? '_blank' : undefined}
      rel={newTab ? 'noreferrer' : undefined}
      title={t('Help for this page')}
      aria-label={t('Help for this page')}
    >
      <IconHelp />
    </a>
  );
}
