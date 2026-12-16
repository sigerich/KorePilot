import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { IconChevron, IconCpu, IconSearch, IconServer } from './Icons';
import { k8s, KObj } from './k8s';
import { Card, KV, Usage } from './ui';
import { age, bytes, Condition, cores, fmtBytes, fmtCores, sizing, tone, VM, VMI } from './vm';

export type Node = KObj<
  { unschedulable?: boolean; taints?: { key: string; value?: string; effect: string }[]; podCIDR?: string; providerID?: string },
  {
    capacity?: Record<string, string>;
    allocatable?: Record<string, string>;
    conditions?: Condition[];
    addresses?: { type: string; address: string }[];
    nodeInfo?: {
      kubeletVersion?: string;
      containerRuntimeVersion?: string;
      osImage?: string;
      kernelVersion?: string;
      architecture?: string;
      machineID?: string;
      systemUUID?: string;
    };
  }
>;
type NodeMetrics = { items: { metadata: { name: string }; usage: { cpu: string; memory: string }; timestamp?: string }[] };
type Pod = {
  metadata: { name: string; namespace: string; uid: string };
  spec: { containers: { resources?: { requests?: Record<string, string> } }[]; overhead?: Record<string, string> };
  status?: { phase?: string };
};

const KV_PREFIX = /\.node\.kubevirt\.io\/|^feature\.node\.kubernetes\.io\//;

export const nodeReady = (n: Node) => n.status?.conditions?.find((c) => c.type === 'Ready')?.status === 'True';
export const nodeStatus = (n: Node) => (nodeReady(n) ? 'Ready' : 'NotReady') + (n.spec?.unschedulable ? ' · Cordoned' : '');
const roles = (n: Node) =>
  Object.keys(n.metadata.labels ?? {})
    .filter((k) => k.startsWith('node-role.kubernetes.io/'))
    .map((k) => k.split('/')[1])
    .join(', ') || '—';
const vmSchedulable = (n: Node) => n.metadata.labels?.['kubevirt.io/schedulable'] === 'true';
const labelSet = (n: Node, prefix: string) =>
  Object.keys(n.metadata.labels ?? {}).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
// Extended resources worth showing: GPUs and other devices, minus KubeVirt's own plumbing.
const accelerators = (n: Node) =>
  Object.entries(n.status?.capacity ?? {}).filter(
    ([k, v]) => k.includes('/') && !k.startsWith('devices.kubevirt.io/') && !k.startsWith('hugepages') && v !== '0',
  );

/** Live CPU / memory use from metrics-server (null when it isn't installed). */
export function useNodeMetrics(ctx?: string) {
  return useQuery({
    queryKey: ['node-metrics', ctx],
    enabled: !!ctx,
    refetchInterval: 15_000,
    retry: false,
    queryFn: () => k8s<NodeMetrics>(ctx!, '/apis/metrics.k8s.io/v1beta1/nodes'),
  });
}

/** VM vCPU / memory placed on each node (from the running VMIs). */
function vmLoad(vms: VM[], vmis: VMI[]) {
  const by = new Map<string, { vms: { vm: VM; vmi: VMI }[]; cpu: number; mem: number }>();
  for (const vmi of vmis) {
    const node = vmi.status?.nodeName;
    const vm = vms.find((v) => v.metadata.name === vmi.metadata.name && v.metadata.namespace === vmi.metadata.namespace);
    if (!node || !vm) continue;
    const s = sizing(vm, vmi);
    const e = by.get(node) ?? { vms: [], cpu: 0, mem: 0 };
    e.vms.push({ vm, vmi });
    e.cpu += typeof s.cpu === 'number' ? s.cpu : cores(s.cpu) ?? 0;
    e.mem += bytes(vmi.status?.memory?.guestCurrent) ?? 0;
    by.set(node, e);
  }
  return by;
}

const nodeHref = (name: string) => `#/node/${encodeURIComponent(name)}`;
const vmHref = (name: string) => `#/vm/${encodeURIComponent(name)}`;
export const NodeLink = ({ name }: { name?: string }) => (name ? <a className="link" href={nodeHref(name)}>{name}</a> : null);

