import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { IconChevron, IconCpu, IconSearch, IconServer } from './Icons';
import { k8s, KObj } from './k8s';
import { Card, KV, Usage, HelpLink } from './ui';
import { MetricsCard } from './Metrics';
import { q } from './prom';
import { age, bytes, Condition, cores, devicesOf, devLabel, fmtBytes, fmtCores, sizing, tone, VM, VMI } from './vm';
import { t } from './i18n';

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
export const nodeStatus = (n: Node) => (nodeReady(n) ? 'Ready' : 'NotReady') + (n.spec?.unschedulable ? ` · ${t('Cordoned')}` : '');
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
        <div className="page-title"><h1>{t('Nodes')}</h1><HelpLink topic="nodes" /></div>
        <div className="toolbar">
          <label className="search small">
            <IconSearch />
            <input placeholder={t('Filter nodes')} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
        </div>
      </div>
      <div className="table-wrap">
        {!nodes ? (
          <div className="state"><p>{t('Loading…')}</p></div>
        ) : (
          <table className="objects">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                <th>{t('Status')}</th>
                <th>{t('VMs')}</th>
                <th>{t('CPU used')}</th>
                <th>{t('Memory used')}</th>
                <th className="hide-sm">{t('Allocated to VMs')}</th>
                <th className="hide-sm">{t('Roles')}</th>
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
                      {!vmSchedulable(n) && <span className="pill idle" title={t('kubevirt.io/schedulable is not true')}>{t('no VMs')}</span>}
                    </td>
                    <td>{l ? l.vms.length : 0}</td>
                    <td>{u ? <Usage used={cores(u.cpu)} total={capCpu} fmt={fmtCores} /> : <span className="muted">{metrics.error ? t('no metrics') : '…'}</span>}</td>
                    <td>{u ? <Usage used={bytes(u.memory)} total={capMem} /> : <span className="muted">{metrics.error ? t('no metrics') : '…'}</span>}</td>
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
        {t(shown.length === 1 ? '{n} node' : '{n} nodes', { n: shown.length })} · {t('{n} ready', { n: shown.filter(nodeReady).length })} · {t('{n} can run VMs', { n: shown.filter(vmSchedulable).length })}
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
    return a === undefined ? undefined : a === '0' ? <span className="muted">{t('not available')}</span> : t('available');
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
          <a className="crumb" href="#/nodes">{t('Nodes')}</a>
          <IconChevron className="crumb-sep" />
          <h1>{name}</h1>
          <HelpLink topic="nodes" />
          <span className={`pill ${ready ? (node.spec?.unschedulable ? 'warn' : 'live') : 'down'}`}>{nodeStatus(node)}</span>
        </div>
      </div>

      <div className="detail">
        <Card title={t('Overview')}>
          <KV rows={[
            [t('Roles'), roles(node)],
            [t('Addresses'), <span className="lines">{(st.addresses ?? []).map((a) => <span key={a.type + a.address}><span className="mono">{a.address}</span> <span className="muted">{a.type}</span></span>)}</span>],
            [t('Created'), <span title={node.metadata.creationTimestamp}>{t('{age} ago', { age: age(node.metadata.creationTimestamp) })}</span>],
            ['OS', st.nodeInfo?.osImage],
            [t('Kernel'), st.nodeInfo?.kernelVersion && <span className="mono">{st.nodeInfo.kernelVersion}</span>],
            [t('Architecture'), st.nodeInfo?.architecture],
            ['Kubelet', st.nodeInfo?.kubeletVersion],
            [t('Runtime'), st.nodeInfo?.containerRuntimeVersion],
            [t('Pods'), pods.data && `${podCount} / ${st.allocatable?.pods ?? '?'}`],
            [t('Scheduling'), node.spec?.unschedulable ? <span className="pill warn">{t('Cordoned')}</span> : t('Schedulable')],
            [t('Taints'), node.spec?.taints?.length ? (
              <span className="chips">{node.spec.taints.map((t) => <span key={t.key + t.effect} className="chip mono">{t.key}{t.value ? `=${t.value}` : ''}:{t.effect}</span>)}</span>
            ) : t('none')],
          ]} />
        </Card>

        <Card title={t('Resources')} extra={metrics.error ? <span className="muted sub">{t('metrics-server not available')}</span> : undefined}>
          <table className="mini">
            <thead><tr><th /><th>CPU</th><th>{t('Memory')}</th></tr></thead>
            <tbody>
              <tr>
                <td className="muted">{t('Used now')}</td>
                <td>{u ? <Usage used={cores(u.cpu)} total={allocCpu} fmt={fmtCores} /> : '—'}</td>
                <td>{u ? <Usage used={bytes(u.memory)} total={allocMem} /> : '—'}</td>
              </tr>
              <tr>
                <td className="muted">{t('Requested by pods')}</td>
                <td>{pods.data ? <Usage used={reqCpu} total={allocCpu} fmt={fmtCores} /> : '…'}</td>
                <td>{pods.data ? <Usage used={reqMem} total={allocMem} /> : '…'}</td>
              </tr>
              <tr>
                <td className="muted">{t('Given to VMs')}</td>
                <td>{load ? <Usage used={load.cpu} total={allocCpu} fmt={(n) => (n === undefined ? undefined : `${n} vCPU`)} /> : '—'}</td>
                <td>{load ? <Usage used={load.mem} total={allocMem} /> : '—'}</td>
              </tr>
              <tr><td className="muted">{t('Allocatable')}</td><td>{fmtCores(allocCpu)}</td><td>{fmtBytes(allocMem)}</td></tr>
              <tr><td className="muted">{t('Capacity')}</td><td>{fmtCores(capCpu)}</td><td>{fmtBytes(capMem)}</td></tr>
            </tbody>
          </table>
          {accelerators(node).length > 0 && (
            <KV rows={accelerators(node).map(([k, v]) => {
              // allocatable doesn't drop when a VM takes a card: count what the VMs here hold
              const used = (load?.vms ?? []).reduce((n, { vm, vmi }) => n + devicesOf(vm, vmi).filter((x) => x.resource === k).reduce((a, x) => a + x.count, 0), 0);
              return [k.split('/')[1], (
                <span>
                  {used > 0 && <Usage used={used} total={Number(st.allocatable?.[k] ?? v)} fmt={(n) => (n === undefined ? undefined : String(n))} />}
                  {used > 0 ? <span className="muted sub">{t('used by VMs')} · </span> : `${t('{a} allocatable / {c}', { a: st.allocatable?.[k] ?? 0, c: v })} `}
                  <span className="muted mono sub">{k}</span>
                </span>
              )];
            })} />
          )}
        </Card>

        <MetricsCard
          ctx={ctx}
          panels={(() => {
            // cAdvisor's root cgroup (id="/") is the whole node; its instance label is the node name here.
            const inst = `id="/",instance=~${q(`${name}(:.*)?`)}`;
            const vmSel = `node=${q(name)}`;
            const nic = `interface=~"(en|eth|bond|wl).*"`; // physical NICs, not veth / bridges / CNI
            return [
              {
                title: t('CPU'), unit: 'cores' as const,
                series: [
                  { name: t('Whole node'), expr: `sum(rate(container_cpu_usage_seconds_total{${inst}}[$__rate]))` },
                  { name: t('VMs'), expr: `sum(rate(kubevirt_vmi_cpu_usage_seconds_total{${vmSel}}[$__rate]))` },
                ],
                ref: { label: t('Capacity'), value: capCpu },
              },
              {
                title: t('Memory'), unit: 'bytes' as const,
                series: [
                  { name: t('Whole node'), expr: `sum(container_memory_working_set_bytes{${inst}})` },
                  { name: t('VMs'), expr: `sum(kubevirt_vmi_memory_resident_bytes{${vmSel}})` },
                ],
                ref: { label: t('Capacity'), value: capMem },
              },
              {
                title: t('Network (physical NICs)'), unit: 'Bps' as const,
                series: [
                  { name: t('Received'), expr: `sum(rate(container_network_receive_bytes_total{${inst},${nic}}[$__rate]))` },
                  { name: t('Sent'), expr: `sum(rate(container_network_transmit_bytes_total{${inst},${nic}}[$__rate]))` },
                ],
              },
            ];
          })()}
        />

        <Card title={t('Virtual machines on this node')} full>
          {!load?.vms.length ? (
            <p className="muted">{t('No VMs running here.')}</p>
          ) : (
            <table className="mini">
              <thead><tr><th>{t('Name')}</th><th>{t('Status')}</th><th className="col-num">vCPU</th><th className="col-num">{t('Memory')}</th><th>GPU</th><th>IP</th></tr></thead>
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
                      <td>{devicesOf(vm, vmi).map(devLabel).join(', ') || <span className="muted">—</span>}</td>
                      <td className="mono">{vmi.status?.interfaces?.[0]?.ipAddress}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>

        {/* full width, two columns: next to a short card it left a tall empty box */}
        <Card
          title={t('Virtualization')}
          full
          extra={<span className={`pill ${vmSchedulable(node) ? 'live' : 'down'}`}>{vmSchedulable(node) ? t('Can run VMs') : t('Cannot run VMs')}</span>}
        >
          <KV cols={2} rows={[
            [t('Host CPU'), hostModel && <span>{hostModel}{vendor && <span className="muted"> · {vendor}</span>}</span>],
            [t('TSC frequency'), tsc && `${(Number(tsc) / 1e9).toFixed(2)} GHz${L['cpu-timer.node.kubevirt.io/tsc-scalable'] === 'true' ? ` · ${t('scalable')}` : ''}`],
            ['KVM', kvDev('kvm')],
            ['vhost-net', kvDev('vhost-net')],
            ['TUN', kvDev('tun')],
            ['AMD SEV', kvDev('sev')],
            [t('CPU manager'), L['kubevirt.io/cpumanager'] && (L['kubevirt.io/cpumanager'] === 'true' ? t('enabled (dedicated CPUs possible)') : t('disabled'))],
            ['KSM', L['kubevirt.io/ksm-enabled'] && (L['kubevirt.io/ksm-enabled'] === 'true' ? t('enabled') : t('disabled'))],
            [t('Machine types'), machineTypes.length ? machineTypes.filter((m) => !m.startsWith('pc-')).join(', ') + ' · ' + t('{n} total', { n: machineTypes.length }) : undefined],
            [t('CPU models'), cpuModels.length ? (
              <span>
                {t('{n} usable', { n: cpuModels.length })}{' '}
                <button className="linkish" onClick={() => setShowModels(!showModels)}>{showModels ? t('hide') : t('show')}</button>
                {showModels && <span className="chips models">{cpuModels.map((m) => <span key={m} className="chip">{m}</span>)}</span>}
              </span>
            ) : undefined],
            [t('CPU features'), cpuFeatures.length ? t('{n} advertised', { n: cpuFeatures.length }) : undefined],
            ['virt-handler', heartbeat && <span title={heartbeat}>{t('heartbeat {age} ago', { age: age(heartbeat) })}</span>],
          ]} />
        </Card>

        <Card title={t('Conditions')} full>
          <table className="mini">
            <thead><tr><th>{t('Type')}</th><th>{t('Status')}</th><th>{t('Reason')}</th><th>{t('Message')}</th><th>{t('Changed')}</th></tr></thead>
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

        <Card title={t('Labels')} full extra={hiddenLabels > 0 && <span className="muted sub">{t('{n} KubeVirt / NFD feature labels summarised above', { n: hiddenLabels })}</span>}>
          <span className="chips">{plainLabels.map(([k, v]) => <span key={k} className="chip mono">{k}{v ? `=${v}` : ''}</span>)}</span>
        </Card>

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
                  <td className="muted">{age(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp)}</td>
                </tr>
              ))}
              {events.data && !evs.length && <tr><td colSpan={5} className="muted">{t('No recent events.')}</td></tr>}
              {events.error && <tr><td colSpan={5} className="err">{(events.error as Error).message}</td></tr>}
            </tbody>
          </table>
        </Card>
      </div>
    </div>
  );
}
