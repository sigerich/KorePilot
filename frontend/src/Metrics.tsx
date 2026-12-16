// History charts from Prometheus (see prom.ts) for the VM and node pages.
// Each panel is a small line chart: at most two series (categorical slots 1 and 2), a dashed reference
// line for capacity (vCPUs, memory), one y-axis, a crosshair whose tooltip lists every series.
import { useQuery } from '@tanstack/react-query';
import { PointerEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getLang, t } from './i18n';
import { Point, PromTarget, queryRange, targetLabel, usePrometheus } from './prom';
import { Card } from './ui';
import { fmtBytes } from './vm';

export type Unit = 'cores' | 'bytes' | 'Bps';
export type Panel = {
  title: string;
  unit: Unit;
  series: { name: string; expr: string }[]; // 1 or 2
  ref?: { label: string; value?: number };
};

const RANGES = [
  { key: '1h', secs: 3600 },
  { key: '6h', secs: 6 * 3600 },
  { key: '24h', secs: 86400 },
  { key: '7d', secs: 7 * 86400 },
] as const;
type RangeKey = (typeof RANGES)[number]['key'];
const RANGE_KEY = 'korepilot.metrics.range';

const num = (v: number) => (Number.isInteger(v) ? String(v) : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2).replace(/\.?0+$/, ''));
export function fmtUnit(unit: Unit, v: number) {
  if (unit === 'cores') return t('{n} cores', { n: num(v) });
  if (unit === 'Bps') return `${fmtBytes(v)}/s`;
  return fmtBytes(v) ?? '';
}
const fmtAxis = (unit: Unit, v: number) => (unit === 'cores' ? num(v) : unit === 'Bps' ? `${fmtBytes(v)}/s` : fmtBytes(v) ?? '');