export function NodesList({ ctx, nodes, vms, vmis }: { ctx: string; nodes?: Node[]; vms: VM[]; vmis: VMI[] }) {
  const metrics = useNodeMetrics(ctx);
  const [filter, setFilter] = useState('');
  const load = vmLoad(vms, vmis);
  const use = new Map((metrics.data?.items ?? []).map((m) => [m.metadata.name, m.usage]));
  const shown = (nodes ?? []).filter((n) => n.metadata.name.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title"><h1>Nodes</h1></div>
        <div className="toolbar">
          <label className="search small">
            <IconSearch />
            <input placeholder="Filter nodes" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
        </div>
      </div>
      <div className="table-wrap">
        {!nodes ? (
          <div className="state"><p>Loading…</p></div>
        ) : (
          <table className="objects">
            <thead>
              <tr>
                <th>Name</th>
                <th>Status</th>
                <th>VMs</th>
                <th>CPU used</th>
                <th>Memory used</th>
                <th className="hide-sm">Allocated to VMs</th>
                <th className="hide-sm">Roles</th>
                <th className="hide-sm">Kubelet</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((n) => {
                const u = use.get(n.metadata.name);
                const l = load.get(n.metadata.name);
                const capCpu = cores(n.status?.capacity?.cpu);
                const capMem = bytes(n.status?.capacity?.memory);
                return (
                  <tr key={n.metadata.uid}>
                    <td>
                      <a className="name" href={nodeHref(n.metadata.name)}>
                        <IconCpu />
                        <span className="truncate">{n.metadata.name}</span>
                      </a>
                    </td>
                    <td>
                      <span className={`pill ${nodeReady(n) ? (n.spec?.unschedulable ? 'warn' : 'live') : 'down'}`}>{nodeStatus(n)}</span>{' '}
                      {!vmSchedulable(n) && <span className="pill idle" title="kubevirt.io/schedulable is not true">no VMs</span>}
                    </td>
                    <td>{l ? l.vms.length : 0}</td>
                    <td>{u ? <Usage used={cores(u.cpu)} total={capCpu} fmt={fmtCores} /> : <span className="muted">{metrics.error ? 'no metrics' : '…'}</span>}</td>
                    <td>{u ? <Usage used={bytes(u.memory)} total={capMem} /> : <span className="muted">{metrics.error ? 'no metrics' : '…'}</span>}</td>
                    <td className="hide-sm muted">{l ? `${l.cpu} vCPU · ${fmtBytes(l.mem)}` : '—'}</td>
                    <td className="hide-sm muted">{roles(n)}</td>
                    <td className="hide-sm muted">{n.status?.nodeInfo?.kubeletVersion}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="browser-foot">
        {shown.length} node{shown.length === 1 ? '' : 's'} · {shown.filter(nodeReady).length} ready · {shown.filter(vmSchedulable).length} can run VMs
      </div>
    </div>
  );
}

export function NodeDetail({ ctx, node, vms, vmis }: { ctx: string; node: Node; vms: VM[]; vmis: VMI[] }) {
  const name = node.metadata.name;
  const metrics = useNodeMetrics(ctx);
  const pods = useQuery({
    queryKey: ['node-pods', ctx, name],
    refetchInterval: 30_000,
    queryFn: () => k8s<{ items: Pod[] }>(ctx, `/api/v1/pods?fieldSelector=${encodeURIComponent(`spec.nodeName=${name}`)}`),
  });
  const events = useQuery({
    queryKey: ['node-events', ctx, name],
    refetchInterval: 15_000,
    queryFn: () =>
      k8s<{ items: any[] }>(ctx, `/api/v1/events?fieldSelector=${encodeURIComponent(`involvedObject.kind=Node,involvedObject.name=${name}`)}`),
  });
  const [showModels, setShowModels] = useState(false);

  const st = node.status ?? {};
  const u = metrics.data?.items.find((m) => m.metadata.name === name)?.usage;
  const load = vmLoad(vms, vmis).get(name);

  // Requests of every non-finished pod on the node, like `kubectl describe node`.
  let reqCpu = 0, reqMem = 0, podCount = 0;
  for (const p of pods.data?.items ?? []) {
    if (p.status?.phase === 'Succeeded' || p.status?.phase === 'Failed') continue;
    podCount++;
    for (const c of p.spec.containers) {
      reqCpu += cores(c.resources?.requests?.cpu) ?? 0;
      reqMem += bytes(c.resources?.requests?.memory) ?? 0;
    }
    reqCpu += cores(p.spec.overhead?.cpu) ?? 0;
    reqMem += bytes(p.spec.overhead?.memory) ?? 0;
  }

  const capCpu = cores(st.capacity?.cpu), allocCpu = cores(st.allocatable?.cpu);
  const capMem = bytes(st.capacity?.memory), allocMem = bytes(st.allocatable?.memory);
  const L = node.metadata.labels ?? {};
  const hostModel = labelSet(node, 'host-model-cpu.node.kubevirt.io/')[0];
  const vendor = labelSet(node, 'cpu-vendor.node.kubevirt.io/')[0];
  const cpuModels = labelSet(node, 'cpu-model.node.kubevirt.io/').sort();
  const machineTypes = labelSet(node, 'machine-type.node.kubevirt.io/').sort();
  const cpuFeatures = labelSet(node, 'cpu-feature.node.kubevirt.io/');
  const tsc = L['cpu-timer.node.kubevirt.io/tsc-frequency'];
  const heartbeat = node.metadata.annotations?.['kubevirt.io/heartbeat'];
  const kvDev = (k: string) => {
    const a = st.allocatable?.[`devices.kubevirt.io/${k}`];
    return a === undefined ? undefined : a === '0' ? <span className="muted">not available</span> : 'available';
  };
  const plainLabels = Object.entries(L).filter(([k]) => !KV_PREFIX.test(k));
  const hiddenLabels = Object.keys(L).length - plainLabels.length;
  const conds = st.conditions ?? [];
  const evs = [...(events.data?.items ?? [])].sort((a, b) => (b.lastTimestamp ?? b.eventTime ?? '').localeCompare(a.lastTimestamp ?? a.eventTime ?? ''));
  const ready = nodeReady(node);

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title">
          <a className="crumb" href="#/nodes">Nodes</a>
          <IconChevron className="crumb-sep" />
          <h1>{name}</h1>
          <span className={`pill ${ready ? (node.spec?.unschedulable ? 'warn' : 'live') : 'down'}`}>{nodeStatus(node)}</span>
        </div>
      </div>

      <div className="detail">
        <Card title="Overview">
          <KV rows={[
            ['Roles', roles(node)],
            ['Addresses', <span className="lines">{(st.addresses ?? []).map((a) => <span key={a.type + a.address}><span className="mono">{a.address}</span> <span className="muted">{a.type}</span></span>)}</span>],
            ['Created', <span title={node.metadata.creationTimestamp}>{age(node.metadata.creationTimestamp)} ago</span>],
            ['OS', st.nodeInfo?.osImage],
            ['Kernel', st.nodeInfo?.kernelVersion && <span className="mono">{st.nodeInfo.kernelVersion}</span>],
            ['Architecture', st.nodeInfo?.architecture],
            ['Kubelet', st.nodeInfo?.kubeletVersion],
            ['Runtime', st.nodeInfo?.containerRuntimeVersion],
            ['Pods', pods.data && `${podCount} / ${st.allocatable?.pods ?? '?'}`],
            ['Scheduling', node.spec?.unschedulable ? <span className="pill warn">Cordoned</span> : 'Schedulable'],
            ['Taints', node.spec?.taints?.length ? (
              <span className="chips">{node.spec.taints.map((t) => <span key={t.key + t.effect} className="chip mono">{t.key}{t.value ? `=${t.value}` : ''}:{t.effect}</span>)}</span>
            ) : 'none'],
          ]} />
        </Card>

        <Card title="Resources" extra={metrics.error ? <span className="muted sub">metrics-server not available</span> : undefined}>
          <table className="mini">
            <thead><tr><th /><th>CPU</th><th>Memory</th></tr></thead>
            <tbody>
              <tr>
                <td className="muted">Used now</td>
                <td>{u ? <Usage used={cores(u.cpu)} total={allocCpu} fmt={fmtCores} /> : '—'}</td>
                <td>{u ? <Usage used={bytes(u.memory)} total={allocMem} /> : '—'}</td>
              </tr>
              <tr>
                <td className="muted">Requested by pods</td>
                <td>{pods.data ? <Usage used={reqCpu} total={allocCpu} fmt={fmtCores} /> : '…'}</td>
                <td>{pods.data ? <Usage used={reqMem} total={allocMem} /> : '…'}</td>
              </tr>
              <tr>
                <td className="muted">Given to VMs</td>
                <td>{load ? <Usage used={load.cpu} total={allocCpu} fmt={(n) => (n === undefined ? undefined : `${n} vCPU`)} /> : '—'}</td>
                <td>{load ? <Usage used={load.mem} total={allocMem} /> : '—'}</td>
              </tr>
              <tr><td className="muted">Allocatable</td><td>{fmtCores(allocCpu)}</td><td>{fmtBytes(allocMem)}</td></tr>
              <tr><td className="muted">Capacity</td><td>{fmtCores(capCpu)}</td><td>{fmtBytes(capMem)}</td></tr>
            </tbody>
          </table>
          {accelerators(node).length > 0 && (
            <KV rows={accelerators(node).map(([k, v]) => [k.split('/')[1], <span>{st.allocatable?.[k] ?? 0} allocatable / {v} <span className="muted mono sub">{k}</span></span>])} />
          )}
        </Card>

        <Card
          title="Virtualization"
          extra={<span className={`pill ${vmSchedulable(node) ? 'live' : 'down'}`}>{vmSchedulable(node) ? 'Can run VMs' : 'Cannot run VMs'}</span>}
        >
          <KV rows={[
            ['Host CPU', hostModel && <span>{hostModel}{vendor && <span className="muted"> · {vendor}</span>}</span>],
            ['TSC frequency', tsc && `${(Number(tsc) / 1e9).toFixed(2)} GHz${L['cpu-timer.node.kubevirt.io/tsc-scalable'] === 'true' ? ' · scalable' : ''}`],
            ['KVM', kvDev('kvm')],
            ['vhost-net', kvDev('vhost-net')],
            ['TUN', kvDev('tun')],
            ['AMD SEV', kvDev('sev')],
            ['CPU manager', L['kubevirt.io/cpumanager'] && (L['kubevirt.io/cpumanager'] === 'true' ? 'enabled (dedicated CPUs possible)' : 'disabled')],
            ['KSM', L['kubevirt.io/ksm-enabled'] && (L['kubevirt.io/ksm-enabled'] === 'true' ? 'enabled' : 'disabled')],
            ['Machine types', machineTypes.length ? machineTypes.filter((m) => !m.startsWith('pc-')).join(', ') + ` · ${machineTypes.length} total` : undefined],
            ['CPU models', cpuModels.length ? (
              <span>
                {cpuModels.length} usable{' '}
                <button className="linkish" onClick={() => setShowModels(!showModels)}>{showModels ? 'hide' : 'show'}</button>
                {showModels && <span className="chips models">{cpuModels.map((m) => <span key={m} className="chip">{m}</span>)}</span>}
              </span>
            ) : undefined],
            ['CPU features', cpuFeatures.length ? `${cpuFeatures.length} advertised` : undefined],
            ['virt-handler', heartbeat && <span title={heartbeat}>heartbeat {age(heartbeat)} ago</span>],
          ]} />
        </Card>

        <Card title="Virtual machines on this node">
          {!load?.vms.length ? (
            <p className="muted">No VMs running here.</p>
          ) : (
            <table className="mini">
              <thead><tr><th>Name</th><th>Status</th><th className="col-num">vCPU</th><th className="col-num">Memory</th><th>IP</th></tr></thead>
              <tbody>
                {load.vms.map(({ vm, vmi }) => {
                  const s = sizing(vm, vmi);
                  const ps = vm.status?.printableStatus ?? '-';
                  return (
                    <tr key={vm.metadata.uid}>
                      <td><a className="name" href={vmHref(vm.metadata.name)}><IconServer /><span>{vm.metadata.name}</span></a></td>
                      <td><span className={`pill ${tone(ps)}`}>{ps}</span></td>
                      <td className="col-num">{s.cpu}</td>
                      <td className="col-num">{s.mem}</td>
                      <td className="mono">{vmi.status?.interfaces?.[0]?.ipAddress}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>

        <Card title="Conditions" full>
          <table className="mini">
            <thead><tr><th>Type</th><th>Status</th><th>Reason</th><th>Message</th><th>Changed</th></tr></thead>
            <tbody>
              {conds.map((c) => {
                // Ready (and etcd voter) are good when True; the pressure / unavailable ones when False.
                const good = c.type === 'Ready' || c.type === 'EtcdIsVoter' ? c.status === 'True' : c.status === 'False';
                return (
                  <tr key={c.type}>
                    <td>{c.type}</td>
                    <td><span className={`pill ${good ? 'live' : c.status === 'Unknown' ? 'warn' : 'down'}`}>{c.status}</span></td>
                    <td className="muted">{c.reason}</td>
                    <td className="wrap">{c.message}</td>
                    <td className="muted">{age(c.lastTransitionTime)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>

        <Card title="Labels" full extra={hiddenLabels > 0 && <span className="muted sub">{hiddenLabels} KubeVirt / NFD feature labels summarised above</span>}>
          <span className="chips">{plainLabels.map(([k, v]) => <span key={k} className="chip mono">{k}{v ? `=${v}` : ''}</span>)}</span>
        </Card>

        <Card title="Events" full>
          <table className="mini">
            <thead><tr><th>Type</th><th>Reason</th><th>Message</th><th className="col-num">Count</th><th>Last seen</th></tr></thead>
            <tbody>
              {evs.map((e) => (
                <tr key={e.metadata.uid}>
                  <td><span className={`pill ${e.type === 'Warning' ? 'warn' : 'idle'}`}>{e.type}</span></td>
                  <td>{e.reason}</td>
                  <td className="wrap">{e.message}</td>
                  <td className="col-num">{e.count}</td>
                  <td className="muted">{age(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp)}</td>
                </tr>
              ))}
              {events.data && !evs.length && <tr><td colSpan={5} className="muted">No recent events.</td></tr>}
              {events.error && <tr><td colSpan={5} className="err">{(events.error as Error).message}</td></tr>}
            </tbody>
          </table>
        </Card>
      </div>
    </div>
  );
}
