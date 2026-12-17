import { Fragment, useState } from 'react';
import { IconNetwork, IconServer } from './Icons';
import { KObj } from './k8s';
import { Card, HelpLink } from './ui';
import { age, tone, VM, VMI } from './vm';
import { t } from './i18n';

export type NAD = KObj<{ config?: string }>;
export type Service = KObj<
  {
    type?: string;
    clusterIP?: string;
    externalIPs?: string[];
    selector?: Record<string, string>;
    ports?: { name?: string; port: number; targetPort?: number | string; protocol?: string; nodePort?: number }[];
  },
  { loadBalancer?: { ingress?: { ip?: string; hostname?: string }[] } }
>;
export type NetPol = KObj<{ podSelector?: { matchLabels?: Record<string, string> }; policyTypes?: string[]; ingress?: any[]; egress?: any[] }>;

const POD_NET = '(pod network)';

/** The interesting bits of a CNI config (single plugin or conflist). */
function cni(n: NAD) {
  let c: any = {};
  try {
    c = JSON.parse(n.spec?.config ?? '{}');
  } catch {
    return { type: t('invalid config') };
  }
  const p = c.plugins ? c.plugins.find((x: any) => x.type !== 'tuning' && x.type !== 'portmap') ?? c.plugins[0] : c;
  const ipam = p?.ipam ?? {};
  const subnet = ipam.subnet ?? ipam.range ?? ipam.ranges?.flat?.()?.map((r: any) => r.subnet).join(', ');
  return {
    type: p?.type as string | undefined,
    link: (p?.bridge ?? p?.master ?? p?.device ?? p?.deviceID) as string | undefined,
    vlan: p?.vlan as number | undefined,
    mtu: p?.mtu as number | undefined,
    ipam: ipam.type as string | undefined,
    subnet: subnet as string | undefined,
    gateway: ipam.gateway as string | undefined,
  };
}

const CNI_HELP: Record<string, string> = {
  bridge: 'Linux bridge on the node: VMs share an L2 segment with it',
  macvlan: 'macvlan on a host NIC: VMs get their own MAC on the physical network',
  'ovn-k8s-cni-overlay': 'OVN-Kubernetes secondary network',
  'kubevirt-ipam-controller': 'KubeVirt IPAM',
  'sriov': 'SR-IOV virtual function passed to the VM',
  'cnv-bridge': 'Linux bridge (KubeVirt flavour)',
};

type Iface = {
  vm: VM;
  vmi?: VMI;
  name: string; // spec interface/network name
  network: string; // NAD name ("ns/name" trimmed) or POD_NET
  binding: string;
  ips: string[];
  mac?: string;
  guestNic?: string;
  link?: string;
  model?: string;
};

/** Every interface declared on every VM, joined with what the running VMI reports. */
function interfaces(vms: VM[], vmis: VMI[]): Iface[] {
  const out: Iface[] = [];
  for (const vm of vms) {
    const tpl = vm.spec?.template?.spec ?? {};
    const vmi = vmis.find((i) => i.metadata.name === vm.metadata.name);
    const nets: any[] = tpl.networks ?? [];
    for (const i of tpl.domain?.devices?.interfaces ?? []) {
      const net = nets.find((n) => n.name === i.name) ?? {};
      const live = vmi?.status?.interfaces?.find((x) => x.name === i.name);
      const binding = ['bridge', 'masquerade', 'sriov', 'slirp', 'passt', 'macvtap'].find((b) => b in i) ?? (i.binding?.name as string) ?? '—';
      out.push({
        vm,
        vmi,
        name: i.name,
        network: net.pod ? POD_NET : net.multus?.networkName?.split('/').pop() ?? '—',
        binding,
        ips: live?.ipAddresses ?? (live?.ipAddress ? [live.ipAddress] : []),
        mac: live?.mac ?? i.macAddress,
        guestNic: live?.interfaceName,
        link: live?.linkState,
        model: i.model,
      });
    }
  }
  return out;
}

const matches = (sel: Record<string, string> | undefined, labels: Record<string, string> | undefined) =>
  !!sel && Object.keys(sel).length > 0 && Object.entries(sel).every(([k, v]) => labels?.[k] === v);
// virt-launcher pods carry the labels of the VM template, so that is what services and policies select on.
const vmLabels = (vm: VM) => vm.spec?.template?.metadata?.labels as Record<string, string> | undefined;

