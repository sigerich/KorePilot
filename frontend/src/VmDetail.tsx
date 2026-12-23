import { useQuery } from '@tanstack/react-query';
import { FormEvent, useState } from 'react';
import { IconChevron, IconTrash, IconX } from './Icons';
import { ACTIONS, Confirm, runAction, TermKind, VmActions } from './actions';
import { k8s, R, useCan } from './k8s';
import { IconCamera } from './Icons';
import { SnapshotTable, VMSnap } from './Snapshots';
import { Card, KV, Usage, HelpLink } from './ui';
import { MetricsCard } from './Metrics';
import { ChangeSize } from './VmSize';
import { AddDisk } from './DiskAdd';
import { RemoveButton, RemoveDisk } from './DiskRemove';
import { AddGpu, RemoveGpu, useDevices } from './Gpu';
import { AddNic, RemoveNic } from './Nic';
import { MigrationBanner } from './Migrate';
import { GrowButton, GrowDisk } from './DiskResize';
import { q } from './prom';
import { age, bytes, Condition, fmtBytes, pendingRestart, RUN_STRATEGY_HELP, specNics, runStrategy, sizing, tone, vcpus, VM, VMI } from './vm';
import { t } from './i18n';
import { parseTags, TAG_PREFIX, tagLabels, tagsOf, tagText } from './tags';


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


