// Small building blocks shared by the detail pages (Headlamp-style cards).
import { ReactNode } from 'react';
import { fmtBytes } from './vm';

export function Card({ title, children, full, extra }: { title: string; children: ReactNode; full?: boolean; extra?: ReactNode }) {
  return (
    <section className={`card ${full ? 'full' : ''}`}>
      <header className="card-head"><h3>{title}</h3>{extra}</header>
      <div className="card-body">{children}</div>
    </section>
  );
}

/** Key/value list; rows with an empty value are skipped. */
export function KV({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="kv">
      {rows.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => (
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