const vmHref = (n: string) => `#/vm/${encodeURIComponent(n)}`;
const v4 = (ips: string[]) => ips.filter((ip) => !ip.includes(':'));

/** Three columns: services → VMs → networks. Plain SVG, sized to the content. */
function Topology({ vms, ifaces, nets, svcs }: { vms: VM[]; ifaces: Iface[]; nets: string[]; svcs: Service[] }) {
  const ROW = 64, BOX_H = 44, BW = 200;
  // Drop the services column when no service points at a VM.
  const col = svcs.length ? { svc: 20, vm: 370, net: 760 } : { svc: 0, vm: 120, net: 600 };
  const W = svcs.length ? 980 : 920;
  const rows = Math.max(vms.length, nets.length, svcs.length, 1);
  const H = rows * ROW + 40;
  const y = (i: number, n: number) => 30 + ((rows - n) * ROW) / 2 + i * ROW; // centre each column vertically
  const vmY = new Map(vms.map((v, i) => [v.metadata.name, y(i, vms.length)]));
  const netY = new Map(nets.map((n, i) => [n, y(i, nets.length)]));
  const curve = (x1: number, y1: number, x2: number, y2: number) => `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`;

  return (
    <svg className="topo" viewBox={`0 0 ${W} ${H}`} style={{ maxHeight: H }} role="img" aria-label={t('Network topology')}>
      {svcs.length > 0 && <text className="topo-col" x={col.svc} y={16}>{t('SERVICES')}</text>}
      <text className="topo-col" x={col.vm} y={16}>{t('VIRTUAL MACHINES')}</text>
      <text className="topo-col" x={col.net} y={16}>{t('NETWORKS')}</text>

      {/* edges first so boxes sit on top */}
      {svcs.flatMap((s, i) =>
        vms.filter((v) => matches(s.spec?.selector, vmLabels(v))).map((v) => (
          <path key={`${s.metadata.name}>${v.metadata.name}`} className="topo-edge svc" d={curve(col.svc + BW, y(i, svcs.length) + BOX_H / 2, col.vm, vmY.get(v.metadata.name)! + BOX_H / 2)} />
        )),
      )}
      {ifaces.map((f) => {
        const y1 = vmY.get(f.vm.metadata.name)! + BOX_H / 2, y2 = (netY.get(f.network) ?? 0) + BOX_H / 2;
        const ip = v4(f.ips)[0] ?? f.ips[0];
        return (
          <g key={`${f.vm.metadata.name}>${f.name}`}>
            <path className={`topo-edge ${f.link === 'down' ? 'down' : ''}`} d={curve(col.vm + BW, y1, col.net, y2)} />
            {ip && <text className="topo-ip" x={col.vm + BW + 10} y={y1 - 6}>{ip}</text>}
          </g>
        );
      })}

      {svcs.map((s, i) => (
        <g key={s.metadata.name} transform={`translate(${col.svc},${y(i, svcs.length)})`}>
          <rect className="topo-box svc" width={BW} height={BOX_H} rx={8} />
          <text className="topo-name" x={12} y={19}>{s.metadata.name}</text>
          <text className="topo-sub" x={12} y={34}>{s.spec?.type} · {(s.spec?.ports ?? []).map((p) => p.port).join(', ')}</text>
        </g>
      ))}
      {vms.map((v) => {
        const st = v.status?.printableStatus ?? '-';
        return (
          <a key={v.metadata.name} href={vmHref(v.metadata.name)}>
            <g transform={`translate(${col.vm},${vmY.get(v.metadata.name)})`}>
              <rect className="topo-box vm" width={BW} height={BOX_H} rx={8} />
              <circle className={`topo-dot ${tone(st)}`} cx={14} cy={BOX_H / 2} r={4} />
              <text className="topo-name" x={26} y={19}>{v.metadata.name}</text>
              <text className="topo-sub" x={26} y={34}>{st}</text>
            </g>
          </a>
        );
      })}
      {nets.map((n) => (
        <g key={n} transform={`translate(${col.net},${netY.get(n)})`}>
          <rect className={`topo-box net ${n === POD_NET ? 'pod' : ''}`} width={BW} height={BOX_H} rx={8} />
          <text className="topo-name" x={12} y={19}>{n === POD_NET ? t('Pod network') : n}</text>
          <text className="topo-sub" x={12} y={34}>{n === POD_NET ? t('cluster default (CNI)') : t('Multus attachment')}</text>
        </g>
      ))}
    </svg>
  );
}

