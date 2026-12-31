// The Kubernetes side's Network page (#/k8s/network): Services and the Gateway API (Gateways, HTTPRoutes,
// GRPCRoutes) of a namespace, or of all of them, drawn as gateways -> services -> workloads, then as tables.
// No Ingress. Polls instead of watching: it needs six lists, more than the connection limit leaves (README).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { t } from './i18n';
import { IconLayers, IconNetwork, IconSearch } from './Icons';
import { k8s, KObj, R, Res, resPath } from './k8s';
import { Service } from './Network';
import { AgeTh, Card, HelpLink, useAgeSort } from './ui';
import { age, Condition } from './vm';
import { KIND_LIST, KINDS, NS_KEY, NsPicker } from './Workloads';
import { YamlDrawer } from './YamlDrawer';

const POLL = 10_000;
const GW_GROUP = 'gateway.networking.k8s.io';
const slicesRes: Res = { group: 'discovery.k8s.io', version: 'v1', plural: 'endpointslices', namespaced: true };
const gwRes = (version: string, plural: string): Res => ({ group: GW_GROUP, version, plural, namespaced: true });

type Ref = { group?: string; kind?: string; name: string; namespace?: string; port?: number; sectionName?: string; weight?: number };
type Listener = { name: string; protocol: string; port: number; hostname?: string; tls?: { mode?: string } };
type Gateway = KObj<
  { gatewayClassName?: string; listeners?: Listener[] },
  { addresses?: { value: string }[]; conditions?: Condition[]; listeners?: { name: string; attachedRoutes?: number; conditions?: Condition[] }[] }
>;
type Rule = { matches?: any[]; backendRefs?: Ref[] };
type Route = KObj<{ parentRefs?: Ref[]; hostnames?: string[]; rules?: Rule[] }, { parents?: { parentRef: Ref; conditions?: Condition[] }[] }>;
type Slice = KObj & { endpoints?: { addresses?: string[]; conditions?: { ready?: boolean }; targetRef?: { kind?: string; name: string; namespace?: string } }[] };
type Status = { text: string; tone: 'live' | 'warn' | 'down' | 'idle' };

const key = (ns: string | undefined, name: string) => `${ns}/${name}`;
const okey = (o: KObj) => key(o.metadata.namespace, o.metadata.name);
const cond = (c: Condition[] | undefined, type: string) => c?.find((x) => x.type === type);
const msg = (e: unknown) => (e as Error).message;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One list, polled. meta: names, labels and owners only (PartialObjectMetadata), for pods. */
function useList<T extends KObj>(ctx: string, res: Res | undefined, ns: string, meta = false) {
  return useQuery({
    queryKey: ['k8s-net', ctx, res?.group ?? '', res?.version, res?.plural, ns, meta],
    enabled: !!res,
    retry: false,
    refetchOnMount: 'always',
    refetchInterval: POLL,
    queryFn: () => k8s<{ items?: T[] }>(ctx, resPath(res!, ns || undefined),
      meta ? { headers: { Accept: 'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1, application/json' } } : undefined)
      .then((l) => (l.items ?? []).sort((a, b) => okey(a).localeCompare(okey(b)))),
  });
}

// ---------------------------------------------------------------- the Gateway API's references

const isGateway = (r: Ref) => (r.group ?? GW_GROUP) === GW_GROUP && (r.kind ?? 'Gateway') === 'Gateway';
const isService = (r: Ref) => !r.group && (r.kind ?? 'Service') === 'Service';
/** The gateways a route attaches to, as namespace/name; a reference without namespace means the route's own. */
const parentsOf = (r: Route) => (r.spec?.parentRefs ?? []).filter(isGateway).map((p) => key(p.namespace ?? r.metadata.namespace, p.name));
const backendsOf = (r: Route) => (r.spec?.rules ?? []).flatMap((x) => x.backendRefs ?? []).filter(isService).map((b) => key(b.namespace ?? r.metadata.namespace, b.name));

