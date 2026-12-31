// Tiny Headlamp-style K8s client: everything goes through the Go proxy at /k8s/{context}/...
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

export type Meta = {
  name: string;
  namespace?: string;
  uid?: string;
  resourceVersion?: string;
  creationTimestamp?: string;
  deletionTimestamp?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: { apiVersion?: string; kind: string; name: string; uid?: string }[];
};
export type KObj<S = any, St = any> = { apiVersion?: string; kind?: string; metadata: Meta; spec?: S; status?: St };
export type Res = { group?: string; version: string; plural: string; namespaced: boolean };

export const R = {
  namespaces: { version: 'v1', plural: 'namespaces', namespaced: false },
  nodes: { version: 'v1', plural: 'nodes', namespaced: false },
  vms: { group: 'kubevirt.io', version: 'v1', plural: 'virtualmachines', namespaced: true },
  vmis: { group: 'kubevirt.io', version: 'v1', plural: 'virtualmachineinstances', namespaced: true },
  nads: { group: 'k8s.cni.cncf.io', version: 'v1', plural: 'network-attachment-definitions', namespaced: true },
  services: { version: 'v1', plural: 'services', namespaced: true },
  netpols: { group: 'networking.k8s.io', version: 'v1', plural: 'networkpolicies', namespaced: true },
  dvs: { group: 'cdi.kubevirt.io', version: 'v1beta1', plural: 'datavolumes', namespaced: true },
  clusterInstancetypes: { group: 'instancetype.kubevirt.io', version: 'v1beta1', plural: 'virtualmachineclusterinstancetypes', namespaced: false },
  instancetypes: { group: 'instancetype.kubevirt.io', version: 'v1beta1', plural: 'virtualmachineinstancetypes', namespaced: true },
  clusterPreferences: { group: 'instancetype.kubevirt.io', version: 'v1beta1', plural: 'virtualmachineclusterpreferences', namespaced: false },
  preferences: { group: 'instancetype.kubevirt.io', version: 'v1beta1', plural: 'virtualmachinepreferences', namespaced: true },
} satisfies Record<string, Res>;

/** Token mode: the session expired or was revoked; App goes back to the login screen. */
export const UNAUTHORIZED = 'korepilot:unauthorized';
export const unauthorized = () => dispatchEvent(new Event(UNAUTHORIZED));

export const base = (ctx: string) => `/k8s/${encodeURIComponent(ctx)}`;

export function resPath(res: Res, ns?: string, name?: string) {
  const root = res.group ? `/apis/${res.group}/${res.version}` : `/api/${res.version}`;
  const nsPart = res.namespaced && ns ? `/namespaces/${encodeURIComponent(ns)}` : '';
  return `${root}${nsPart}/${res.plural}${name ? `/${encodeURIComponent(name)}` : ''}`;
}

/** An error answer of the API server, with its HTTP status (409: the object changed since it was read). */
export class K8sError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function k8s<T = any>(ctx: string, path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(base(ctx) + path, {
    ...init,
    // KubeVirt's subresources (stop, pause, …) declare no response type: a strict
    // "application/json" gets 406 Not Acceptable from virt-api, so allow anything.
    headers: { Accept: 'application/json, */*', 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await r.text();
  // Bodies are usually JSON, but subresources answer with empty or plain-text bodies.
  let body: any;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (r.status === 401) unauthorized();
  if (!r.ok) throw new K8sError(body?.message ?? (text.trim() || `${r.status} ${r.statusText}`), r.status);
  return body as T;
}

type List<T> = { items: T[]; rv: string };

/** LIST + WATCH, kept in the React Query cache. One fetch stream per (ctx, res, ns). */
export function useWatchList<T extends KObj>(ctx: string | undefined, res: Res, ns?: string) {
  const qc = useQueryClient();
  const key = ['list', ctx, res.group ?? '', res.plural, ns ?? ''];

  const q = useQuery({
    queryKey: key,
    enabled: !!ctx,
    queryFn: async (): Promise<List<T>> => {
      const l = await k8s<{ items: T[]; metadata: { resourceVersion: string } }>(ctx!, resPath(res, ns));
      return { items: l.items ?? [], rv: l.metadata.resourceVersion };
    },
  });

  const rv = q.data?.rv;
  useEffect(() => {
    if (!ctx || !rv) return;
    const ac = new AbortController();
    let cur = rv;
    (async () => {
      while (!ac.signal.aborted) {
        try {
          const url = `${base(ctx)}${resPath(res, ns)}?watch=1&allowWatchBookmarks=true&resourceVersion=${cur}`;
          const r = await fetch(url, { signal: ac.signal });
          if (r.status === 401) unauthorized();
          if (!r.ok || !r.body) throw new Error(`watch ${r.status}`);
          const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
          let buf = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += value;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, i).trim();
              buf = buf.slice(i + 1);
              if (!line) continue;
              const ev = JSON.parse(line) as { type: string; object: any };
              if (ev.type === 'ERROR') {
                // 410 Gone: resourceVersion too old -> full relist
                qc.invalidateQueries({ queryKey: key });
                return;
              }
              cur = ev.object.metadata.resourceVersion ?? cur;
              if (ev.type === 'BOOKMARK') continue;
              qc.setQueryData<List<T>>(key, (old) => {
                if (!old) return old;
                const uid = ev.object.metadata.uid;
                const rest = old.items.filter((o) => o.metadata.uid !== uid);
                const items = ev.type === 'DELETED' ? rest : [...rest, ev.object as T];
                items.sort((a, b) =>
                  `${a.metadata.namespace}/${a.metadata.name}`.localeCompare(`${b.metadata.namespace}/${b.metadata.name}`),
                );
                return { items, rv: old.rv }; // keep rv stable so the effect doesn't restart
              });
            }
          }
        } catch (e) {
          if (ac.signal.aborted) return;
          await new Promise((r) => setTimeout(r, 2000)); // backoff, then resume from last rv
        }
      }
    })();
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, rv, res.plural, ns]);

  return q;
}

// KubeVirt subresources (start/stop/restart/migrate on VM, pause/unpause on VMI)
export function vmAction(ctx: string, ns: string, name: string, action: 'start' | 'stop' | 'restart' | 'migrate') {
  return k8s(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachines/${name}/${action}`, {
    method: 'PUT',
    body: '{}',
  });
}
export function vmiAction(ctx: string, ns: string, name: string, action: 'pause' | 'unpause') {
  return k8s(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachineinstances/${name}/${action}`, {
    method: 'PUT',
    body: '{}',
  });
}

export function wsUrl(ctx: string, path: string) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}${base(ctx)}${path}`;
}

/** May the signed-in user do this? undefined while asking, or when the cluster won't say. */
export function useCan(ctx: string, ns: string, verb: string, res: Res, name: string, sub?: string, enabled = true) {
  return useQuery({
    queryKey: ['can', ctx, ns, verb, res.plural, name, sub ?? ''],
    enabled,
    retry: false,
    queryFn: () => k8s<{ status?: { allowed?: boolean } }>(ctx, '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
      method: 'POST',
      body: JSON.stringify({
        apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
        spec: { resourceAttributes: { namespace: ns, verb, group: res.group, resource: res.plural, name, subresource: sub } },
      }),
    }).then((r) => r.status?.allowed ?? false),
  }).data;
}