export function NetworkView({ vms, vmis, nads, svcs, pols, ns }: {
  vms: VM[];
  vmis: VMI[];
  nads?: NAD[];
  svcs?: Service[];
  pols?: NetPol[];
  ns: string;
}) {
  const [open, setOpen] = useState<string>();
  const ifaces = interfaces(vms, vmis);
  const usedNets = [...new Set(ifaces.map((f) => f.network))];
  const nets = [...new Set([...usedNets.filter((n) => n === POD_NET), ...(nads ?? []).map((n) => n.metadata.name), ...usedNets])];
  // Only services that reach a VM; plain pod services (s3, …) are not this page's business.
  const shownSvcs = (svcs ?? []).filter((s) => vms.some((v) => matches(s.spec?.selector, vmLabels(v))));

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title"><h1>{t('Network')}</h1><HelpLink topic="network" /></div>
      </div>

      <div className="detail">
        <Card title={t('Topology')} full extra={<span className="muted sub">{t('click a VM to open it')}</span>}>
          <div className="topo-wrap">
            <Topology vms={vms} ifaces={ifaces} nets={nets} svcs={shownSvcs} />
          </div>
        </Card>

        <Card title={t('Networks')} full>
          <table className="mini">
            <thead><tr><th>{t('Name')}</th><th>{t('Type')}</th><th>{t('Host link')}</th><th>VLAN</th><th>IPAM</th><th>{t('Subnet')}</th><th>MTU</th><th className="col-num">{t('VMs')}</th><th>{t('Age')}</th></tr></thead>
            <tbody>
              {ifaces.some((f) => f.network === POD_NET) && (
                <tr>
                  <td>{t('Pod network')}</td>
                  <td className="muted" colSpan={5}>{t('Cluster default network; the VM is NATed behind its pod IP (masquerade) or bridged to it')}</td>
                  <td />
                  <td className="col-num">{new Set(ifaces.filter((f) => f.network === POD_NET).map((f) => f.vm.metadata.name)).size}</td>
                  <td />
                </tr>
              )}
              {(nads ?? []).map((n) => {
                const c = cni(n);
                const users = new Set(ifaces.filter((f) => f.network === n.metadata.name).map((f) => f.vm.metadata.name));
                const isOpen = open === n.metadata.name;
                return (
                  <Fragment key={n.metadata.uid}>
                    <tr>
                      <td>
                        <button className="name" onClick={() => setOpen(isOpen ? undefined : n.metadata.name)} title={t('Show CNI config')}>
                          <IconNetwork /><span>{n.metadata.name}</span>
                        </button>
                      </td>
                      <td title={c.type && CNI_HELP[c.type] ? t(CNI_HELP[c.type]) : undefined}>{c.type}</td>
                      <td className="mono">{c.link}</td>
                      <td>{c.vlan ?? <span className="muted">—</span>}</td>
                      <td>{c.ipam ?? <span className="muted" title={t('No IPAM: addresses are set inside the guest (cloud-init, DHCP on the LAN…)')}>{t('none')}</span>}</td>
                      <td className="mono">{c.subnet ?? <span className="muted">—</span>}</td>
                      <td>{c.mtu ?? <span className="muted">{t('default')}</span>}</td>
                      <td className="col-num">{users.size}</td>
                      <td className="muted">{age(n.metadata.creationTimestamp)}</td>
                    </tr>
                    {isOpen && (
                      <tr className="expand">
                        <td colSpan={9}>
                          {c.type && CNI_HELP[c.type] && <p className="muted sub">{t(CNI_HELP[c.type])}.</p>}
                          <pre className="code inline">{(() => { try { return JSON.stringify(JSON.parse(n.spec?.config ?? ''), null, 2); } catch { return n.spec?.config; } })()}</pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {nads && !nads.length && !ifaces.some((f) => f.network === POD_NET) && (
                <tr><td colSpan={9} className="muted">{t('No NetworkAttachmentDefinitions in {ns}.', { ns })}</td></tr>
              )}
            </tbody>
          </table>
        </Card>

        <Card title={t('VM interfaces')} full>
          <table className="mini">
            <thead><tr><th>VM</th><th>{t('Interface')}</th><th>{t('Network')}</th><th>{t('Binding')}</th><th>{t('Guest NIC')}</th><th>{t('IP addresses')}</th><th>MAC</th><th>{t('Link')}</th><th>{t('Node')}</th></tr></thead>
            <tbody>
              {ifaces.map((f) => (
                <tr key={`${f.vm.metadata.name}/${f.name}`}>
                  <td><a className="name" href={vmHref(f.vm.metadata.name)}><IconServer /><span>{f.vm.metadata.name}</span></a></td>
                  <td>{f.name}{f.model && <span className="muted"> · {f.model}</span>}</td>
                  <td>{f.network === POD_NET ? <span className="muted">{t('pod network')}</span> : f.network}</td>
                  <td className="muted">{f.binding}</td>
                  <td className="mono">{f.guestNic}</td>
                  <td className="mono wrap">{f.ips.join('\n') || <span className="muted">{f.vmi ? t('unknown') : t('VM not running')}</span>}</td>
                  <td className="mono muted">{f.mac}</td>
                  <td>{f.link && <span className={`pill ${f.link === 'up' ? 'live' : 'down'}`}>{f.link}</span>}</td>
                  <td>{f.vmi?.status?.nodeName && <a className="link" href={`#/node/${encodeURIComponent(f.vmi.status.nodeName)}`}>{f.vmi.status.nodeName}</a>}</td>
                </tr>
              ))}
              {!ifaces.length && <tr><td colSpan={9} className="muted">{t('No VM interfaces.')}</td></tr>}
            </tbody>
          </table>
        </Card>

        {shownSvcs.length > 0 && (
        <Card title={t('Services')} full>
          {!shownSvcs.length ? (
            <p className="muted">{t('No services in {ns}.', { ns })}</p>
          ) : (
            <table className="mini">
              <thead><tr><th>{t('Name')}</th><th>{t('Type')}</th><th>{t('Address')}</th><th>{t('Ports')}</th><th>{t('Targets')}</th></tr></thead>
              <tbody>
                {shownSvcs.map((s) => {
                  const targets = vms.filter((v) => matches(s.spec?.selector, vmLabels(v)));
                  const lb = s.status?.loadBalancer?.ingress?.map((i) => i.ip ?? i.hostname) ?? [];
                  return (
                    <tr key={s.metadata.uid}>
                      <td>{s.metadata.name}</td>
                      <td className="muted">{s.spec?.type}</td>
                      <td className="mono wrap">{[s.spec?.clusterIP, ...(s.spec?.externalIPs ?? []), ...lb].filter(Boolean).join('\n')}</td>
                      <td className="mono wrap">
                        {(s.spec?.ports ?? []).map((p) => `${p.port}${p.nodePort ? `:${p.nodePort}` : ''}/${p.protocol ?? 'TCP'}${p.name ? ` (${p.name})` : ''}`).join('\n')}
                      </td>
                      <td>
                        {targets.length
                          ? targets.map((v) => <a key={v.metadata.name} className="link" href={vmHref(v.metadata.name)}>{v.metadata.name} </a>)
                          : <span className="muted">{s.spec?.selector ? t('pods (no VM)') : t('no selector')}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
        )}

        <Card title={t('Network policies')} full>
          {!pols?.length ? (
            <p className="muted">{t("No NetworkPolicies in {ns}: all traffic to and from the VMs' pod interfaces is allowed. (Policies don't apply to bridged Multus networks.)", { ns })}</p>
          ) : (
            <table className="mini">
              <thead><tr><th>{t('Name')}</th><th>{t('Applies to')}</th><th>{t('Types')}</th><th className="col-num">{t('Rules')}</th></tr></thead>
              <tbody>
                {pols.map((p) => {
                  const sel = p.spec?.podSelector?.matchLabels;
                  const hit = sel && Object.keys(sel).length ? vms.filter((v) => matches(sel, vmLabels(v))) : vms;
                  return (
                    <tr key={p.metadata.uid}>
                      <td>{p.metadata.name}</td>
                      <td>{hit.length === vms.length ? <span className="muted">{t('all VMs')}</span> : hit.map((v) => v.metadata.name).join(', ') || <span className="muted">{t('no VM')}</span>}</td>
                      <td className="muted">{(p.spec?.policyTypes ?? ['Ingress']).join(', ')}</td>
                      <td className="col-num">{(p.spec?.ingress?.length ?? 0) + (p.spec?.egress?.length ?? 0)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  );
}