function gatewayStatus(g: Gateway): Status {
  const prog = cond(g.status?.conditions, 'Programmed'), acc = cond(g.status?.conditions, 'Accepted');
  if (acc?.status === 'False') return { text: acc.reason || 'NotAccepted', tone: 'down' };
  if (prog?.status === 'True') return { text: 'Programmed', tone: 'live' };
  if (prog?.status === 'False') return { text: prog.reason || 'NotProgrammed', tone: prog.reason === 'Pending' ? 'warn' : 'down' };
  return { text: 'Pending', tone: 'warn' };
}

/** How the gateway answered a route: Accepted, then ResolvedRefs (a backend that doesn't exist…). */
function routeStatus(r: Route, gw: string): Status | undefined {
  const p = r.status?.parents?.find((x) => isGateway(x.parentRef) && key(x.parentRef.namespace ?? r.metadata.namespace, x.parentRef.name) === gw);
  if (!p) return undefined;
  const acc = cond(p.conditions, 'Accepted'), refs = cond(p.conditions, 'ResolvedRefs');
  if (acc?.status === 'False') return { text: acc.reason || 'NotAccepted', tone: 'down' };
  if (refs?.status === 'False') return { text: refs.reason || 'UnresolvedRefs', tone: 'warn' };
  return acc?.status === 'True' ? { text: 'Accepted', tone: 'live' } : { text: 'Pending', tone: 'warn' };
}

/** "PathPrefix /api", "GET Exact /login", "grpc.health.v1.Health/Check"; none means everything. */
function matchText(m: any): string {
  if (m.method && typeof m.method === 'object') return [m.method.service ?? '*', m.method.method ?? '*'].join('/');
  const path = m.path ? `${m.path.type ?? 'PathPrefix'} ${m.path.value ?? '/'}` : 'PathPrefix /';
  const extra = (m.headers?.length ?? 0) + (m.queryParams?.length ?? 0);
  return [m.method, path, extra && t('+{n} conditions', { n: extra })].filter(Boolean).join(' ');
}
const ruleText = (r: Rule) => {
  const to = (r.backendRefs ?? []).map((b) => `${isService(b) ? '' : `${b.kind} `}${b.name}${b.port ? `:${b.port}` : ''}${b.weight !== undefined ? ` (${b.weight})` : ''}`);
  return `${(r.matches?.length ? r.matches.map(matchText) : ['*']).join(', ')} → ${to.join(', ') || t('no backend')}`;
};

// ---------------------------------------------------------------- services -> workloads

/** pods: each endpoint's pod (or address), ready or not; counted once even when two slices (IPv4, IPv6) list it. */
type Workload = { id: string; kind: string; name: string; ns: string; href?: string; pods: Map<string, boolean> };
const nReady = (w: Workload) => [...w.pods.values()].filter(Boolean).length;

/** What runs a pod: its Deployment (via the ReplicaSet), StatefulSet, DaemonSet, Job, VM, or the pod itself. */
function ownerOf(ns: string, name: string, pod: KObj | undefined, vmNs: string): Omit<Workload, 'pods'> {
  const r = pod?.metadata.ownerReferences?.[0];
  const hash = pod?.metadata.labels?.['pod-template-hash'];
  const own = !r ? { kind: 'Pod', name }
    : r.kind === 'ReplicaSet' && hash && r.name.endsWith(`-${hash}`) ? { kind: 'Deployment', name: r.name.slice(0, -hash.length - 1) }
      : r.kind === 'VirtualMachineInstance' ? { kind: 'VM', name: r.name } : { kind: r.kind, name: r.name };
  const k = KIND_LIST.find((x) => KINDS[x].kind === own.kind);
  const href = own.kind === 'VM' ? (ns === vmNs ? `#/vm/${encodeURIComponent(own.name)}` : undefined)
    : k ? `#/k8s/${k}/${encodeURIComponent(ns)}/${encodeURIComponent(own.name)}` : undefined;
  return { id: `${own.kind}/${ns}/${own.name}`, ...own, ns, href };
}

