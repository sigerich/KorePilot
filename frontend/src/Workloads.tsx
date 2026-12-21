// The "Kubernetes" side of the console: Deployments, StatefulSets, DaemonSets, Jobs, CronJobs and Pods.
// Read-only, plus pod logs, restart (like `kubectl rollout restart`) and scale. No exec, no YAML editing.
// Routes: #/k8s/<kind> and #/k8s/<kind>/<namespace>/<name>. This page loads its own data: only the open
// list is watched (one stream, see the connection limit in the README); a detail page polls instead.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ReactNode, useEffect, useRef, useState } from 'react';
import { t } from './i18n';
import { IconChevron, IconClock, IconCode, IconCube, IconLayers, IconRefresh, IconScale, IconSearch, IconX } from './Icons';
import { base, k8s, KObj, R, Res, resPath, unauthorized, useWatchList } from './k8s';
import { NodeLink } from './Nodes';
import { Card, Field, HelpLink, KV, YamlDrawer } from './ui';
import { age, Condition } from './vm';

export type Kind = 'deployments' | 'statefulsets' | 'daemonsets' | 'jobs' | 'cronjobs' | 'pods';
type Def = { kind: string; label: string; res: Res; restart?: boolean; scale?: boolean };

const apps = (plural: string): Res => ({ group: 'apps', version: 'v1', plural, namespaced: true });
const batch = (plural: string): Res => ({ group: 'batch', version: 'v1', plural, namespaced: true });
export const KINDS: Record<Kind, Def> = {
  deployments: { kind: 'Deployment', label: 'Deployments', res: apps('deployments'), restart: true, scale: true },
  statefulsets: { kind: 'StatefulSet', label: 'StatefulSets', res: apps('statefulsets'), restart: true, scale: true },
  daemonsets: { kind: 'DaemonSet', label: 'DaemonSets', res: apps('daemonsets'), restart: true },
  jobs: { kind: 'Job', label: 'Jobs', res: batch('jobs') },
  cronjobs: { kind: 'CronJob', label: 'CronJobs', res: batch('cronjobs') },
  pods: { kind: 'Pod', label: 'Pods', res: { version: 'v1', plural: 'pods', namespaced: true } },
};
export const KIND_LIST = Object.keys(KINDS) as Kind[];

const wlHref = (k: Kind, ns?: string, name?: string) => `#/k8s/${k}${ns && name ? `/${encodeURIComponent(ns)}/${encodeURIComponent(name)}` : ''}`;

/** The part of the hash after "#/k8s/": "deployments" or "deployments/<namespace>/<name>". */
export function parseWorkload(s?: string): { kind: Kind; ns?: string; name?: string } {
  const [k, ns, name] = (s ?? '').split('/');
  const kind = KIND_LIST.find((x) => x === k) ?? 'deployments';
  return name ? { kind, ns, name } : { kind };
}

// ---------------------------------------------------------------- status

type Cont = { name: string; image?: string; ports?: { containerPort: number; protocol?: string }[]; resources?: { requests?: Record<string, string>; limits?: Record<string, string> } };
type CState = { waiting?: { reason?: string; message?: string }; running?: { startedAt?: string }; terminated?: { reason?: string; exitCode?: number; signal?: number } };
type CStatus = { name: string; ready?: boolean; restartCount?: number; state?: CState; lastState?: CState };
type Status = { text: string; tone: 'live' | 'warn' | 'down' | 'idle' };

const isBad = (s: string) => /Err|BackOff|CrashLoop|Failed|Evicted|OOMKilled|Invalid|CannotRun|DeadlineExceeded|NodeLost/i.test(s);
const endReason = (x: NonNullable<CState['terminated']>) => x.reason || (x.signal ? `Signal:${x.signal}` : `ExitCode:${x.exitCode ?? '?'}`);

/** What `kubectl get pods` prints in its STATUS column. */
export function podStatus(p: KObj): Status {
  const st = p.status ?? {};
  if ((p.metadata as any).deletionTimestamp) return { text: 'Terminating', tone: 'warn' };
  let text: string = st.reason || st.phase || 'Unknown';
  const specs: any[] = p.spec?.initContainers ?? [];
  const inits: CStatus[] = st.initContainerStatuses ?? [];
  // the first init container that isn't done; sidecars (restartPolicy Always) are done once they run
  const i = inits.findIndex((c) => {
    const sidecar = specs.find((s) => s.name === c.name)?.restartPolicy === 'Always';
    return sidecar ? !c.state?.running : c.state?.terminated?.exitCode !== 0;
  });
  if (i >= 0 && st.phase !== 'Succeeded' && st.phase !== 'Failed') {
    const s = inits[i].state;
    const why = s?.terminated ? endReason(s.terminated) : s?.waiting?.reason !== 'PodInitializing' ? s?.waiting?.reason : undefined;
    text = why ? `Init:${why}` : `Init:${i}/${specs.length}`;
  } else {
    const cs: CStatus[] = st.containerStatuses ?? [];
    const c = cs.find((x) => x.state?.waiting?.reason) ?? cs.find((x) => x.state?.terminated && x.state.terminated.exitCode !== 0);
    if (c && !st.reason) text = c.state!.waiting?.reason ?? endReason(c.state!.terminated!);
    else if (st.phase === 'Succeeded') text = 'Completed';
  }
  if (isBad(text)) return { text, tone: 'down' };
  if (text === 'Completed') return { text, tone: 'idle' };
  const ready = st.conditions?.some((c: Condition) => c.type === 'Ready' && c.status === 'True');
  return { text, tone: text === 'Running' && ready ? 'live' : 'warn' };
}