/** The VM's tags, editable in place by whoever may patch the VM (tags.ts: labels tags.korepilot.io/…). */
function VmTags({ ctx, vm }: { ctx: string; vm: VM }) {
  const ns = vm.metadata.namespace!, name = vm.metadata.name;
  const tags = tagsOf(vm);
  const can = useCan(ctx, ns, 'patch', R.vms, name);
  const [text, setText] = useState<string>(); // undefined: not editing
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const parsed = parseTags(text ?? '');

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(undefined);
    try {
      // merge patch: null removes a label; only tag labels are touched
      const labels: Record<string, string | null> = Object.fromEntries(tags.map((g) => [TAG_PREFIX + g.key, null]));
      Object.assign(labels, tagLabels(parsed.tags));
      await k8s(ctx, `/apis/kubevirt.io/v1/namespaces/${encodeURIComponent(ns)}/virtualmachines/${encodeURIComponent(name)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/merge-patch+json' },
        body: JSON.stringify({ metadata: { labels } }),
      });
      setText(undefined);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (text === undefined) {
    return (
      <span className="tag-list">
        {tags.length ? tags.map((g) => <span key={g.key} className="chip tag-chip">{tagText(g)}</span>) : <span className="muted">{t('None')}</span>}
        {can !== false && (
          <button className="linkish" onClick={() => setText(tags.map(tagText).join(', '))} title={t('Edit tags')}>{t('Edit')}</button>
        )}
      </span>
    );
  }
  return (
    <form className="tag-edit" onSubmit={save} onKeyDown={(e) => e.key === 'Escape' && setText(undefined)}>
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder="web, env=prod" spellCheck={false} autoFocus aria-label={t('Tags')} />
      <button className="btn btn-sm btn-primary" disabled={busy || parsed.bad.length > 0}>{busy ? t('Saving…') : t('Save')}</button>
      <button type="button" className="btn btn-sm" onClick={() => (setText(undefined), setErr(undefined))}>{t('Cancel')}</button>
      {parsed.bad.length > 0 && (
        <small className="err">{parsed.bad.map((b) => t('Not a valid tag: {tag} (letters, digits, - _ . ; key=value or a single word)', { tag: b })).join(' · ')}</small>
      )}
      {err && <small className="err">{err}</small>}
    </form>
  );
}

export function VmDetail({ ctx, vm, vmi, vms, snaps, snapVersion, onSnapshot, onBack, onTerm, onYaml, onError }: {
  ctx: string;
  vm: VM;
  vmi?: VMI;
  vms: VM[];
  snaps?: VMSnap[];
  snapVersion?: string;
  onSnapshot?: () => void;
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
  const [changing, setChanging] = useState(false);
  const [growing, setGrowing] = useState<{ claim: string; disk: string; target?: string }>();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const [addingNic, setAddingNic] = useState(false);
  const [addingGpu, setAddingGpu] = useState(false);
  const [removingGpu, setRemovingGpu] = useState<string>();
  const [removingNic, setRemovingNic] = useState<string>();
  const canPatch = useCan(ctx, ns, 'patch', R.vms, name);
  // Changes that wait for a restart (Change…, the YAML, kubectl), with a button to restart now.
  const pending = pendingRestart(vm, vmi);
  const restartDef = ACTIONS.find((a) => a.key === 'restart')!;
  const [askRestart, setAskRestart] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const restartNow = async () => {
    setRestarting(true);
    try {
      await runAction(ctx, vm, restartDef);
      onError(undefined);
    } catch (e: any) {
      onError(`${t('Restart')} ${name}: ${e.message}`);
    } finally {
      setRestarting(false);
      setAskRestart(false);
    }
  };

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

  // Interfaces: the VM spec's, joined with what the running instance reports by name; then the instance's named
  // ones the spec no longer has (removed, waiting for a restart); guest-only ones (cilium, lxc…) behind a toggle.
  const ifaces = vmi?.status?.interfaces ?? [];
  const extra = ifaces.filter((i) => !i.name);
  const { ifaces: specIfaces, nets, implicit: implicitNic } = specNics(vm);
  const nicRows = [
    ...specIfaces.filter((x) => x.state !== 'absent').map((x) => {
      const st = ifaces.find((i) => i.name === x.name);
      const n = nets.find((y) => y.name === x.name);
      return {
        key: x.name as string, spec: true, st,
        net: n?.pod ? t('pod network') : n?.multus ? n.multus.networkName : '—',
        mac: st?.mac ?? x.macAddress,
        // in the spec but not in the guest yet
        pending: !!vmi && !(st?.infoSource ?? '').includes('domain') && ifaces.some((i) => (i.infoSource ?? '').includes('domain')),
      };
    }),
    ...ifaces.filter((i) => i.name && !specIfaces.some((x) => x.name === i.name && x.state !== 'absent')).map((i) => ({
      key: i.name!, spec: false, st: i, net: '', mac: i.mac, pending: false,
    })),
  ];

  // Passed-through devices: the VM spec's entries joined with the running instance's by name. An entry only the
  // instance has is being removed, unless the VM has an instancetype (which may bring devices of its own).
  const { devices: nodeDevices } = useDevices(ctx, !!canPatch);
  const devGroups = (() => {
    type E = { name: string; inTpl: boolean; live: boolean };
    const m = new Map<string, { kind: 'gpu' | 'host'; resource: string; entries: E[] }>();
    const put = (list: any[] | undefined, kind: 'gpu' | 'host', tplSide: boolean) =>
      (list ?? []).forEach((g) => {
        const key = `${kind}|${g.deviceName}`;
        const grp = m.get(key) ?? { kind, resource: g.deviceName as string, entries: [] as E[] };
        let e = grp.entries.find((x) => x.name === g.name);
        if (!e) grp.entries.push((e = { name: g.name, inTpl: false, live: false }));
        if (tplSide) e.inTpl = true; else e.live = true;
        m.set(key, grp);
      });
    put(dom.devices?.gpus, 'gpu', true);
    put(dom.devices?.hostDevices, 'host', true);
    put(vmi?.spec?.domain?.devices?.gpus, 'gpu', false);
    put(vmi?.spec?.domain?.devices?.hostDevices, 'host', false);
    return [...m.values()];
  })();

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
      : v.containerDisk ? [t('Container disk'), v.containerDisk.image]
      : v.cloudInitNoCloud ? ['cloud-init', 'NoCloud']
      : v.cloudInitConfigDrive ? ['cloud-init', 'ConfigDrive']
      : v.emptyDisk ? [t('Empty disk'), v.emptyDisk.capacity]
      : v.secret ? ['Secret', v.secret.secretName]
      : v.configMap ? ['ConfigMap', v.configMap.name]
      : ['—', ''];
    const pvc = s?.persistentVolumeClaimInfo;
    // The PVC behind the disk, when there is one (a DataVolume's PVC has its name).
    const claim: string | undefined = pvc?.claimName ?? v.persistentVolumeClaim?.claimName ?? v.dataVolume?.name;
    return {
      claim,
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
          <button className="crumb" onClick={onBack}>{t('Virtual machines')}</button>
          <IconChevron className="crumb-sep" />
          <h1>{name}</h1>
          <HelpLink topic="vm" />
          <span className={`pill ${tone(st)}`}>{st}</span>
          {(vmi?.status as any)?.fsFreezeStatus === 'frozen' && <span className="pill warn">{t('Filesystems frozen')}</span>}
        </div>
        <div className="toolbar">
          <VmActions ctx={ctx} vm={vm} vmi={vmi} onTerm={onTerm} onYaml={onYaml} onError={onError} onDeleted={onBack} onSnapshot={onSnapshot} />
        </div>
      </div>

      {changing && <ChangeSize ctx={ctx} vm={vm} vmi={vmi} running={!!vmi} onClose={() => setChanging(false)} onError={onError} />}
      {adding && <AddDisk ctx={ctx} vm={vm} vms={vms} running={!!vmi} onClose={() => setAdding(false)} onError={onError} />}
      {removing && <RemoveDisk ctx={ctx} vm={vm} vms={vms} disk={removing} running={!!vmi} onClose={() => setRemoving(undefined)} onError={onError} />}
      {addingGpu && <AddGpu ctx={ctx} vm={vm} vmi={vmi} onClose={() => setAddingGpu(false)} onError={onError} />}
      {removingGpu && <RemoveGpu ctx={ctx} vm={vm} vmi={vmi} gpu={removingGpu} onClose={() => setRemovingGpu(undefined)} onError={onError} />}
      {addingNic && <AddNic ctx={ctx} vm={vm} vmi={vmi} vms={vms} onClose={() => setAddingNic(false)} onError={onError} />}
      {removingNic && <RemoveNic ctx={ctx} vm={vm} vmi={vmi} iface={removingNic} onClose={() => setRemovingNic(undefined)} onError={onError} />}
      {growing && <GrowDisk ctx={ctx} ns={ns} claim={growing.claim} disk={growing.disk} target={growing.target} running={!!vmi} onClose={() => setGrowing(undefined)} />}
      {askRestart && <Confirm def={restartDef} name={name} busy={restarting} onOk={restartNow} onCancel={() => setAskRestart(false)} />}
      <MigrationBanner ctx={ctx} vm={vm} vmi={vmi} onError={onError} />
      {pending && (
        <div className="callout warn restart-banner">
          <span>
            <b>{t('Waiting for a restart')}</b>
            {pending.items.length > 0 ? `: ${pending.items.join(' · ')}` : pending.message ? `: ${pending.message}` : ''}
          </span>
          <span className="spacer" />
          <button className="btn btn-sm" disabled={restarting} onClick={() => setAskRestart(true)}>{restarting ? t('Working…') : t('Restart')}</button>
        </div>
      )}

      <div className="detail">
        <Card title={t('Overview')}>
          <KV rows={[
            [t('Status'), <span className={`pill ${tone(st)}`}>{st}</span>],
            [t('Ready'), vm.status?.ready ? t('Yes') : t('No')],
            [t('Tags'), <VmTags ctx={ctx} vm={vm} />],
            [t('Run strategy'), rs && <span>{rs}{RUN_STRATEGY_HELP[rs] && <span className="muted"> · {t(RUN_STRATEGY_HELP[rs])}</span>}</span>],
            [t('Node'), vmi?.status?.nodeName && <a className="link" href={`#/node/${encodeURIComponent(vmi.status.nodeName)}`}>{vmi.status.nodeName}</a>],
            [t('Running for'), runningSince && <span title={runningSince}>{age(runningSince)}</span>],
            [t('Created'), <span title={vm.metadata.creationTimestamp}>{t('{age} ago', { age: age(vm.metadata.creationTimestamp) })}</span>],
            [t('Eviction'), tpl.evictionStrategy],
            [t('Shutdown grace'), tpl.terminationGracePeriodSeconds !== undefined ? `${tpl.terminationGracePeriodSeconds}s` : undefined],
            [t('Live migration'), migr && (
              <span>
                <span className={`pill ${migr.status === 'True' ? 'live' : 'warn'}`}>{migr.status === 'True' ? t('Possible') : t('Not possible')}</span>
                {migr.message && <span className="muted sub"> {migr.message}</span>}
              </span>
            )],
            [t('Labels'), labels.length ? <span className="chips">{labels.map(([k, v]) => <span key={k} className="chip mono">{k}={v}</span>)}</span> : undefined],
          ]} />
        </Card>

        <Card
          title={t('Compute')}
          extra={
            <span className="card-extras">
              {canPatch && nodeDevices.size > 0 && <button className="btn btn-sm" onClick={() => setAddingGpu(true)} title={t('Pass a GPU or another device through to the VM')}>{t('Add GPU…')}</button>}
              <button className="btn btn-sm" onClick={() => setChanging(true)} title={t('Change the vCPUs and memory')}>{t('Change…')}</button>
            </span>
          }
        >
          <KV rows={[
            ['vCPU', size.cpu !== undefined && (
              <span>{size.cpu}{topo && <span className="muted"> · {t('{s} socket × {c} core × {th} thread', { s: topo.sockets ?? 1, c: topo.cores ?? 1, th: topo.threads ?? 1 })}</span>}</span>
            )],
            [t('CPU model'), dom.cpu?.model],
            [t('Memory'), size.mem],
            ...devGroups.map((x): [string, React.ReactNode] => [
              x.kind === 'gpu' ? 'GPU' : t('Host device'),
              <span className="dev-row">
                {x.entries.filter((e) => e.inTpl || vm.spec?.instancetype).length}× <span className="mono">{x.resource}</span>
                {x.entries.map((e) => (
                  <span key={e.name} className="chip dev-chip">
                    {e.name}
                    {vmi && e.inTpl && !e.live && <span className="pill warn" title={t('In the VM, not in the guest yet: it comes with a restart')}>{t('pending')}</span>}
                    {vmi && !e.inTpl && !vm.spec?.instancetype && <span className="pill warn" title={t('Out of the VM; the running instance still has it until a restart')}>{t('removed')}</span>}
                    {e.inTpl && canPatch && <button className="chip-x" title={t('Remove {name}', { name: e.name })} onClick={() => setRemovingGpu(e.name)}><IconX /></button>}
                  </span>
                ))}
              </span>,
            ]),
            [t('Overhead'), fmtBytes(bytes(vmi?.status?.memory?.memoryOverhead))],
            [t('Instance type'), vm.spec?.instancetype?.name],
            [t('Preference'), vm.spec?.preference?.name],
            [t('Architecture'), tpl.architecture],
            [t('Machine'), vmi?.status?.machine?.type ?? dom.machine?.type],
            [t('Firmware'), fw],
            [t('QoS class'), vmi?.status?.qosClass],
            [t('Launcher'), vmi?.status?.launcherContainerImageVersion && <span className="mono">{vmi.status.launcherContainerImageVersion.split('/').pop()}</span>],
          ]} />
          {vcpus(topo) === undefined && size.cpu === undefined && <p className="muted">{t('No CPU sizing in the spec.')}</p>}
        </Card>

        <Card
          title={t('Guest OS')}
          extra={<span className={`pill ${agent ? 'live' : running ? 'warn' : 'idle'}`}>{agent ? t('Guest agent connected') : running ? t('No guest agent') : t('VM not running')}</span>}
        >
          {!running ? (
            <p className="muted">{t('Start the VM to see what runs inside it.')}</p>
          ) : !agent ? (
            <p className="muted">
              {t("The QEMU guest agent isn't connected. Install and start")} <code>qemu-guest-agent</code>{' '}
              {t('in the guest to see its OS, hostname, users and filesystems here.')}
              {vmi?.status?.guestOSInfo?.prettyName && <> {t('Last known OS: {os}.', { os: vmi.status.guestOSInfo.prettyName })}</>}
            </p>
          ) : guest.error ? (
            <p className="err">{(guest.error as Error).message}</p>
          ) : (
            <>
              <KV rows={[
                [t('Hostname'), guest.data?.hostname],
                ['OS', guest.data?.os?.prettyName ?? vmi?.status?.guestOSInfo?.prettyName],
                [t('Kernel'), guest.data?.os?.kernelRelease && <span className="mono">{guest.data.os.kernelRelease}</span>],
                [t('Architecture'), guest.data?.os?.machine],
                [t('Time zone'), guest.data?.timezone?.split(',')[0]],
                [t('Agent version'), guest.data?.guestAgentVersion],
                [t('FS freeze'), guest.data?.fsFreezeStatus],
                [t('Logged in'), users.data && (users.data.items?.length
                  ? <span className="chips">{users.data.items.map((u, i) => (
                      <span key={i} className="chip" title={u.loginTime ? new Date(u.loginTime * 1000).toLocaleString() : undefined}>{u.userName}</span>
                    ))}</span>
                  : <span className="muted">{t('nobody')}</span>)],
              ]} />
              {fs.length > 0 && (
                <table className="mini">
                  <thead><tr><th>{t('Mount')}</th><th>{t('Device')}</th><th>{t('Type')}</th><th>{t('Usage')}</th></tr></thead>
                  <tbody>
                    {fs.map((f) => (
                      <tr key={f.dev}>
                        <td className="mono">{f.mount ?? <span className="muted" title={t('Only seen under kubelet/pod mount paths')}>{t('pod mounts only')}</span>}</td>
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
          title={t('Network')}
          full
          extra={
            <span className="card-extras">
              {extra.length > 0 && (
                <button className="linkish" onClick={() => setAllIfaces(!allIfaces)}>
                  {t(allIfaces
                    ? extra.length === 1 ? 'Hide {n} guest-only interface' : 'Hide {n} guest-only interfaces'
                    : extra.length === 1 ? 'Show {n} guest-only interface' : 'Show {n} guest-only interfaces', { n: extra.length })}
                </button>
              )}
              {canPatch && <button className="btn btn-sm" onClick={() => setAddingNic(true)} title={t('Add a network interface')}>{t('Add NIC…')}</button>}
            </span>
          }
        >
          <table className="mini">
            <thead><tr><th>{t('Name')}</th><th>{t('Network')}</th><th>{t('Guest NIC')}</th><th>{t('IP addresses')}</th><th>MAC</th><th>{t('Link')}</th><th className="col-actions" /></tr></thead>
            <tbody>
              {nicRows.map((r) => (
                <tr key={r.key}>
                  <td>{r.key}</td>
                  <td className="muted">{r.net}</td>
                  <td className="mono">{r.st?.interfaceName}</td>
                  <td className="mono wrap">{(r.st?.ipAddresses ?? (r.st?.ipAddress ? [r.st.ipAddress] : [])).join('\n')}</td>
                  <td className="mono muted">{r.mac}</td>
                  <td>
                    {!r.spec ? <span className="pill warn" title={t('Out of the VM; the running instance still has it until a restart')}>{t('removed')}</span>
                      : r.pending ? <span className="pill warn" title={t('In the VM, not in the guest yet: it comes with a restart or a migration')}>{t('pending')}</span>
                      : r.st?.linkState && <span className={`pill ${r.st.linkState === 'up' ? 'live' : 'down'}`}>{r.st.linkState}</span>}
                  </td>
                  <td className="col-actions">
                    {r.spec && canPatch && !implicitNic && <button className="icon-btn danger" title={t('Remove NIC')} onClick={() => setRemovingNic(r.key)}><IconTrash /></button>}
                  </td>
                </tr>
              ))}
              {allIfaces && extra.map((i, k) => (
                <tr key={`x${k}`}>
                  <td className="muted">—</td>
                  <td />
                  <td className="mono">{i.interfaceName}</td>
                  <td className="mono wrap">{(i.ipAddresses ?? (i.ipAddress ? [i.ipAddress] : [])).join('\n')}</td>
                  <td className="mono muted">{i.mac}</td>
                  <td>{i.linkState && <span className={`pill ${i.linkState === 'up' ? 'live' : 'down'}`}>{i.linkState}</span>}</td>
                  <td />
                </tr>
              ))}
              {!nicRows.length && <tr><td colSpan={7} className="muted">{t('No network interfaces.')}</td></tr>}
            </tbody>
          </table>
        </Card>

        <MetricsCard
          ctx={ctx}
          panels={(() => {
            const sel = `namespace=${q(ns)},name=${q(name)}`;
            return [
              {
                title: t('CPU'), unit: 'cores' as const,
                series: [{ name: t('Used'), expr: `sum(rate(kubevirt_vmi_cpu_usage_seconds_total{${sel}}[$__rate]))` }],
                ref: { label: 'vCPU', value: typeof size.cpu === 'number' ? size.cpu : undefined },
              },
              {
                // used = what the guest can use minus what it reports free/reclaimable
                title: t('Memory in the guest'), unit: 'bytes' as const,
                series: [{ name: t('Used'), expr: `sum(kubevirt_vmi_memory_available_bytes{${sel}} - kubevirt_vmi_memory_usable_bytes{${sel}})` }],
                ref: { label: t('Total'), value: bytes(vmi?.status?.memory?.guestCurrent) ?? bytes(dom.memory?.guest) },
              },
              {
                title: t('Network'), unit: 'Bps' as const,
                series: [
                  { name: t('Received'), expr: `sum(rate(kubevirt_vmi_network_receive_bytes_total{${sel}}[$__rate]))` },
                  { name: t('Sent'), expr: `sum(rate(kubevirt_vmi_network_transmit_bytes_total{${sel}}[$__rate]))` },
                ],
              },
              {
                title: t('Disk I/O'), unit: 'Bps' as const,
                series: [
                  { name: t('Read'), expr: `sum(rate(kubevirt_vmi_storage_read_traffic_bytes_total{${sel},drive!="cloudinit"}[$__rate]))` },
                  { name: t('Written'), expr: `sum(rate(kubevirt_vmi_storage_write_traffic_bytes_total{${sel},drive!="cloudinit"}[$__rate]))` },
                ],
              },
            ];
          })()}
        />

        <Card
          title={t('Disks')}
          full
          extra={canPatch && <button className="btn btn-sm" onClick={() => setAdding(true)} title={t('Add a new blank disk or a free PVC')}>{t('Add disk…')}</button>}
        >
          <table className="mini">
            <thead><tr><th>{t('Name')}</th><th>{t('Type')}</th><th>{t('Target')}</th><th>{t('Boot')}</th><th>{t('Source')}</th><th className="col-num">{t('Size')}</th><th>{t('Mode')}</th><th>{t('Snapshot')}</th><th className="col-actions" /></tr></thead>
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
                  <td title={d.snap?.reason}>{d.snap ? (d.snap.enabled ? t('yes') : <span className="muted">{t('no')}</span>) : ''}</td>
                  <td className="col-actions">
                    {d.claim && <GrowButton ctx={ctx} ns={ns} claim={d.claim} onClick={() => setGrowing({ claim: d.claim, disk: d.name, target: d.target })} />}
                    <RemoveButton ctx={ctx} vm={vm} onClick={() => setRemoving(d.name)} />
                  </td>
                </tr>
              ))}
              {!disks.length && <tr><td colSpan={9} className="muted">{t('No disks.')}</td></tr>}
            </tbody>
          </table>
        </Card>

        {snapVersion && (
          <Card
            title={t('Snapshots')}
            full
            extra={onSnapshot && <button className="btn btn-sm" onClick={onSnapshot}><IconCamera /> {t('Take snapshot')}</button>}
          >
            {snaps ? (
              <SnapshotTable
                ctx={ctx}
                ns={ns}
                version={snapVersion}
                snaps={snaps.filter((s) => s.spec?.source.name === name)}
                vms={vms}
                vmis={vmi ? [vmi] : []}
                onError={onError}
              />
            ) : (
              <p className="muted">{t('Loading…')}</p>
            )}
          </Card>
        )}

        <Card title={t('Conditions')} full>
          <table className="mini">
            <thead><tr><th>{t('Type')}</th><th>{t('Status')}</th><th>{t('Reason')}</th><th>{t('Message')}</th><th>{t('Changed')}</th></tr></thead>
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
              {!conds.length && <tr><td colSpan={5} className="muted">{t('No conditions reported.')}</td></tr>}
            </tbody>
          </table>
        </Card>

        <Card title={t('Events')} full extra={<span className="muted sub">{t('last hour or so, kept by the cluster')}</span>}>
          <table className="mini">
            <thead><tr><th>{t('Type')}</th><th>{t('Reason')}</th><th>{t('Object')}</th><th>{t('Message')}</th><th className="col-num">{t('Count')}</th><th>{t('Last seen')}</th></tr></thead>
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
              {events.data && !evs.length && <tr><td colSpan={6} className="muted">{t('No recent events.')}</td></tr>}
              {events.error && <tr><td colSpan={6} className="err">{(events.error as Error).message}</td></tr>}
            </tbody>
          </table>
        </Card>
      </div>
    </div>
  );
}