/** Per service (namespace/name): its endpoints' workloads, with which of their pods are ready. */
function backends(slices: Slice[], pods: KObj[], vmNs: string) {
  const podBy = new Map(pods.map((p) => [okey(p), p]));
  const out = new Map<string, Map<string, Workload>>();
  for (const s of slices) {
    const svc = s.metadata.labels?.['kubernetes.io/service-name'];
    if (!svc) continue;
    const ns = s.metadata.namespace!;
    const m = out.get(key(ns, svc)) ?? new Map<string, Workload>();
    out.set(key(ns, svc), m);
    for (const e of s.endpoints ?? []) {
      const ref = e.targetRef;
      const w = ref?.kind === 'Pod'
        ? ownerOf(ref.namespace ?? ns, ref.name, podBy.get(key(ref.namespace ?? ns, ref.name)), vmNs)
        : { id: `IP/${ns}/${e.addresses?.[0]}`, kind: ref?.kind ?? 'IP', name: ref?.name ?? e.addresses?.[0] ?? '?', ns };
      const cur = m.get(w.id) ?? { ...w, pods: new Map<string, boolean>() };
      const pk = ref ? `${ref.kind}/${ref.namespace ?? ns}/${ref.name}` : `ip/${e.addresses?.[0]}`;
      cur.pods.set(pk, !!cur.pods.get(pk) || e.conditions?.ready !== false); // unset means ready
      m.set(w.id, cur);
    }
  }
  return out;
}

const readyTone = (ready: number, total: number): Status['tone'] => (!total ? 'idle' : ready === total ? 'live' : ready ? 'warn' : 'down');
const portText = (p: NonNullable<Service['spec']>['ports'] extends (infer P)[] | undefined ? P : never) =>
  `${p.port}${p.nodePort ? `:${p.nodePort}` : ''}/${p.protocol ?? 'TCP'}${p.targetPort !== undefined && String(p.targetPort) !== String(p.port) ? ` → ${p.targetPort}` : ''}${p.name && p.name !== String(p.targetPort) ? ` (${p.name})` : ''}`;
const external = (s: Service) => [...(s.spec?.externalIPs ?? []), ...(s.status?.loadBalancer?.ingress ?? []).map((i) => i.ip ?? i.hostname ?? '')].filter(Boolean);

// ---------------------------------------------------------------- graph

const MAX_DRAWN = 40; // boxes per column; past that, a namespace or a filter makes it readable

type Box = { id: string; name: string; sub: string; href?: string; tone?: Status['tone']; onClick?: () => void };

function Topology({ gws, svcs, wls, edges }: { gws: Box[]; svcs: Box[]; wls: Box[]; edges: { from: string; to: string; down?: boolean }[] }) {
  const ROW = 64, BOX_H = 44, BW = 200;
  const col = gws.length ? { gw: 20, svc: 390, wl: 760 } : { gw: 0, svc: 120, wl: 600 };
  const W = gws.length ? 980 : 920;
  const rows = Math.max(gws.length, svcs.length, wls.length, 1);
  const H = rows * ROW + 40;
  const y = (i: number, n: number) => 30 + ((rows - n) * ROW) / 2 + i * ROW; // centre each column vertically
  const at = new Map<string, { x: number; y: number }>();
  gws.forEach((b, i) => at.set(b.id, { x: col.gw, y: y(i, gws.length) }));
  svcs.forEach((b, i) => at.set(b.id, { x: col.svc, y: y(i, svcs.length) }));
  wls.forEach((b, i) => at.set(b.id, { x: col.wl, y: y(i, wls.length) }));
  const curve = (x1: number, y1: number, x2: number, y2: number) => `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`;

  const box = (b: Box, cls: string) => {
    const p = at.get(b.id)!;
    const dot = b.tone !== undefined;
    const g = (
      <g transform={`translate(${p.x},${p.y})`} onClick={b.onClick} style={b.onClick ? { cursor: 'pointer' } : undefined}>
        <title>{b.name}</title>
        <rect className={`topo-box ${cls}`} width={BW} height={BOX_H} rx={8} />
        {dot && <circle className={`topo-dot ${b.tone}`} cx={14} cy={BOX_H / 2} r={4} />}
        <text className="topo-name" x={dot ? 26 : 12} y={19}>{cut(b.name, dot ? 24 : 26)}</text>
        <text className="topo-sub" x={dot ? 26 : 12} y={34}>{cut(b.sub, dot ? 30 : 32)}</text>
      </g>
    );
    return b.href ? <a key={b.id} href={b.href}>{g}</a> : <g key={b.id}>{g}</g>;
  };

  return (
    <svg className="topo" viewBox={`0 0 ${W} ${H}`} style={{ maxHeight: H }} role="img" aria-label={t('Network topology')}>
      {gws.length > 0 && <text className="topo-col" x={col.gw} y={16}>{t('GATEWAYS')}</text>}
      <text className="topo-col" x={col.svc} y={16}>{t('SERVICES')}</text>
      <text className="topo-col" x={col.wl} y={16}>{t('WORKLOADS')}</text>
      {/* edges first so boxes sit on top */}
      {edges.map((e) => {
        const a = at.get(e.from), b = at.get(e.to);
        return a && b && <path key={`${e.from}>${e.to}`} className={`topo-edge ${e.down ? 'down' : ''}`} d={curve(a.x + BW, a.y + BOX_H / 2, b.x, b.y + BOX_H / 2)} />;
      })}
      {gws.map((b) => box(b, 'net'))}
      {svcs.map((b) => box(b, 'svc'))}
      {wls.map((b) => box(b, 'vm'))}
    </svg>
  );
}