const podReady = (p: KObj) => {
  const cs: CStatus[] = p.status?.containerStatuses ?? [];
  return `${cs.filter((c) => c.ready).length}/${p.spec?.containers?.length ?? 0}`;
};
const restarts = (p: KObj) => ((p.status?.containerStatuses ?? []) as CStatus[]).reduce((n, c) => n + (c.restartCount ?? 0), 0);

const condTrue = (o: KObj, type: string) => o.status?.conditions?.find((c: Condition) => c.type === type && c.status === 'True');

/** Wanted / ready pods of a Deployment, StatefulSet or DaemonSet. */
function replicas(k: Kind, o: KObj) {
  const st = o.status ?? {};
  return k === 'daemonsets'
    ? { want: st.desiredNumberScheduled ?? 0, ready: st.numberReady ?? 0 }
    : { want: o.spec?.replicas ?? 1, ready: st.readyReplicas ?? 0 };
}

export function workloadStatus(k: Kind, o: KObj): Status {
  if (k === 'pods') return podStatus(o);
  const st = o.status ?? {};
  if (k === 'cronjobs') return o.spec?.suspend ? { text: t('Suspended'), tone: 'idle' } : { text: t('Scheduled'), tone: 'live' };
  if (k === 'jobs') {
    if (condTrue(o, 'Failed')) return { text: t('Failed'), tone: 'down' };
    if (condTrue(o, 'Complete')) return { text: t('Completed'), tone: 'idle' };
    if (o.spec?.suspend) return { text: t('Suspended'), tone: 'idle' };
    return st.active ? { text: t('Running'), tone: 'live' } : { text: t('Pending'), tone: 'warn' };
  }
  const { want, ready } = replicas(k, o);
  const seen = (st.observedGeneration ?? 0) >= ((o.metadata as any).generation ?? 0);
  if (seen && k !== 'daemonsets' && want === 0) return { text: t('Scaled to 0'), tone: 'idle' };
  if (seen && k === 'daemonsets' && want === 0) return { text: t('No matching node'), tone: 'idle' };
  if (st.conditions?.some((c: Condition) => c.type === 'Progressing' && c.reason === 'ProgressDeadlineExceeded')) return { text: t('Rollout stuck'), tone: 'down' };
  // pods already on the latest template; only meaningful when the controller replaces them by itself
  const updated = k === 'deployments' ? st.updatedReplicas ?? 0
    : k === 'daemonsets' && o.spec?.updateStrategy?.type !== 'OnDelete' ? st.updatedNumberScheduled ?? 0 : want;
  if (!seen || updated < want) return { text: t('Updating'), tone: 'warn' };
  if (ready >= want) return { text: t('Ready'), tone: 'live' };
  return ready === 0 ? { text: t('Unavailable'), tone: 'down' } : { text: t('Degraded'), tone: 'warn' };
}

function readyText(k: Kind, o: KObj) {
  if (k === 'pods') return podReady(o);
  if (k === 'cronjobs') return undefined;
  if (k === 'jobs') return `${o.status?.succeeded ?? 0}/${o.spec?.completions ?? 1}`;
  const r = replicas(k, o);
  return `${r.ready}/${r.want}`;
}

const podSpec = (k: Kind, o: KObj) => (k === 'pods' ? o.spec : k === 'cronjobs' ? o.spec?.jobTemplate?.spec?.template?.spec : o.spec?.template?.spec) ?? {};
const images = (k: Kind, o: KObj): string[] => [...new Set<string>((podSpec(k, o).containers ?? []).map((c: Cont) => c.image ?? ''))];

/** A virt-launcher pod, i.e. a running VM: the VM's name. */
const vmOfPod = (p: KObj) => p.metadata.ownerReferences?.find((r) => r.kind === 'VirtualMachineInstance')?.name
  ?? (p.metadata.labels?.['kubevirt.io'] === 'virt-launcher' ? p.metadata.labels['vm.kubevirt.io/name'] ?? p.metadata.name : undefined);

