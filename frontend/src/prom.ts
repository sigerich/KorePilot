// Prometheus through the Kubernetes API service proxy, the same way Headlamp's Prometheus plugin reaches it:
//   /k8s/{ctx}/api/v1/namespaces/{ns}/services/{svc}:{port}/proxy/api/v1/query_range
// so nothing extra is exposed and the cluster's RBAC applies. The service is auto-detected (the label
// Headlamp's plugin sets, then the usual Prometheus labels); it can be overridden per context.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { k8s, KObj } from './k8s';

export type PromTarget = { ns: string; svc: string; port: string; path: string };

type Svc = KObj<{ ports?: { name?: string; port: number }[] }>;

const KEY = (ctx: string) => `korepilot.prometheus.${ctx}`;
const DETECT = ['headlamp-prometheus=true', 'app.kubernetes.io/name=prometheus', 'app=prometheus', 'app.kubernetes.io/name=thanos-query'];

/** "monitoring/prometheus:9090" or "monitoring/prometheus:web/sub/path" */
export function parseTarget(s: string): PromTarget | undefined {
  const m = s.trim().match(/^([a-z0-9-]+)\/([a-z0-9-]+):([a-z0-9-]+)(\/\S*)?$/i);
  return m ? { ns: m[1], svc: m[2], port: m[3], path: (m[4] ?? '').replace(/\/+$/, '') } : undefined;
}
export const targetLabel = (t: PromTarget) => `${t.ns}/${t.svc}:${t.port}${t.path}`;

function fromService(s: Svc): PromTarget {
  const ports = s.spec?.ports ?? [];
  const p = ports.find((x) => x.port === 9090) ?? ports.find((x) => /web|http/.test(x.name ?? '')) ?? ports[0];
  return { ns: s.metadata.namespace!, svc: s.metadata.name, port: String(p?.port ?? 9090), path: '' };
}

export function usePrometheus(ctx: string) {
  const [, bump] = useState(0);
  const saved = localStorage.getItem(KEY(ctx));
  const override = saved ? parseTarget(saved) : undefined;
  const detect = useQuery({
    queryKey: ['prom-detect', ctx],
    enabled: !override,
    retry: false,
    queryFn: async (): Promise<PromTarget | null> => {
      for (const sel of DETECT) {
        const l = await k8s<{ items: Svc[] }>(ctx, `/api/v1/services?labelSelector=${encodeURIComponent(sel)}`).catch(() => ({ items: [] as Svc[] }));
        if (l.items.length) return fromService(l.items[0]);
      }
      return null;
    },
  });
  const setOverride = (s?: string) => {
    if (s) localStorage.setItem(KEY(ctx), s);
    else localStorage.removeItem(KEY(ctx));
    bump((n) => n + 1);
  };
  return {
    target: override ?? detect.data ?? undefined,
    overridden: !!override,
    detecting: !override && detect.isLoading,
    setOverride,
  };
}

export type Point = [number, number]; // [unix seconds, value]
type Matrix = { status: string; error?: string; data?: { result: { metric: Record<string, string>; values: [number, string][] }[] } };

/** query_range for one expression; a single series (sum it in PromQL), or [] when there is no data. */
export async function queryRange(ctx: string, t: PromTarget, expr: string, start: number, end: number, step: number): Promise<Point[]> {
  const qs = new URLSearchParams({ query: expr, start: String(start), end: String(end), step: String(step) });
  const r = await k8s<Matrix>(ctx, `/api/v1/namespaces/${t.ns}/services/${t.svc}:${t.port}/proxy${t.path}/api/v1/query_range?${qs}`);
  if (r?.status !== 'success') throw new Error(r?.error ?? 'Prometheus query failed');
  return (r.data?.result[0]?.values ?? []).map(([ts, v]) => [ts, Number(v)] as Point).filter(([, v]) => Number.isFinite(v));
}

/** PromQL string literal. */
export const q = (s: string) => JSON.stringify(s);