// ---------------------------------------------------------------- page

const Pill = ({ s }: { s: Status }) => <span className={`pill ${s.tone}`}>{s.text}</span>;
/** One value per line, no minimum width (td.wrap has one). */
const Lines = ({ xs }: { xs: string[] }) => <>{xs.map((x, i) => <div key={i}>{x}</div>)}</>;

/** fixedNs: a tenant user's namespace, the only one they may look at. vmNs: where VM links lead. */
export function K8sNetwork({ ctx, fixedNs, vmNs }: { ctx: string; fixedNs?: string; vmNs: string }) {
  const [pickedNs, setNsState] = useState(() => localStorage.getItem(NS_KEY(ctx)) ?? '');
  const ns = fixedNs ?? pickedNs;
  const setNs = (v: string) => (setNsState(v), localStorage.setItem(NS_KEY(ctx), v));
  const [filter, setFilter] = useState('');
  const qc = useQueryClient();
  const [yaml, setYaml] = useState<KObj>();
  const gwAge = useAgeSort('gateways'), routeAge = useAgeSort('routes'), svcAge = useAgeSort('services');

  // Which Gateway API version the cluster serves; null when it has none.
  const gwApi = useQuery({
    queryKey: ['gateway-api', ctx],
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: () => k8s<{ preferredVersion?: { version: string }; versions?: { version: string }[] }>(ctx, `/apis/${GW_GROUP}`)
      .then((g) => g.preferredVersion?.version ?? g.versions?.[0]?.version ?? null)
      .catch(() => null),
  });
  const ver = gwApi.data ?? undefined;
  const resOf = (kind?: string) => (kind === 'Service' ? R.services : gwRes(ver!, `${kind!.toLowerCase()}s`)); // Gateway, HTTPRoute, GRPCRoute
  const svcsQ = useList<Service>(ctx, R.services, ns);
  const slicesQ = useList<Slice>(ctx, slicesRes, ns);
  const podsQ = useList<KObj>(ctx, { version: 'v1', plural: 'pods', namespaced: true }, ns, true);
  const gwsQ = useList<Gateway>(ctx, ver ? gwRes(ver, 'gateways') : undefined, ns);
  const httpQ = useList<Route>(ctx, ver ? gwRes(ver, 'httproutes') : undefined, ns);
  const grpcQ = useList<Route>(ctx, ver ? gwRes(ver, 'grpcroutes') : undefined, ns); // absent before Gateway API 1.1: no error shown

  const q = filter.trim().toLowerCase();
  const hit = (o: KObj) => !q || o.metadata.name.toLowerCase().includes(q);
  const allSvcs = svcsQ.data ?? [];
  const svcs = allSvcs.filter(hit);
  const gws = (gwsQ.data ?? []).filter(hit);
  const routes: (Route & { kind: string })[] = [
    ...(httpQ.data ?? []).map((r) => ({ ...r, kind: 'HTTPRoute' })),
    ...(grpcQ.data ?? []).map((r) => ({ ...r, kind: 'GRPCRoute' })),
  ];
  const shownRoutes = routes.filter(hit);
  const back = backends(slicesQ.data ?? [], podsQ.data ?? [], vmNs);
  const svcGws = (s: string) => [...new Set(routes.filter((r) => backendsOf(r).includes(s)).flatMap(parentsOf))];
  const gwApiVersion = ver ? `${GW_GROUP}/${ver}` : '';

  // the graph: gateways in name order, services in the order of their first gateway, workloads of their first service
  const gIdx = new Map(gws.map((g, i) => [okey(g), i]));
  const first = (xs: number[]) => (xs.length ? Math.min(...xs) : Infinity);
  const svcOrder = [...svcs].sort((a, b) => first(svcGws(okey(a)).map((g) => gIdx.get(g) ?? Infinity)) - first(svcGws(okey(b)).map((g) => gIdx.get(g) ?? Infinity)));
  const wlMap = new Map<string, Workload & { at: number }>();
  svcOrder.forEach((s, i) => back.get(okey(s))?.forEach((w) => {
    const cur = wlMap.get(w.id);
    if (cur) w.pods.forEach((r, p) => cur.pods.set(p, !!cur.pods.get(p) || r));
    else wlMap.set(w.id, { ...w, pods: new Map(w.pods), at: i });
  }));
  const wls = [...wlMap.values()].sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
  const inNs = (o: { ns?: string }, s: string) => (ns ? s : `${o.ns} · ${s}`);
  const tooMany = Math.max(gws.length, svcOrder.length, wls.length) > MAX_DRAWN;
  const edges = [
    ...svcOrder.flatMap((s) => svcGws(okey(s)).map((g) => ({ from: `gw:${g}`, to: `svc:${okey(s)}` }))),
    ...svcOrder.flatMap((s) => [...(back.get(okey(s))?.values() ?? [])].map((w) => ({ from: `svc:${okey(s)}`, to: `wl:${w.id}`, down: !nReady(w) }))),
  ];

  const nsCol = !ns;
  const loading = !svcsQ.data && !svcsQ.error;

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title"><h1>{t('Network')}</h1><HelpLink topic="kubernetes-network" /></div>
        <div className="toolbar">
          {fixedNs ? <span className="tag mono" title={t('Namespace')}>{fixedNs}</span> : <NsPicker ctx={ctx} value={ns} onChange={setNs} />}
          <label className="search small">
            <IconSearch />
            <input placeholder={t('Filter by name')} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
        </div>
      </div>

      {svcsQ.error ? (
        <div className="state">
          <p>Services: {msg(svcsQ.error)}</p>
          <p>{t('If your token is limited to some namespaces, pick one of them above.')}</p>
        </div>
      ) : loading ? (
        <div className="state"><p>{t('Loading…')}</p></div>
      ) : (
        <div className="detail">
          <Card title={t('Topology')} full extra={<span className="muted sub">{t('click a box to open it')}</span>}>
            {tooMany ? (
              <p className="muted">{t('Too many to draw ({n} services): pick a namespace or filter by name.', { n: svcOrder.length })}</p>
            ) : !svcOrder.length ? (
              <p className="muted">{t('Nothing to show here.')}</p>
            ) : (
              <div className="topo-wrap">
                <Topology
                  gws={gws.map((g) => ({ id: `gw:${okey(g)}`, name: g.metadata.name, sub: inNs({ ns: g.metadata.namespace }, g.spec?.gatewayClassName ?? 'Gateway'), tone: gatewayStatus(g).tone, onClick: () => setYaml({ apiVersion: gwApiVersion, kind: 'Gateway', ...g }) }))}
                  svcs={svcOrder.map((s) => ({
                    id: `svc:${okey(s)}`,
                    name: s.metadata.name,
                    sub: inNs({ ns: s.metadata.namespace }, `${s.spec?.type ?? 'ClusterIP'} · ${(s.spec?.ports ?? []).map((p) => p.port).join(', ')}`),
                    onClick: () => setYaml({ apiVersion: 'v1', kind: 'Service', ...s }),
                  }))}
                  wls={wls.map((w) => ({ id: `wl:${w.id}`, name: w.name, sub: inNs(w, `${w.kind} · ${nReady(w)}/${w.pods.size}`), href: w.href, tone: readyTone(nReady(w), w.pods.size) }))}
                  edges={edges}
                />
              </div>
            )}
          </Card>

          <Card title={t('Gateways')} full>
            {gwApi.isLoading ? <p className="muted">{t('Loading…')}</p>
              : !ver ? <p className="muted">{t('The Gateway API is not installed on this cluster (no {g} API).', { g: GW_GROUP })}</p>
                : gwsQ.error ? <p className="err">{msg(gwsQ.error)}</p>
                  : !gws.length ? <p className="muted">{ns ? t('No Gateways in {ns}.', { ns }) : t('No Gateways.')}</p>
                    : (
                      <table className="mini">
                        <thead><tr><th>{t('Name')}</th>{nsCol && <th>{t('Namespace')}</th>}<th>{t('Class')}</th><th>{t('Addresses')}</th><th>{t('Listeners')}</th><th>{t('Status')}</th><th className="col-num">{t('Routes')}</th><AgeTh by={gwAge} /></tr></thead>
                        <tbody>
                          {gwAge.sort(gws).map((g) => {
                            const ls = new Map((g.status?.listeners ?? []).map((l) => [l.name, l]));
                            return (
                              <tr key={g.metadata.uid}>
                                <td><button className="name" onClick={() => setYaml({ apiVersion: gwApiVersion, kind: 'Gateway', ...g })}><IconNetwork /><span>{g.metadata.name}</span></button></td>
                                {nsCol && <td className="muted">{g.metadata.namespace}</td>}
                                <td>{g.spec?.gatewayClassName}</td>
                                <td className="mono">{g.status?.addresses?.length ? <Lines xs={g.status.addresses.map((a) => a.value)} /> : <span className="muted">—</span>}</td>
                                <td className="mono wrap">
                                  {(g.spec?.listeners ?? []).map((l) => {
                                    const st = ls.get(l.name);
                                    const bad = (st?.conditions ?? []).find((c) => (c.type === 'Programmed' || c.type === 'Accepted' || c.type === 'ResolvedRefs') && c.status === 'False');
                                    return (
                                      <div key={l.name} title={bad ? `${bad.type}: ${bad.reason} ${bad.message ?? ''}` : undefined} className={bad ? 'err' : undefined}>
                                        {l.name} · {l.protocol}:{l.port}{l.hostname ? ` · ${l.hostname}` : ''}{l.tls?.mode && l.tls.mode !== 'Terminate' ? ` · ${l.tls.mode}` : ''}
                                      </div>
                                    );
                                  })}
                                </td>
                                <td><Pill s={gatewayStatus(g)} /></td>
                                <td className="col-num">{(g.status?.listeners ?? []).reduce((n, l) => n + (l.attachedRoutes ?? 0), 0)}</td>
                                <td className="muted">{age(g.metadata.creationTimestamp)}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
          </Card>

          {ver && (
            <Card title={t('Routes')} full>
              {httpQ.error ? <p className="err">{msg(httpQ.error)}</p>
                : !shownRoutes.length ? <p className="muted">{ns ? t('No HTTPRoutes or GRPCRoutes in {ns}.', { ns }) : t('No HTTPRoutes or GRPCRoutes.')}</p>
                  : (
                    <table className="mini">
                      <thead><tr><th>{t('Name')}</th>{nsCol && <th>{t('Namespace')}</th>}<th>{t('Type')}</th><th>{t('Gateways')}</th><th>{t('Hostnames')}</th><th>{t('Rules')}</th><AgeTh by={routeAge} /></tr></thead>
                      <tbody>
                        {routeAge.sort(shownRoutes).map((r) => (
                          <tr key={r.metadata.uid}>
                            <td><button className="name" onClick={() => setYaml({ apiVersion: gwApiVersion, ...r })}><IconNetwork /><span>{r.metadata.name}</span></button></td>
                            {nsCol && <td className="muted">{r.metadata.namespace}</td>}
                            <td className="muted">{r.kind}</td>
                            <td>
                              {parentsOf(r).map((g) => {
                                const st = routeStatus(r, g);
                                return (
                                  <div key={g}>
                                    {g.split('/')[0] === r.metadata.namespace ? g.split('/')[1] : g} {st && <Pill s={st} />}
                                  </div>
                                );
                              })}
                            </td>
                            <td className="mono">{r.spec?.hostnames?.length ? <Lines xs={r.spec.hostnames} /> : <span className="muted">{t('any')}</span>}</td>
                            <td className="mono wrap">{(r.spec?.rules ?? []).map(ruleText).join('\n')}</td>
                            <td className="muted">{age(r.metadata.creationTimestamp)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
            </Card>
          )}

          <Card title={t('Services')} full>
            {!svcs.length ? <p className="muted">{t('Nothing to show here.')}</p> : (
              <table className="mini">
                <thead>
                  <tr>
                    <th>{t('Name')}</th>{nsCol && <th>{t('Namespace')}</th>}<th>{t('Type')}</th><th>Cluster IP</th><th>{t('External')}</th><th>{t('Ports')}</th>
                    <th className="col-num" title={t('Ready pods / all')}>{t('Endpoints')}</th><th>{t('Workloads')}</th>{ver && <th>{t('Gateways')}</th>}<AgeTh by={svcAge} />
                  </tr>
                </thead>
                <tbody>
                  {svcAge.sort(svcs).map((s) => {
                    const ws = [...(back.get(okey(s))?.values() ?? [])];
                    const ready = ws.reduce((n, w) => n + nReady(w), 0), total = ws.reduce((n, w) => n + w.pods.size, 0);
                    const ext = s.spec?.type === 'ExternalName' ? [(s.spec as any).externalName as string] : external(s);
                    return (
                      <tr key={s.metadata.uid}>
                        <td><button className="name" onClick={() => setYaml({ apiVersion: 'v1', kind: 'Service', ...s })}><IconLayers /><span>{s.metadata.name}</span></button></td>
                        {nsCol && <td className="muted">{s.metadata.namespace}</td>}
                        <td className="muted">{s.spec?.type ?? 'ClusterIP'}</td>
                        <td className="mono">{s.spec?.clusterIP === 'None' ? <span className="muted" title={t('Headless: the name resolves to the pods themselves')}>None</span> : s.spec?.clusterIP}</td>
                        <td className="mono">{ext.length ? <Lines xs={ext} /> : (s.spec?.type === 'LoadBalancer' ? <span className="pill warn">{t('pending')}</span> : <span className="muted">—</span>)}</td>
                        <td className="mono"><Lines xs={(s.spec?.ports ?? []).map(portText)} /></td>
                        <td className="col-num">{s.spec?.type === 'ExternalName' ? <span className="muted">—</span> : <span className={`pill ${readyTone(ready, total)}`}>{ready}/{total}</span>}</td>
                        <td>
                          {ws.map((w) => (
                            <div key={w.id}>{w.href ? <a className="link" href={w.href}>{w.name}</a> : w.name} <span className="muted sub">{w.kind}</span></div>
                          ))}
                          {!ws.length && <span className="muted">{s.spec?.selector ? t('no pod') : t('no selector')}</span>}
                        </td>
                        {ver && <td>{svcGws(okey(s)).map((g) => <div key={g}>{g.split('/')[0] === s.metadata.namespace ? g.split('/')[1] : g}</div>)}</td>}
                        <td className="muted">{age(s.metadata.creationTimestamp)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Card>
        </div>
      )}
      {yaml && (
        <YamlDrawer ctx={ctx} res={resOf(yaml.kind)} o={yaml} onClose={() => setYaml(undefined)} onSaved={() => qc.invalidateQueries({ queryKey: ['k8s-net', ctx] })} />
      )}
    </div>
  );
}