/** What owns an object: a link when it has a page here. A ReplicaSet stands for its Deployment. */
function Owner({ o, vmNs }: { o: KObj; vmNs: string }) {
  const ns = o.metadata.namespace!;
  const r = o.metadata.ownerReferences?.[0];
  if (!r) return null;
  if (r.kind === 'VirtualMachineInstance') {
    return ns === vmNs ? <a className="link" href={`#/vm/${encodeURIComponent(r.name)}`}>VM {r.name}</a> : <>VM {r.name}</>;
  }
  const hash = o.metadata.labels?.['pod-template-hash'];
  const own = r.kind === 'ReplicaSet' && hash && r.name.endsWith(`-${hash}`) ? { kind: 'Deployment', name: r.name.slice(0, -hash.length - 1) } : r;
  const k = KIND_LIST.find((x) => KINDS[x].kind === own.kind);
  return k ? <a className="link" href={wlHref(k, ns, own.name)}>{own.kind} {own.name}</a> : <>{own.kind} {own.name}</>;
}

const Pill = ({ s }: { s: Status }) => <span className={`pill ${s.tone}`}>{s.text}</span>;
const msg = (e: unknown) => (e as Error).message;

// ---------------------------------------------------------------- list

const NS_KEY = (ctx: string) => `korepilot.k8sNs.${ctx}`;
const MAX_ROWS = 500;

/** Namespace picker; a token that may not list namespaces types one instead. */
function NsPicker({ ctx, value, onChange }: { ctx: string; value: string; onChange: (ns: string) => void }) {
  const list = useQuery({
    queryKey: ['namespaces', ctx],
    retry: false,
    refetchOnMount: 'always',
    queryFn: () => k8s<{ items: KObj[] }>(ctx, resPath(R.namespaces)).then((l) => l.items.map((n) => n.metadata.name)),
  });
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  if (list.error) {
    return (
      <form className="search small" onSubmit={(e) => (e.preventDefault(), onChange(text.trim()))}>
        <input aria-label={t('Namespace')} placeholder={t('Namespace (empty = all)')} value={text} onChange={(e) => setText(e.target.value)} onBlur={() => onChange(text.trim())} />
      </form>
    );
  }
  const names = list.data ?? [];
  return (
    <select className="ns-select" aria-label={t('Namespace')} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t('All namespaces')}</option>
      {value && !names.includes(value) && <option value={value}>{value}</option>}
      {names.map((n) => <option key={n} value={n}>{n}</option>)}
    </select>
  );
}

