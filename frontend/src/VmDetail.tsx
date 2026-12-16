import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { IconChevron } from './Icons';
import { TermKind, VmActions } from './actions';
import { k8s } from './k8s';
import { Card, KV, Usage } from './ui';
import { age, bytes, Condition, fmtBytes, RUN_STRATEGY_HELP, runStrategy, sizing, tone, vcpus, VM, VMI } from './vm';


type GuestInfo = {
  guestAgentVersion?: string;
  hostname?: string;
  timezone?: string;
  fsFreezeStatus?: string;
  os?: { prettyName?: string; name?: string; kernelRelease?: string; kernelVersion?: string; machine?: string; versionId?: string };
  fsInfo?: { disks?: { diskName?: string; mountPoint: string; fileSystemType?: string; totalBytes?: number; usedBytes?: number }[] };
};
type UserList = { items?: { userName: string; domain?: string; loginTime?: number }[] };
type KEvent = {
  metadata: { uid: string };
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  involvedObject?: { kind?: string };
  lastTimestamp?: string;
  eventTime?: string;
  firstTimestamp?: string;
};

// Mount points that belong to the guest's own workloads (these VMs are often Kubernetes nodes), not real filesystems.
const NOISY_MOUNT = /^\/(var\/lib\/(kubelet|containerd|docker)|run|snap|var\/snap)\//;




const condTone = (c: Condition) => {
  // Most conditions are "good when True"; these are "good when False".
  const goodWhenFalse = /^(Paused|Failure|ReconcileError)$/.test(c.type);
  const ok = (c.status === 'True') !== goodWhenFalse;
  return ok ? 'live' : c.status === 'Unknown' ? 'warn' : 'down';
};