/** 0 … a round number above max, in 3–5 steps. */
function ticks(max: number, unit: Unit) {
  max = Math.max(max, unit === 'cores' ? 0.1 : 1024); // an idle series still gets a sane axis
  const base = unit === 'cores' ? 10 : 1024; // bytes: steps of 1/2/5 × a power of 1024 read better as KiB/MiB
  let mag = 1;
  if (unit === 'cores') mag = 10 ** Math.floor(Math.log10(max || 1));
  else while (mag * base <= (max || 1)) mag *= base;
  const nice = [0.1, 0.2, 0.25, 0.5, 1, 2, 2.5, 5, 10, 20, 25, 50, 100, 200, 250, 500].map((m) => m * mag);
  const step = nice.find((s) => (max || 1) / s <= 4) ?? mag * 1000;
  const out: number[] = [];
  for (let v = 0; v <= max + step * 0.999; v += step) out.push(v);
  if (out.length < 2) out.push(step);
  return out;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

function timeFmt(range: number) {
  const lang = getLang() === 'fr' ? 'fr-FR' : 'en-GB';
  return range > 86400
    ? new Intl.DateTimeFormat(lang, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' });
}

const SERIES = ['var(--series-1)', 'var(--series-2)'];

function LineChart({ title, unit, series, refLine, start, end, step }: {
  title: string;
  unit: Unit;
  series: { name: string; points: Point[] }[];
  refLine?: { label: string; value: number };
  start: number;
  end: number;
  step: number;
}) {
  const [wrap, w] = useWidth<HTMLDivElement>();
  const [hx, setHx] = useState<number>(); // hovered timestamp
  const H = 150, L = 58, R = 10, T = 10, B = 22;
  const all = series.flatMap((s) => s.points.map((p) => p[1]));
  const yt = ticks(Math.max(0, refLine?.value ?? 0, ...all), unit);
  const top = yt[yt.length - 1];
  const x = (ts: number) => L + ((ts - start) / (end - start || 1)) * Math.max(1, w - L - R);
  const y = (v: number) => T + (1 - v / top) * (H - T - B);
  const tf = timeFmt(end - start);
  const xt = Array.from({ length: 5 }, (_, i) => start + ((end - start) * i) / 4);

  // Break the line where samples are missing (VM stopped, scrape gap) instead of drawing across.
  const path = (pts: Point[]) =>
    pts.map(([ts, v], i) => `${i && ts - pts[i - 1][0] <= step * 2.5 ? 'L' : 'M'}${x(ts).toFixed(1)},${y(v).toFixed(1)}`).join('');

  const nearest = (pts: Point[], ts: number) => {
    let best: Point | undefined;
    for (const p of pts) if (!best || Math.abs(p[0] - ts) < Math.abs(best[0] - ts)) best = p;
    return best && Math.abs(best[0] - ts) <= step * 1.5 ? best : undefined;
  };
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const ts = start + ((e.clientX - r.left - L) / Math.max(1, w - L - R)) * (end - start);
    setHx(ts < start || ts > end ? undefined : Math.round((ts - start) / step) * step + start);
  };
  const rows = hx === undefined ? [] : series.map((s, i) => ({ s, i, p: nearest(s.points, hx) }));
  const last = series[0]?.points.at(-1);
  const empty = all.length === 0;

  return (
    <div className="chart">
      <div className="chart-head">
        <span className="chart-title">{title}</span>
        {last && <span className="chart-now">{fmtUnit(unit, last[1])}</span>}
      </div>
      {series.length > 1 && (
        <div className="chart-legend">
          {series.map((s, i) => (
            <span key={s.name}><i style={{ background: SERIES[i] }} />{s.name}</span>
          ))}
        </div>
      )}
      <div className="chart-plot" ref={wrap}>
        {w > 0 && (
          <svg
            width={w}
            height={H}
            role="img"
            aria-label={`${title}: ${series.map((s) => `${s.name} ${s.points.at(-1) ? fmtUnit(unit, s.points.at(-1)![1]) : '—'}`).join(', ')}`}
            onPointerMove={onMove}
            onPointerLeave={() => setHx(undefined)}
          >
            {yt.map((v) => (
              <g key={v}>
                <line className="chart-grid" x1={L} x2={w - R} y1={y(v)} y2={y(v)} />
                <text className="chart-axis" x={L - 6} y={y(v) + 3.5} textAnchor="end">{fmtAxis(unit, v)}</text>
              </g>
            ))}
            {xt.map((ts, i) => (
              <text key={ts} className="chart-axis" x={x(ts)} y={H - 6} textAnchor={i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}>
                {tf.format(ts * 1000)}
              </text>
            ))}
            {refLine && (
              <g>
                <line className="chart-ref" x1={L} x2={w - R} y1={y(refLine.value)} y2={y(refLine.value)} />
                {/* above the line, or below it when the line is at the top of the plot */}
                <text className="chart-ref-label" x={w - R} y={y(refLine.value) < T + 14 ? y(refLine.value) + 13 : y(refLine.value) - 4} textAnchor="end">
                  {refLine.label} · {fmtUnit(unit, refLine.value)}
                </text>
              </g>
            )}
            {series.map((s, i) => (
              <path key={s.name} className="chart-line" d={path(s.points)} style={{ stroke: SERIES[i] }} />
            ))}
            {hx !== undefined && (
              <g>
                <line className="chart-cross" x1={x(hx)} x2={x(hx)} y1={T} y2={H - B} />
                {rows.map(({ p, i }) => p && <circle key={i} className="chart-dot" cx={x(p[0])} cy={y(p[1])} r={4} style={{ fill: SERIES[i] }} />)}
              </g>
            )}
            {empty && <text className="chart-axis" x={(L + w - R) / 2} y={H / 2} textAnchor="middle">{t('No data in this range')}</text>}
          </svg>
        )}
        {hx !== undefined && rows.some((r) => r.p) && (
          <div className="chart-tip" style={x(hx) > w - 190 ? { right: w - x(hx) + 10 } : { left: x(hx) + 10 }}>
            <div className="chart-tip-time">{tf.format(hx * 1000)}</div>
            {rows.map(({ s, i, p }) => (
              <div key={s.name} className="chart-tip-row">
                <i style={{ background: SERIES[i] }} />
                <b>{p ? fmtUnit(unit, p[1]) : '—'}</b>
                <span>{s.name}</span>
              </div>
            ))}
            {refLine && <div className="chart-tip-row ref"><i /><b>{fmtUnit(unit, refLine.value)}</b><span>{refLine.label}</span></div>}
          </div>
        )}
      </div>
    </div>
  );
}

function PromSetting({ target, overridden, onSave }: { target?: PromTarget; overridden: boolean; onSave: (s?: string) => void }) {
  const [edit, setEdit] = useState(false);
  const [val, setVal] = useState(target ? targetLabel(target) : '');
  useEffect(() => setVal(target ? targetLabel(target) : ''), [target]);
  if (!edit)
    return (
      <span className="muted sub">
        Prometheus {target ? <span className="mono">{targetLabel(target)}</span> : t('not found')}{' '}
        <button className="linkish" onClick={() => setEdit(true)}>{t('change')}</button>
      </span>
    );
  return (
    <form className="prom-edit" onSubmit={(e) => (e.preventDefault(), onSave(val.trim() || undefined), setEdit(false))}>
      <input className="mono" value={val} onChange={(e) => setVal(e.target.value)} placeholder="monitoring/prometheus:9090" autoFocus />
      <button className="btn btn-sm" type="submit">{t('Save')}</button>
      {overridden && <button className="btn btn-sm" type="button" onClick={() => (onSave(undefined), setEdit(false))}>{t('Auto-detect')}</button>}
      <button className="btn btn-sm" type="button" onClick={() => setEdit(false)}>{t('Cancel')}</button>
    </form>
  );
}

/** "Metrics" card: a range picker and a grid of panels, refreshed every 30 s. */
export function MetricsCard({ ctx, panels }: { ctx: string; panels: Panel[] }) {
  const prom = usePrometheus(ctx);
  const [range, setRange] = useState<RangeKey>(() => (RANGES.find((r) => r.key === localStorage.getItem(RANGE_KEY))?.key ?? '1h'));
  const secs = RANGES.find((r) => r.key === range)!.secs;
  const step = Math.max(30, Math.round(secs / 240 / 30) * 30); // ~240 points, multiple of the 30 s scrape interval
  const win = `${Math.max(120, step * 2)}s`; // rate() window: at least 4 scrapes
  const exprs = panels.flatMap((p) => p.series.map((s) => s.expr.replaceAll('$__rate', win)));

  const data = useQuery({
    queryKey: ['prom', ctx, prom.target && targetLabel(prom.target), range, exprs],
    enabled: !!prom.target,
    refetchInterval: 30_000,
    retry: false,
    queryFn: async () => {
      const end = Math.floor(Date.now() / 1000 / step) * step;
      const start = end - secs;
      const res = await Promise.all(exprs.map((e) => queryRange(ctx, prom.target!, e, start, end, step)));
      return { start, end, res };
    },
  });

  let k = 0;
  return (
    <Card
      title={t('Metrics')}
      full
      extra={
        <span className="metrics-bar">
          <PromSetting target={prom.target} overridden={prom.overridden} onSave={prom.setOverride} />
          <span className="seg" role="group" aria-label={t('Time range')}>
            {RANGES.map((r) => (
              <button key={r.key} className={r.key === range ? 'active' : ''} aria-pressed={r.key === range} onClick={() => (setRange(r.key), localStorage.setItem(RANGE_KEY, r.key))}>
                {r.key}
              </button>
            ))}
          </span>
        </span>
      }
    >
      {prom.detecting ? (
        <p className="muted">{t('Looking for Prometheus…')}</p>
      ) : !prom.target ? (
        <p className="muted">{t('No Prometheus service found. Set it with “change” (namespace/service:port).')}</p>
      ) : data.error ? (
        <p className="err">{(data.error as Error).message}</p>
      ) : !data.data ? (
        <p className="muted">{t('Loading…')}</p>
      ) : (
        <div className={`charts n${panels.length}`}>
          {panels.map((p) => {
            const series = p.series.map((s) => ({ name: s.name, points: data.data.res[k++] }));
            return (
              <LineChart
                key={p.title}
                title={p.title}
                unit={p.unit}
                series={series}
                refLine={p.ref?.value ? { label: p.ref.label, value: p.ref.value } : undefined}
                start={data.data.start}
                end={data.data.end}
                step={step}
              />
            );
          })}
        </div>
      )}
    </Card>
  );
}