function WorkloadList({ ctx, kind, fixedNs }: { ctx: string; kind: Kind; fixedNs?: string }) {
  const def = KINDS[kind];
  const [pickedNs, setNsState] = useState(() => localStorage.getItem(NS_KEY(ctx)) ?? '');
  const ns = fixedNs ?? pickedNs; // a tenant user: their own namespace only
  const setNs = (v: string) => (setNsState(v), localStorage.setItem(NS_KEY(ctx), v));
  const [filter, setFilter] = useState('');
  const [withVms, setWithVms] = useState(false);
  const [logsOf, setLogsOf] = useState<KObj>();
  const list = useWatchList<KObj>(ctx, def.res, ns || undefined);

  const q = filter.trim().toLowerCase();
  const all = list.data?.items ?? [];
  const vmPods = kind === 'pods' ? all.filter(vmOfPod).length : 0;
  const shown = all.filter((o) => (kind !== 'pods' || withVms || !vmOfPod(o))
    && (!q || o.metadata.name.toLowerCase().includes(q) || images(kind, o).some((i) => i.toLowerCase().includes(q))));
  const pods = kind === 'pods', cron = kind === 'cronjobs';
  const canLogs = useCan(ctx, ns, 'get', KINDS.pods.res, '', 'log', pods);

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title"><h1>{def.label}</h1><HelpLink topic="kubernetes" /></div>
        <div className="toolbar">
          {vmPods > 0 && (
            <label className="ns-check">
              <input type="checkbox" checked={withVms} onChange={(e) => setWithVms(e.target.checked)} /> {t('Show VM pods ({n})', { n: vmPods })}
            </label>
          )}
          {fixedNs ? <span className="tag mono" title={t('Namespace')}>{fixedNs}</span> : <NsPicker ctx={ctx} value={ns} onChange={setNs} />}
          <label className="search small">
            <IconSearch />
            <input placeholder={t('Filter by name or image')} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
        </div>
      </div>
      <div className="table-wrap">
        {list.error ? (
          <div className="state">
            <p>{def.label}: {msg(list.error)}</p>
            <p>{t('If your token is limited to some namespaces, pick one of them above.')}</p>
          </div>
        ) : !list.data ? (
          <div className="state"><p>{t('Loading…')}</p></div>
        ) : !shown.length ? (
          <div className="state"><IconLayers width={28} height={28} /><p>{t('Nothing to show here.')}</p></div>
        ) : (
          <table className="objects">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                {!ns && <th>{t('Namespace')}</th>}
                <th>{t('Status')}</th>
                {cron ? <><th>{t('Schedule')}</th><th>{t('Last run')}</th></> : <th className="col-num">{kind === 'jobs' ? t('Completions') : t('Ready')}</th>}
                {pods && <><th className="col-num">{t('Restarts')}</th><th className="hide-sm">{t('Node')}</th><th className="hide-sm">IP</th></>}
                {!pods && <th className="hide-sm">{t('Images')}</th>}
                <th className="col-num">{t('Age')}</th>
                {pods && <th className="col-actions" />}
              </tr>
            </thead>
            <tbody>
              {shown.slice(0, MAX_ROWS).map((o) => (
                <tr key={o.metadata.uid}>
                  <td>
                    <a className="name" href={wlHref(kind, o.metadata.namespace, o.metadata.name)}>
                      {cron || kind === 'jobs' ? <IconClock /> : pods ? <IconCube /> : <IconLayers />}
                      <span className="truncate">{o.metadata.name}</span>
                    </a>
                    {pods && vmOfPod(o) && <span className="chip dev-chip">VM</span>}
                  </td>
                  {!ns && <td className="muted">{o.metadata.namespace}</td>}
                  <td><Pill s={workloadStatus(kind, o)} /></td>
                  {cron
                    ? <><td className="mono">{o.spec?.schedule}</td><td className="muted">{o.status?.lastScheduleTime ? t('{age} ago', { age: age(o.status.lastScheduleTime) }) : '—'}</td></>
                    : <td className="col-num">{readyText(kind, o)}</td>}
                  {pods && (
                    <>
                      <td className="col-num">{restarts(o)}</td>
                      <td className="hide-sm"><NodeLink name={o.spec?.nodeName} /></td>
                      <td className="hide-sm mono">{o.status?.podIP}</td>
                    </>
                  )}
                  {!pods && <td className="hide-sm mono muted wl-images" title={images(kind, o).join('\n')}>{images(kind, o).join(', ')}</td>}
                  <td className="col-num muted">{age(o.metadata.creationTimestamp)}</td>
                  {pods && (
                    <td className="col-actions">
                      <button className="btn btn-sm" disabled={canLogs === false} title={canLogs === false ? t('Your token does not allow this') : undefined} onClick={() => setLogsOf(o)}>
                        {t('Logs')}
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="browser-foot">
        {shown.length > MAX_ROWS ? t('First {max} of {n}: use the filter or pick a namespace', { max: MAX_ROWS, n: shown.length }) : t('{n} shown', { n: shown.length })}
      </div>
      {logsOf && <Logs ctx={ctx} pod={logsOf} onClose={() => setLogsOf(undefined)} />}
    </div>
  );
}

// ---------------------------------------------------------------- detail

/** LabelSelector -> the labelSelector= query syntax. */
export function selectorString(s?: { matchLabels?: Record<string, string>; matchExpressions?: { key: string; operator: string; values?: string[] }[] }) {
  return [
    ...Object.entries(s?.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`),
    ...(s?.matchExpressions ?? []).map((e) =>
      e.operator === 'Exists' ? e.key : e.operator === 'DoesNotExist' ? `!${e.key}` : `${e.key} ${e.operator === 'In' ? 'in' : 'notin'} (${(e.values ?? []).join(',')})`),
  ].join(',');
}

/** May the signed-in user do this? undefined while asking, or when the cluster won't say. */
function useCan(ctx: string, ns: string, verb: string, res: Res, name: string, sub?: string, enabled = true) {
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

const patch = (ctx: string, path: string, body: unknown) =>
  k8s(ctx, path, { method: 'PATCH', headers: { 'Content-Type': 'application/merge-patch+json' }, body: JSON.stringify(body) });

/** Restart / scale dialog. */
function ActionDialog({ ctx, kind, o, action, onClose, onDone }: { ctx: string; kind: Kind; o: KObj; action: 'restart' | 'scale'; onClose: () => void; onDone: () => void }) {
  const { res } = KINDS[kind];
  const { name, namespace } = o.metadata;
  const cur = o.spec?.replicas ?? 1;
  const [n, setN] = useState(String(cur));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const valid = action === 'restart' || /^\d{1,5}$/.test(n);
  const danger = action === 'restart' || n === '0';

  const run = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const path = resPath(res, namespace, name);
      if (action === 'scale') await patch(ctx, `${path}/scale`, { spec: { replicas: Number(n) } });
      // what `kubectl rollout restart` does: a new annotation makes a new pod template, hence a rollout
      else await patch(ctx, path, { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() } } } } });
      onDone();
      onClose();
    } catch (e) {
      setErr(msg(e));
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="dialog" onClick={(e) => e.stopPropagation()} onSubmit={(e) => (e.preventDefault(), valid && !busy && run())}>
        <div className="dialog-head">
          <h2>{t(action === 'scale' ? 'Scale' : 'Restart')} {name}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div className="dialog-body">
          {action === 'restart' ? (
            <p>{o.spec?.updateStrategy?.type === 'OnDelete'
              ? t('Restart {n}? Its update strategy is OnDelete: each pod is only replaced once you delete it.', { n: name })
              : t('Restart {n}? Its pods are replaced step by step, following its update strategy.', { n: name })}</p>
          ) : (
            <Field label={t('Replicas')} hint={n === '0' ? t('0 stops every pod.') : t('Now: {n}. If an autoscaler manages it, it may change this again.', { n: cur })}>
              <input type="number" min={0} max={99999} value={n} onChange={(e) => setN(e.target.value)} autoFocus />
            </Field>
          )}
          {err && <p className="err">{err}</p>}
        </div>
        <div className="dialog-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button>
          <button type="submit" className={`btn ${danger ? 'btn-danger solid' : 'btn-primary'}`} disabled={!valid || busy}>
            {busy ? t('Working…') : t(action === 'scale' ? 'Scale' : 'Restart')}
          </button>
        </div>
      </form>
    </div>
  );
}

function ChildTable({ kind, items, onLogs }: { kind: 'pods' | 'jobs'; items: KObj[]; onLogs?: (p: KObj) => void }) {
  const pods = kind === 'pods';
  return (
    <table className="mini">
      <thead>
        <tr>
          <th>{t('Name')}</th><th>{t('Status')}</th><th className="col-num">{pods ? t('Ready') : t('Completions')}</th>
          {pods && <><th className="col-num">{t('Restarts')}</th><th>{t('Node')}</th><th>IP</th></>}
          <th className="col-num">{t('Age')}</th>{pods && <th />}
        </tr>
      </thead>
      <tbody>
        {items.map((p) => (
          <tr key={p.metadata.uid}>
            <td><a className="link" href={wlHref(kind, p.metadata.namespace, p.metadata.name)}>{p.metadata.name}</a></td>
            <td><Pill s={workloadStatus(kind, p)} /></td>
            <td className="col-num">{readyText(kind, p)}</td>
            {pods && <><td className="col-num">{restarts(p)}</td><td><NodeLink name={p.spec?.nodeName} /></td><td className="mono">{p.status?.podIP}</td></>}
            <td className="col-num muted">{age(p.metadata.creationTimestamp)}</td>
            {pods && <td><button className="btn btn-sm" onClick={() => onLogs?.(p)}>{t('Logs')}</button></td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function WorkloadDetail({ ctx, kind, ns, name, vmNs }: { ctx: string; kind: Kind; ns: string; name: string; vmNs: string }) {
  const def = KINDS[kind];
  const qc = useQueryClient();
  const [yaml, setYaml] = useState(false);
  const [logsOf, setLogsOf] = useState<KObj>();
  const [action, setAction] = useState<'restart' | 'scale'>();
  const key = ['workload', ctx, kind, ns, name];
  const obj = useQuery({ queryKey: key, refetchOnMount: 'always', refetchInterval: 5_000, queryFn: () => k8s<KObj>(ctx, resPath(def.res, ns, name)) });
  const o = obj.data;

  // children: a CronJob's Jobs (by owner), anything else's Pods (by selector)
  const child: 'pods' | 'jobs' | undefined = kind === 'pods' ? undefined : kind === 'cronjobs' ? 'jobs' : 'pods';
  const selector = child === 'pods' ? selectorString(o?.spec?.selector) : '';
  const uid = o?.metadata.uid;
  const kids = useQuery({
    queryKey: ['workload-children', ctx, kind, ns, name, uid, selector],
    enabled: !!o && (child === 'jobs' || !!selector),
    refetchOnMount: 'always',
    refetchInterval: 5_000,
    queryFn: async () => {
      const l = await k8s<{ items: KObj[] }>(ctx, `${resPath(KINDS[child!].res, ns)}${selector ? `?labelSelector=${encodeURIComponent(selector)}` : ''}`);
      const items = child === 'jobs' ? l.items.filter((j) => j.metadata.ownerReferences?.some((r) => r.uid === uid)) : l.items;
      return items.sort((a, b) => (b.metadata.creationTimestamp ?? '').localeCompare(a.metadata.creationTimestamp ?? ''));
    },
  });
  const events = useQuery({
    queryKey: ['workload-events', ctx, kind, ns, name],
    refetchOnMount: 'always',
    refetchInterval: 15_000,
    queryFn: () => k8s<{ items: any[] }>(ctx, `/api/v1/namespaces/${encodeURIComponent(ns)}/events?fieldSelector=${encodeURIComponent(`involvedObject.kind=${def.kind},involvedObject.name=${name}`)}`),
  });
  const canRestart = useCan(ctx, ns, 'patch', def.res, name, undefined, !!def.restart);
  const canScale = useCan(ctx, ns, 'patch', def.res, name, 'scale', !!def.scale);
  const canLogs = useCan(ctx, ns, 'get', KINDS.pods.res, '', 'log', kind === 'pods' || child === 'pods');

  if (!o) {
    return (
      <div className="state">
        <p>{obj.error ? msg(obj.error) : t('Loading…')}</p>
        <a className="btn" href={wlHref(kind)}>{t('Back to the list')}</a>
      </div>
    );
  }

  const refresh = () => {
    qc.invalidateQueries({ queryKey: key });
    qc.invalidateQueries({ queryKey: ['workload-children', ctx, kind, ns, name] });
  };
  const denied = t('Your token does not allow this');
  const spec = podSpec(kind, o);
  const cstat = new Map<string, CStatus>([...(o.status?.initContainerStatuses ?? []), ...(o.status?.containerStatuses ?? [])].map((c: CStatus) => [c.name, c]));
  const containers: (Cont & { init?: boolean })[] = [...(spec.initContainers ?? []).map((c: Cont) => ({ ...c, init: true })), ...(spec.containers ?? [])];
  const conds: Condition[] = o.status?.conditions ?? [];
  const evs = [...(events.data?.items ?? [])].sort((a, b) => (b.lastTimestamp ?? b.eventTime ?? '').localeCompare(a.lastTimestamp ?? a.eventTime ?? ''));
  const res = (r?: Record<string, string>) => [r?.cpu && `${r.cpu} CPU`, r?.memory].filter(Boolean).join(' · ') || '—';
  const labels = Object.entries(o.metadata.labels ?? {});
  const when = (ts?: string): ReactNode => ts && <span title={ts}>{t('{age} ago', { age: age(ts) })}</span>;

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title">
          <a className="crumb" href={wlHref(kind)}>{def.label}</a>
          <IconChevron className="crumb-sep" />
          <h1>{name}</h1>
          <HelpLink topic="kubernetes" />
          <Pill s={workloadStatus(kind, o)} />
        </div>
        <div className="toolbar">
          {kind === 'pods' && (
            <button className="btn btn-sm" disabled={canLogs === false} title={canLogs === false ? denied : undefined} onClick={() => setLogsOf(o)}>{t('Logs')}</button>
          )}
          {def.scale && <button className="btn btn-sm" disabled={canScale === false} title={canScale === false ? denied : undefined} onClick={() => setAction('scale')}><IconScale /> {t('Scale')}</button>}
          {def.restart && (
            <button
              className="btn btn-sm btn-danger"
              disabled={canRestart === false || !!o.spec?.paused}
              title={canRestart === false ? denied : o.spec?.paused ? t('Its rollout is paused') : undefined}
              onClick={() => setAction('restart')}
            >
              <IconRefresh /> {t('Restart')}
            </button>
          )}
          <button className="btn btn-sm" onClick={() => setYaml(true)}><IconCode /> YAML</button>
        </div>
      </div>
      {obj.error && <div className="errbar"><span>{msg(obj.error)}</span></div>}

      <div className="detail">
        <Card title={t('Overview')} full>
          <KV cols={2} rows={[
            [t('Namespace'), ns],
            [t('Created'), when(o.metadata.creationTimestamp)],
            [t('Owner'), o.metadata.ownerReferences?.length ? <Owner o={o} vmNs={vmNs} /> : undefined],
            [kind === 'jobs' ? t('Completions') : t('Ready'), readyText(kind, o)],
            [t('Update strategy'), o.spec?.strategy?.type ?? o.spec?.updateStrategy?.type],
            [t('Schedule'), o.spec?.schedule && <span className="mono">{o.spec.schedule}{o.spec.timeZone ? ` (${o.spec.timeZone})` : ''}</span>],
            [t('Last run'), when(o.status?.lastScheduleTime)],
            [t('Started'), when(o.status?.startTime)],
            [t('Finished'), when(o.status?.completionTime)],
            [t('Node'), kind === 'pods' && o.spec?.nodeName ? <NodeLink name={o.spec.nodeName} /> : undefined],
            ['IP', o.status?.podIP && <span className="mono">{o.status.podIP}</span>],
            [t('Restarts'), kind === 'pods' ? restarts(o) : undefined],
            ['QoS', o.status?.qosClass],
            [t('Service account'), spec.serviceAccountName],
            [t('Message'), o.status?.message],
          ]} />
        </Card>

        {child && (
          <Card title={KINDS[child].label} full>
            {kids.error ? <p className="err">{msg(kids.error)}</p>
              : kids.data?.length ? <ChildTable kind={child} items={kids.data} onLogs={canLogs === false ? undefined : setLogsOf} />
                : <p className="muted">{kids.isLoading ? t('Loading…') : t('none')}</p>}
          </Card>
        )}

        <Card title={t('Containers')} full>
          <table className="mini">
            <thead>
              <tr>
                <th>{t('Name')}</th>{kind === 'pods' && <th>{t('Status')}</th>}<th>{t('Image')}</th><th>Ports</th><th>{t('Requests')}</th><th>{t('Limits')}</th>
              </tr>
            </thead>
            <tbody>
              {containers.map((c) => {
                const s = cstat.get(c.name);
                const st = s?.state;
                const text = st?.waiting ? st.waiting.reason ?? 'Waiting' : st?.terminated ? endReason(st.terminated) : st?.running ? 'Running' : '—';
                const tone = st?.running ? (s?.ready || c.init ? 'live' : 'warn') : st?.terminated?.exitCode === 0 ? 'idle' : isBad(text) || st?.terminated ? 'down' : 'warn';
                const last = s?.lastState?.terminated;
                return (
                  <tr key={c.name}>
                    <td>{c.name}{c.init && <span className="muted sub"> init</span>}</td>
                    {kind === 'pods' && (
                      <td>
                        <span className={`pill ${tone}`} title={st?.waiting?.message}>{text}</span>
                        {last && <span className="muted sub"> {t('last exit: {why}', { why: `${endReason(last)} (${last.exitCode})` })}</span>}
                      </td>
                    )}
                    <td className="mono wrap">{c.image}</td>
                    <td className="mono">{(c.ports ?? []).map((p) => `${p.containerPort}/${p.protocol ?? 'TCP'}`).join(', ') || '—'}</td>
                    <td>{res(c.resources?.requests)}</td>
                    <td>{res(c.resources?.limits)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>

        {conds.length > 0 && (
          <Card title={t('Conditions')} full>
            <table className="mini">
              <thead><tr><th>{t('Type')}</th><th>{t('Status')}</th><th>{t('Reason')}</th><th>{t('Message')}</th><th>{t('Changed')}</th></tr></thead>
              <tbody>
                {conds.map((c) => {
                  // these are good when False; a finished pod is no longer Ready, which is no fault
                  const ok = (c.status === 'True') !== /^(ReplicaFailure|Failed|FailureTarget|DisruptionTarget|Suspended)$/.test(c.type);
                  return (
                    <tr key={c.type}>
                      <td>{c.type}</td>
                      <td><span className={`pill ${ok ? 'live' : c.status === 'Unknown' ? 'warn' : c.reason === 'PodCompleted' ? 'idle' : 'down'}`}>{c.status}</span></td>
                      <td className="muted">{c.reason}</td>
                      <td className="wrap">{c.message}</td>
                      <td className="muted">{age(c.lastTransitionTime)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Card>
        )}

        {labels.length > 0 && (
          <Card title={t('Labels')} full>
            <span className="chips">{labels.map(([k, v]) => <span key={k} className="chip mono">{k}{v ? `=${v}` : ''}</span>)}</span>
          </Card>
        )}

        <Card title={t('Events')} full>
          <table className="mini">
            <thead><tr><th>{t('Type')}</th><th>{t('Reason')}</th><th>{t('Message')}</th><th className="col-num">{t('Count')}</th><th>{t('Last seen')}</th></tr></thead>
            <tbody>
              {evs.map((e) => (
                <tr key={e.metadata.uid}>
                  <td><span className={`pill ${e.type === 'Warning' ? 'warn' : 'idle'}`}>{e.type}</span></td>
                  <td>{e.reason}</td>
                  <td className="wrap">{e.message}</td>
                  <td className="col-num">{e.count}</td>
                  <td className="muted">{age(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? e.metadata.creationTimestamp)}</td>
                </tr>
              ))}
              {events.data && !evs.length && <tr><td colSpan={5} className="muted">{t('No recent events.')}</td></tr>}
              {events.error && <tr><td colSpan={5} className="err">{msg(events.error)}</td></tr>}
            </tbody>
          </table>
        </Card>
      </div>

      {yaml && <YamlDrawer o={{ apiVersion: def.res.group ? `${def.res.group}/v1` : 'v1', kind: def.kind, ...o }} onClose={() => setYaml(false)} />}
      {logsOf && <Logs ctx={ctx} pod={logsOf} onClose={() => setLogsOf(undefined)} />}
      {action && <ActionDialog ctx={ctx} kind={kind} o={o} action={action} onClose={() => setAction(undefined)} onDone={refresh} />}
    </div>
  );
}

// ---------------------------------------------------------------- logs

const TAIL = 1000; // lines asked for at first
const MAX_CHARS = 2_000_000; // kept in the page while following; the oldest lines go first

function Logs({ ctx, pod, onClose }: { ctx: string; pod: KObj; onClose: () => void }) {
  const ns = pod.metadata.namespace!, name = pod.metadata.name;
  const names: string[] = [...(pod.spec?.containers ?? []), ...(pod.spec?.initContainers ?? [])].map((c: Cont) => c.name);
  const wanted = pod.metadata.annotations?.['kubectl.kubernetes.io/default-container'];
  const [container, setContainer] = useState(wanted && names.includes(wanted) ? wanted : names[0]);
  const [previous, setPrevious] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [text, setText] = useState('');
  const [state, setState] = useState<'connecting…' | 'live' | 'ended' | 'failed'>('connecting…');
  const [err, setErr] = useState<string>();
  const el = useRef<HTMLPreElement>(null);
  const stick = useRef(true); // stay at the bottom, until the user scrolls up

  useEffect(() => {
    const ac = new AbortController();
    let buf = '', timer = 0;
    const flush = () => {
      timer = 0;
      if (buf.length > MAX_CHARS) buf = buf.slice(buf.indexOf('\n', buf.length - MAX_CHARS) + 1);
      setText(buf);
    };
    stick.current = true;
    setText('');
    setErr(undefined);
    setState('connecting…');
    (async () => {
      try {
        const qs = new URLSearchParams({ container, tailLines: String(TAIL), ...(previous ? { previous: 'true' } : { follow: 'true' }) });
        const r = await fetch(`${base(ctx)}/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(name)}/log?${qs}`, { signal: ac.signal });
        if (r.status === 401) unauthorized();
        if (!r.ok || !r.body) {
          const body = await r.text();
          let m = body.trim() || `${r.status} ${r.statusText}`;
          try { m = JSON.parse(body).message ?? m; } catch { /* plain text */ }
          throw new Error(m);
        }
        if (!previous) setState('live');
        const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          timer ||= window.setTimeout(flush, 150); // a chatty pod must not re-render on every chunk
        }
        if (ac.signal.aborted) return;
        flush();
        setState('ended');
      } catch (e) {
        if (ac.signal.aborted) return;
        flush();
        setErr(msg(e));
        setState('failed');
      }
    })();
    return () => (ac.abort(), clearTimeout(timer));
  }, [ctx, ns, name, container, previous, attempt]);

  useEffect(() => {
    if (stick.current && el.current) el.current.scrollTop = el.current.scrollHeight;
  }, [text]);

  return (
    <div className="modal-backdrop">
      <div className="modal">
        <div className="modal-head">
          <h2 className="truncate">{name}</h2>
          <span className="muted">{t('logs')}</span>
          <span className={`pill ${state === 'live' ? 'live' : state === 'failed' ? 'down' : state === 'ended' ? 'idle' : 'warn'}`}>{t(state)}</span>
          <span className="spacer" />
          {names.length > 1 && (
            <select className="ns-select" aria-label={t('Container')} value={container} onChange={(e) => setContainer(e.target.value)}>
              {names.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          )}
          <label className="ns-check" title={t('Logs of the container before its last restart')}>
            <input type="checkbox" checked={previous} onChange={(e) => setPrevious(e.target.checked)} /> {t('Previous run')}
          </label>
          {(state === 'ended' || state === 'failed') && <button className="btn btn-sm" onClick={() => setAttempt((a) => a + 1)}>{t('Reload')}</button>}
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        {err && <div className="errbar"><span>{err}</span></div>}
        <pre
          ref={el}
          className="logs"
          tabIndex={0}
          onScroll={(e) => {
            const x = e.currentTarget;
            stick.current = x.scrollHeight - x.scrollTop - x.clientHeight < 40;
          }}
        >
          {text || (state === 'live' || state === 'ended' ? t('No output yet.') : '')}
        </pre>
      </div>
    </div>
  );
}

/** fixedNs: a tenant user's namespace, the only one they may look at (no picker, no "All namespaces"). */
export function WorkloadsView({ ctx, route, vmNs, fixedNs }: { ctx: string; route?: string; vmNs: string; fixedNs?: string }) {
  const w = parseWorkload(route);
  // keyed: filters, dialogs and the remembered namespace never carry over to another page or cluster
  return w.name
    ? <WorkloadDetail key={`${ctx}/${w.kind}/${w.ns}/${w.name}`} ctx={ctx} kind={w.kind} ns={w.ns!} name={w.name} vmNs={vmNs} />
    : <WorkloadList key={`${ctx}/${w.kind}/${fixedNs ?? ''}`} ctx={ctx} kind={w.kind} fixedNs={fixedNs} />;
}