export function VmDetail({ ctx, vm, vmi, onBack, onTerm, onYaml, onError }: {
  ctx: string;
  vm: VM;
  vmi?: VMI;
  onBack: () => void;
  onTerm: (k: TermKind) => void;
  onYaml: () => void;
  onError: (msg?: string) => void;
}) {
  const ns = vm.metadata.namespace!;
  const name = vm.metadata.name;
  const st = vm.status?.printableStatus ?? '-';
  const running = vmi?.status?.phase === 'Running' || st === 'Running';
  const conds = vmi?.status?.conditions ?? vm.status?.conditions ?? [];
  const cond = (t: string) => conds.find((c) => c.type === t);
  const agent = cond('AgentConnected')?.status === 'True';
  const sub = `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachineinstances/${name}`;

  const guest = useQuery({
    queryKey: ['guestosinfo', ctx, ns, name],
    enabled: running && agent,
    refetchInterval: 30_000,
    queryFn: () => k8s<GuestInfo>(ctx, `${sub}/guestosinfo`),
  });
  const users = useQuery({
    queryKey: ['userlist', ctx, ns, name],
    enabled: running && agent,
    refetchInterval: 30_000,
    queryFn: () => k8s<UserList>(ctx, `${sub}/userlist`),
  });
  const events = useQuery({
    queryKey: ['events', ctx, ns, name],
    refetchInterval: 10_000,
    queryFn: () =>
      k8s<{ items: KEvent[] }>(ctx, `/api/v1/namespaces/${ns}/events?fieldSelector=${encodeURIComponent(`involvedObject.name=${name}`)}`),
  });
  const [allIfaces, setAllIfaces] = useState(false);

  const tpl = vm.spec?.template?.spec ?? {};
  const dom = tpl.domain ?? {};
  const size = sizing(vm, vmi);
  const topo = vmi?.status?.currentCPUTopology ?? dom.cpu;
  const rs = runStrategy(vm);
  const runningSince = vmi?.status?.phaseTransitionTimestamps?.find((p) => p.phase === 'Running')?.phaseTransitionTimestamp;
  const migr = cond('LiveMigratable');
  const fw = dom.firmware?.bootloader?.efi
    ? `UEFI${dom.firmware.bootloader.efi.secureBoot === false ? '' : ' · Secure Boot'}`
    : dom.firmware?.bootloader?.bios ? 'BIOS' : undefined;

  // Interfaces: the ones declared in the VM spec first; guest-only ones (cilium, lxc…) behind a toggle.
  const ifaces = vmi?.status?.interfaces ?? [];
  const declared = ifaces.filter((i) => i.name);
  const extra = ifaces.filter((i) => !i.name);

  // Disks: spec disks joined with their volume source and the live volume status.
  const vols: any[] = tpl.volumes ?? [];
  const vstat = new Map((vmi?.status?.volumeStatus ?? []).map((s) => [s.name, s]));
  const snap = new Map((vm.status?.volumeSnapshotStatuses ?? []).map((s) => [s.name, s]));
  const disks = (dom.devices?.disks ?? []).map((d: any) => {
    const v = vols.find((x) => x.name === d.name) ?? {};
    const s = vstat.get(d.name);
    const kind = d.cdrom ? 'cdrom' : d.lun ? 'lun' : 'disk';
    const bus = d[kind]?.bus;
    const src = v.dataVolume ? ['DataVolume', v.dataVolume.name]
      : v.persistentVolumeClaim ? ['PVC', v.persistentVolumeClaim.claimName]
      : v.containerDisk ? ['Container disk', v.containerDisk.image]
      : v.cloudInitNoCloud ? ['cloud-init', 'NoCloud']
      : v.cloudInitConfigDrive ? ['cloud-init', 'ConfigDrive']
      : v.emptyDisk ? ['Empty disk', v.emptyDisk.capacity]
      : v.secret ? ['Secret', v.secret.secretName]
      : v.configMap ? ['ConfigMap', v.configMap.name]
      : ['—', ''];
    const pvc = s?.persistentVolumeClaimInfo;
    return {
      name: d.name,
      type: [kind, bus].filter(Boolean).join(' · '),
      target: s?.target,
      boot: d.bootOrder,
      src,
      size: pvc?.capacity?.storage ? fmtBytes(bytes(pvc.capacity.storage)) : fmtBytes(s?.size),
      mode: pvc ? [pvc.accessModes?.join(','), pvc.volumeMode].filter(Boolean).join(' · ') : undefined,
      snap: snap.get(d.name),
    };
  });

  // One row per guest device. Use its real mount point when the agent reports one; on Kubernetes-node
  // guests some disks (even the root disk) only show up under kubelet/pod paths, so say that instead.
  const fs = (() => {
    const by = new Map<string, { dev: string; mount?: string; type?: string; used?: number; total?: number }>();
    for (const f of guest.data?.fsInfo?.disks ?? []) {
      const dev = f.diskName ?? f.mountPoint;
      const row = by.get(dev) ?? { dev, type: f.fileSystemType, used: f.usedBytes, total: f.totalBytes };
      if (!NOISY_MOUNT.test(f.mountPoint) && (!row.mount || f.mountPoint.length < row.mount.length)) row.mount = f.mountPoint;
      by.set(dev, row);
    }
    return [...by.values()].sort((a, b) => (a.mount ? 0 : 1) - (b.mount ? 0 : 1) || (a.mount ?? a.dev).localeCompare(b.mount ?? b.dev));
  })();

  const evs = [...(events.data?.items ?? [])].sort((a, b) =>
    (b.lastTimestamp ?? b.eventTime ?? '').localeCompare(a.lastTimestamp ?? a.eventTime ?? ''),
  );
  const labels = Object.entries(vm.metadata.labels ?? {});

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title">
          <button className="crumb" onClick={onBack}>Virtual machines</button>
          <IconChevron className="crumb-sep" />
          <h1>{name}</h1>
          <span className={`pill ${tone(st)}`}>{st}</span>
          {(vmi?.status as any)?.fsFreezeStatus === 'frozen' && <span className="pill warn">Filesystems frozen</span>}
        </div>
        <div className="toolbar">
          <VmActions ctx={ctx} vm={vm} vmi={vmi} onTerm={onTerm} onYaml={onYaml} onError={onError} onDeleted={onBack} />
        </div>
      </div>

      <div className="detail">
        <Card title="Overview">
          <KV rows={[
            ['Status', <span className={`pill ${tone(st)}`}>{st}</span>],
            ['Ready', vm.status?.ready ? 'Yes' : 'No'],
            ['Run strategy', rs && <span>{rs}{RUN_STRATEGY_HELP[rs] && <span className="muted"> · {RUN_STRATEGY_HELP[rs]}</span>}</span>],
            ['Node', vmi?.status?.nodeName && <a className="link" href={`#/node/${encodeURIComponent(vmi.status.nodeName)}`}>{vmi.status.nodeName}</a>],
            ['Running for', runningSince && <span title={runningSince}>{age(runningSince)}</span>],
            ['Created', <span title={vm.metadata.creationTimestamp}>{age(vm.metadata.creationTimestamp)} ago</span>],
            ['Eviction', tpl.evictionStrategy],
            ['Shutdown grace', tpl.terminationGracePeriodSeconds !== undefined ? `${tpl.terminationGracePeriodSeconds}s` : undefined],
            ['Live migration', migr && (
              <span>
                <span className={`pill ${migr.status === 'True' ? 'live' : 'warn'}`}>{migr.status === 'True' ? 'Possible' : 'Not possible'}</span>
                {migr.message && <span className="muted sub"> {migr.message}</span>}
              </span>
            )],
            ['Labels', labels.length ? <span className="chips">{labels.map(([k, v]) => <span key={k} className="chip mono">{k}={v}</span>)}</span> : undefined],
          ]} />
        </Card>

        <Card title="Compute">
          <KV rows={[
            ['vCPU', size.cpu !== undefined && (
              <span>{size.cpu}{topo && <span className="muted"> · {topo.sockets ?? 1} socket × {topo.cores ?? 1} core × {topo.threads ?? 1} thread</span>}</span>
            )],
            ['CPU model', dom.cpu?.model],
            ['Memory', size.mem],
            ['Overhead', fmtBytes(bytes(vmi?.status?.memory?.memoryOverhead))],
            ['Instance type', vm.spec?.instancetype?.name],
            ['Preference', vm.spec?.preference?.name],
            ['Architecture', tpl.architecture],
            ['Machine', vmi?.status?.machine?.type ?? dom.machine?.type],
            ['Firmware', fw],
            ['QoS class', vmi?.status?.qosClass],
            ['Launcher', vmi?.status?.launcherContainerImageVersion && <span className="mono">{vmi.status.launcherContainerImageVersion.split('/').pop()}</span>],
          ]} />
          {vcpus(topo) === undefined && size.cpu === undefined && <p className="muted">No CPU sizing in the spec.</p>}
        </Card>

        <Card
          title="Guest OS"
          extra={<span className={`pill ${agent ? 'live' : running ? 'warn' : 'idle'}`}>{agent ? 'Guest agent connected' : running ? 'No guest agent' : 'VM not running'}</span>}
        >
          {!running ? (
            <p className="muted">Start the VM to see what runs inside it.</p>
          ) : !agent ? (
            <p className="muted">
              The QEMU guest agent isn't connected. Install and start <code>qemu-guest-agent</code> in the guest
              to see its OS, hostname, users and filesystems here.
              {vmi?.status?.guestOSInfo?.prettyName && <> Last known OS: {vmi.status.guestOSInfo.prettyName}.</>}
            </p>
          ) : guest.error ? (
            <p className="err">{(guest.error as Error).message}</p>
          ) : (
            <>
              <KV rows={[
                ['Hostname', guest.data?.hostname],
                ['OS', guest.data?.os?.prettyName ?? vmi?.status?.guestOSInfo?.prettyName],
                ['Kernel', guest.data?.os?.kernelRelease && <span className="mono">{guest.data.os.kernelRelease}</span>],
                ['Architecture', guest.data?.os?.machine],
                ['Time zone', guest.data?.timezone?.split(',')[0]],
                ['Agent version', guest.data?.guestAgentVersion],
                ['FS freeze', guest.data?.fsFreezeStatus],
                ['Logged in', users.data && (users.data.items?.length
                  ? <span className="chips">{users.data.items.map((u, i) => (
                      <span key={i} className="chip" title={u.loginTime ? new Date(u.loginTime * 1000).toLocaleString() : undefined}>{u.userName}</span>
                    ))}</span>
                  : <span className="muted">nobody</span>)],
              ]} />
              {fs.length > 0 && (
                <table className="mini">
                  <thead><tr><th>Mount</th><th>Device</th><th>Type</th><th>Usage</th></tr></thead>
                  <tbody>
                    {fs.map((f) => (
                      <tr key={f.dev}>
                        <td className="mono">{f.mount ?? <span className="muted" title="Only seen under kubelet/pod mount paths">pod mounts only</span>}</td>
                        <td className="mono muted">{f.dev}</td>
                        <td className="muted">{f.type}</td>
                        <td><Usage used={f.used} total={f.total} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </Card>

        <Card
          title="Network"
          extra={extra.length > 0 && (
            <button className="linkish" onClick={() => setAllIfaces(!allIfaces)}>
              {allIfaces ? 'Hide' : 'Show'} {extra.length} guest-only interface{extra.length === 1 ? '' : 's'}
            </button>
          )}
        >
          {!ifaces.length ? (
            <KV rows={(tpl.networks ?? []).map((n: any) => [n.name, n.pod ? 'pod network' : n.multus ? `multus · ${n.multus.networkName}` : '—'])} />
          ) : (
            <table className="mini">
              <thead><tr><th>Name</th><th>Guest NIC</th><th>IP addresses</th><th>MAC</th><th>Link</th></tr></thead>
              <tbody>
                {[...declared, ...(allIfaces ? extra : [])].map((i, k) => (
                  <tr key={k}>
                    <td>{i.name ?? <span className="muted">—</span>}</td>
                    <td className="mono">{i.interfaceName}</td>
                    <td className="mono wrap">{(i.ipAddresses ?? (i.ipAddress ? [i.ipAddress] : [])).join('\n')}</td>
                    <td className="mono muted">{i.mac}</td>
                    <td>{i.linkState && <span className={`pill ${i.linkState === 'up' ? 'live' : 'down'}`}>{i.linkState}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <Card title="Disks" full>
          <table className="mini">
            <thead><tr><th>Name</th><th>Type</th><th>Target</th><th>Boot</th><th>Source</th><th className="col-num">Size</th><th>Mode</th><th>Snapshot</th></tr></thead>
            <tbody>
              {disks.map((d: any) => (
                <tr key={d.name}>
                  <td>{d.name}</td>
                  <td className="muted">{d.type}</td>
                  <td className="mono">{d.target}</td>
                  <td>{d.boot}</td>
                  <td><span className="muted">{d.src[0]}</span> <span className="mono">{d.src[1]}</span></td>
                  <td className="col-num">{d.size}</td>
                  <td className="muted">{d.mode}</td>
                  <td title={d.snap?.reason}>{d.snap ? (d.snap.enabled ? 'yes' : <span className="muted">no</span>) : ''}</td>
                </tr>
              ))}
              {!disks.length && <tr><td colSpan={8} className="muted">No disks.</td></tr>}
            </tbody>
          </table>
        </Card>

        <Card title="Conditions" full>
          <table className="mini">
            <thead><tr><th>Type</th><th>Status</th><th>Reason</th><th>Message</th><th>Changed</th></tr></thead>
            <tbody>
              {conds.map((c) => (
                <tr key={c.type}>
                  <td>{c.type}</td>
                  <td><span className={`pill ${condTone(c)}`}>{c.status}</span></td>
                  <td className="muted">{c.reason}</td>
                  <td className="wrap">{c.message}</td>
                  <td className="muted">{age(c.lastTransitionTime ?? c.lastProbeTime)}</td>
                </tr>
              ))}
              {!conds.length && <tr><td colSpan={5} className="muted">No conditions reported.</td></tr>}
            </tbody>
          </table>
        </Card>

        <Card title="Events" full extra={<span className="muted sub">last hour or so, kept by the cluster</span>}>
          <table className="mini">
            <thead><tr><th>Type</th><th>Reason</th><th>Object</th><th>Message</th><th className="col-num">Count</th><th>Last seen</th></tr></thead>
            <tbody>
              {evs.map((e) => (
                <tr key={e.metadata.uid}>
                  <td><span className={`pill ${e.type === 'Warning' ? 'warn' : 'idle'}`}>{e.type}</span></td>
                  <td>{e.reason}</td>
                  <td className="muted">{e.involvedObject?.kind}</td>
                  <td className="wrap">{e.message}</td>
                  <td className="col-num">{e.count}</td>
                  <td className="muted">{age(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp)}</td>
                </tr>
              ))}
              {events.data && !evs.length && <tr><td colSpan={6} className="muted">No recent events.</td></tr>}
              {events.error && <tr><td colSpan={6} className="err">{(events.error as Error).message}</td></tr>}
            </tbody>
          </table>
        </Card>
      </div>
    </div>
  );
}
