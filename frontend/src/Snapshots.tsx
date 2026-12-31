// KubeVirt VM snapshots (snapshot.kubevirt.io): take, list, restore (in place or into a new VM), delete.
// A VirtualMachineSnapshot copies the VM spec plus a CSI VolumeSnapshot of every volume that supports it
// (cloud-init and other config volumes are skipped). With the guest agent the filesystems are frozen for
// the moment of the snapshot, so it is consistent; without, it is crash-consistent.
// A VirtualMachineRestore puts the disks and spec back. In place, the VM must be stopped (StopTarget does it);
// into a new VM, the volumes get fresh names and we patch the MAC / static IP so the copy doesn't clash.
import { useQuery } from '@tanstack/react-query';
import { ReactNode, useState } from 'react';
import { stringify } from 'yaml';
import { IconCamera, IconPlus, IconRestore, IconSearch, IconTrash, IconX } from './Icons';
import { k8s, KObj, Res } from './k8s';
import { t } from './i18n';
import { Card, Field, HelpLink } from './ui';
import { age, Condition, VM, VMI } from './vm';
import { nextIp, nextMac, nextName, staticAddrs } from './Wizard';

export type VMSnap = KObj<
  { source: { apiGroup?: string; kind: string; name: string } },
  {
    phase?: string;
    readyToUse?: boolean;
    creationTime?: string;
    indications?: string[];
    sourceIndications?: { indication: string; message?: string }[];
    error?: { message?: string; time?: string };
    conditions?: Condition[];
    snapshotVolumes?: { includedVolumes?: string[]; excludedVolumes?: string[] };
  }
>;
export type VMRestore = KObj<
  { target: { apiGroup?: string; kind: string; name: string }; virtualMachineSnapshotName: string },
  { complete?: boolean; restoreTime?: string; conditions?: Condition[] }
>;

const GROUP = 'snapshot.kubevirt.io';
export const snapRes = (version: string): Res => ({ group: GROUP, version, plural: 'virtualmachinesnapshots', namespaced: true });
export const restoreRes = (version: string): Res => ({ group: GROUP, version, plural: 'virtualmachinerestores', namespaced: true });

/** Preferred version of the snapshot API (v1beta1 on recent KubeVirt); missing when it isn't served. */
export function useSnapshotApi(ctx?: string) {
  const q = useQuery({
    queryKey: ['discovery', ctx, GROUP],
    enabled: !!ctx,
    retry: false,
    queryFn: () => k8s<{ preferredVersion?: { version: string } }>(ctx!, `/apis/${GROUP}`),
  });
  return { version: q.data?.preferredVersion?.version, missing: !!q.error };
}

const NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-'); // 20261216-1432
const vmHref = (n: string) => `#/vm/${encodeURIComponent(n)}`;
const vmLink = (n: string) => <a className="link" href={vmHref(n)}>{n}</a>;

const phaseTone = (p?: string) => (p === 'Succeeded' ? 'live' : p === 'Failed' ? 'down' : p === 'InProgress' ? 'warn' : 'idle');

function consistency(s: VMSnap) {
  const ind = s.status?.indications ?? [];
  const label = !ind.includes('Online')
    ? t('Offline (VM stopped)')
    : ind.includes('GuestAgent')
      ? t('Online · filesystems frozen')
      : t('Online · crash-consistent');
  const tip = (s.status?.sourceIndications ?? []).map((i) => i.message).filter(Boolean).join('\n');
  return <span title={tip || undefined}>{label}</span>;
}

/* ---------------- dialogs ---------------- */

export function Dialog({ title, children, foot, onClose, wide }: { title: string; children: ReactNode; foot: ReactNode; onClose: () => void; wide?: boolean }) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className={`wizard snap-dialog ${wide ? 'wide' : ''}`} role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div className="wizard-body">{children}</div>
        <div className="dialog-foot">{foot}</div>
      </div>
    </div>
  );
}

export function TakeSnapshot({ ctx, ns, version, vms, vmis, vm: fixed, onClose }: {
  ctx: string; ns: string; version: string; vms: VM[]; vmis: VMI[]; vm?: VM; onClose: () => void;
}) {
  const [vmName, setVmName] = useState(fixed?.metadata.name ?? vms[0]?.metadata.name ?? '');
  const [name, setName] = useState(() => `${vmName}-${stamp()}`);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const vm = vms.find((v) => v.metadata.name === vmName);
  const vmi = vmis.find((i) => i.metadata.name === vmName);
  const agent = (vmi?.status?.conditions ?? []).some((c: Condition) => c.type === 'AgentConnected' && c.status === 'True');
  const vols = vm?.status?.volumeSnapshotStatuses ?? [];

  const pickVm = (n: string) => {
    setVmName(n);
    if (!touched) setName(`${n}-${stamp()}`);
  };
  const problems = [
    !vm && t('Pick a VM'),
    !NAME_RE.test(name) && t('Name: lowercase letters, digits and dashes, starting and ending with a letter or digit'),
    vols.length > 0 && !vols.some((v) => v.enabled) && t('None of its volumes can be snapshotted'),
  ].filter(Boolean) as string[];

  const create = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      await k8s(ctx, `/apis/${GROUP}/${version}/namespaces/${ns}/virtualmachinesnapshots`, {
        method: 'POST',
        body: JSON.stringify({
          apiVersion: `${GROUP}/${version}`,
          kind: 'VirtualMachineSnapshot',
          metadata: { name, namespace: ns },
          spec: { source: { apiGroup: 'kubevirt.io', kind: 'VirtualMachine', name: vmName } },
        }),
      });
      onClose();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={t('Take snapshot')}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>{t('Cancel')}</button>
          <span className="spacer" />
          <button className="btn btn-primary" disabled={busy || problems.length > 0} onClick={create}>
            <IconCamera /> {busy ? t('Creating…') : t('Take snapshot')}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <Field label={t('Virtual machine')}>
          <select value={vmName} onChange={(e) => pickVm(e.target.value)} disabled={!!fixed}>
            {vms.map((v) => <option key={v.metadata.name}>{v.metadata.name}</option>)}
          </select>
        </Field>
        <Field label={t('Name')}>
          <input value={name} onChange={(e) => (setTouched(true), setName(e.target.value))} />
        </Field>
      </div>
      {vm && (
        <div className="snap-info">
          <p>
            {!vmi
              ? t('The VM is stopped: the snapshot is taken offline and is fully consistent.')
              : agent
                ? t('The VM is running with the guest agent: its filesystems are frozen for a moment so the snapshot is consistent.')
                : t('The VM is running without the guest agent: the snapshot is crash-consistent (like a power cut).')}
          </p>
          {vols.length > 0 && (
            <ul className="snap-vols">
              {vols.map((v) => (
                <li key={v.name}>
                  <span className={`pill ${v.enabled ? 'live' : 'idle'}`}>{v.enabled ? t('included') : t('skipped')}</span>{' '}
                  <b>{v.name}</b>
                  {v.reason && <span className="muted"> · {v.reason}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {problems.length > 0 && <ul className="problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {err && <p className="err">{err}</p>}
    </Dialog>
  );
}

/**
 * One restore patch as a string. KubeVirt's webhook splits each patch on "," and ":" and rejects a value that
 * contains them (a MAC, a cloud-init document…). Writing those two as \u escapes is still the same JSON,
 * so the value arrives intact.
 */
const encodePatch = (p: object) => JSON.stringify(p).replace(/("value":)(.*)}$/, (_, k, v) => k + v.replace(/:/g, '\\u003a').replace(/,/g, '\\u002c') + '}');

/** The cloud-init networkData of a VM and the index of its volume (to patch it in a restored copy). */
function netData(vm?: VM) {
  const vols: any[] = vm?.spec?.template?.spec?.volumes ?? [];
  const i = vols.findIndex((v) => v.cloudInitNoCloud?.networkData);
  return i < 0 ? undefined : { i, text: vols[i].cloudInitNoCloud.networkData as string };
}

function RestoreDialog({ ctx, ns, version, snap, vms, running, onClose }: {
  ctx: string; ns: string; version: string; snap: VMSnap; vms: VM[]; running: boolean; onClose: () => void;
}) {
  const src = snap.spec?.source.name ?? '';
  const vm = vms.find((v) => v.metadata.name === src);
  const [mode, setMode] = useState<'same' | 'new'>(vm ? 'same' : 'new');
  const [newName, setNewName] = useState(() => nextName(vms, src.replace(/\d+$/, '')));
  const [mac, setMac] = useState(() => nextMac(vms));
  const [ip, setIp] = useState(() => nextIp(vms));
  const [start, setStart] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  // What the copy would clash on: the first interface's fixed MAC and the static address in cloud-init.
  const ifaces: any[] = vm?.spec?.template?.spec?.domain?.devices?.interfaces ?? [];
  const macIdx = ifaces.findIndex((i) => i.macAddress);
  const oldMac: string | undefined = ifaces[macIdx]?.macAddress;
  const nd = netData(vm);
  const oldIp = vm ? staticAddrs(vm)[0] : undefined;

  const problems = mode === 'same' ? [] : [
    !NAME_RE.test(newName) && t('Name: lowercase letters, digits and dashes, starting and ending with a letter or digit'),
    vms.some((v) => v.metadata.name === newName) && t('A VM named {name} already exists', { name: newName }),
    oldMac && !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac) && t('MAC address looks wrong (aa:bb:cc:dd:ee:ff)'),
    oldIp && !/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(ip) && t('IP must be in CIDR form, e.g. 10.20.0.13/24'),
  ].filter(Boolean) as string[];

  const patches = () => {
    const p: object[] = [{ op: 'add', path: '/spec/runStrategy', value: start ? 'Always' : 'Halted' }];
    if (vm?.spec?.running !== undefined) p.push({ op: 'remove', path: '/spec/running' });
    if (oldMac) p.push({ op: 'add', path: `/spec/template/spec/domain/devices/interfaces/${macIdx}/macAddress`, value: mac });
    if (nd && (oldMac || oldIp)) {
      let text = nd.text;
      if (oldMac) text = text.replace(new RegExp(oldMac, 'gi'), mac); // hex and colons: nothing to escape
      if (oldIp) text = text.split(oldIp).join(ip);
      p.push({ op: 'replace', path: `/spec/template/spec/volumes/${nd.i}/cloudInitNoCloud/networkData`, value: text });
    }
    return p.map(encodePatch);
  };

  const target = mode === 'same' ? src : newName;
  const manifest = {
    apiVersion: `${GROUP}/${version}`,
    kind: 'VirtualMachineRestore',
    metadata: { name: `${target}-restore-${stamp()}`.slice(0, 63).replace(/-+$/, ''), namespace: ns },
    spec: {
      target: { apiGroup: 'kubevirt.io', kind: 'VirtualMachine', name: target },
      virtualMachineSnapshotName: snap.metadata.name,
      ...(mode === 'same' && running ? { targetReadinessPolicy: 'StopTarget' } : {}),
      ...(mode === 'new' ? { volumeRestorePolicy: 'RandomizeNames', patches: patches() } : {}),
    },
  };

  const restore = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      await k8s(ctx, `/apis/${GROUP}/${version}/namespaces/${ns}/virtualmachinerestores`, { method: 'POST', body: JSON.stringify(manifest) });
      onClose();
      if (mode === 'new') location.hash = vmHref(newName);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const [showYaml, setShowYaml] = useState(false);
  return (
    <Dialog
      title={t('Restore snapshot')}
      onClose={onClose}
      wide
      foot={
        <>
          <button className="btn" onClick={onClose}>{t('Cancel')}</button>
          <span className="spacer" />
          <button className={`btn ${mode === 'same' ? 'btn-danger solid' : 'btn-primary'}`} disabled={busy || problems.length > 0} onClick={restore}>
            <IconRestore /> {busy ? t('Working…') : mode === 'same' ? t('Restore {name}', { name: src }) : t('Create {name}', { name: newName })}
          </button>
        </>
      }
    >
      <p className="snap-lead">
        {t('Snapshot')} <b>{snap.metadata.name}</b> · {vmLink(src)} · {age(snap.status?.creationTime ?? snap.metadata.creationTimestamp)}
      </p>
      <div className="snap-modes">
        <label className={`check ${!vm ? 'disabled' : ''}`}>
          <input type="radio" name="mode" checked={mode === 'same'} disabled={!vm} onChange={() => setMode('same')} />
          <span>
            {t('Restore {name} in place', { name: src })}
            <small>
              {!vm
                ? t('The VM no longer exists.')
                : t('Its disks and spec go back to the snapshot: everything written since is lost.')}
              {vm && running && <> {t('It is running: KubeVirt stops it first, and it stays stopped afterwards.')}</>}
            </small>
          </span>
        </label>
        <label className="check">
          <input type="radio" name="mode" checked={mode === 'new'} onChange={() => setMode('new')} />
          <span>
            {t('Restore into a new VM')}
            <small>{t('A copy with its own disks; the original VM is not touched.')}</small>
          </span>
        </label>
      </div>
      {mode === 'new' && (
        <div className="form-grid snap-new">
          <Field label={t('New VM name')}>
            <input value={newName} onChange={(e) => setNewName(e.target.value)} />
          </Field>
          {oldMac && (
            <Field label={t('MAC address')} hint={t('Was {v}', { v: oldMac })}>
              <input value={mac} onChange={(e) => setMac(e.target.value)} className="mono" />
            </Field>
          )}
          {oldIp && (
            <Field label={t('IP address / prefix')} hint={t('Was {v} (rewritten in the cloud-init network config)', { v: oldIp })}>
              <input value={ip} onChange={(e) => setIp(e.target.value)} className="mono" />
            </Field>
          )}
          <label className="check wide">
            <input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} />
            <span>
              {t('Start it once restored')}
              <small>{t('Off: created stopped, so you can check it first')}</small>
            </span>
          </label>
        </div>
      )}
      <p className="dv-yaml-toggle">
        <button className="linkish" onClick={() => setShowYaml(!showYaml)}>{showYaml ? t('Hide YAML') : t('Show YAML')}</button>
      </p>
      {showYaml && <pre className="code inline">{stringify(manifest)}</pre>}
      {problems.length > 0 && <ul className="problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {err && <p className="err">{err}</p>}
    </Dialog>
  );
}

export function ConfirmDelete({ what, name, busy, onOk, onCancel }: { what: string; name: string; busy: boolean; onOk: () => void; onCancel: () => void }) {
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{what}</h2>
          <button className="icon-btn" onClick={onCancel} aria-label={t('Close')}><IconX /></button>
        </div>
        <p className="dialog-body">{t('Delete {n}? This cannot be undone.', { n: name })}</p>
        <div className="dialog-foot">
          <span className="spacer" />
          <button className="btn" onClick={onCancel}>{t('Cancel')}</button>
          <button className="btn btn-danger solid" disabled={busy} onClick={onOk} autoFocus>{busy ? t('Working…') : t('Delete')}</button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- tables ---------------- */

/** Snapshot rows with their Restore / Delete actions. Used by the Snapshots page and the VM detail page. */
export function SnapshotTable({ ctx, ns, version, snaps, vms, vmis, showVm, onError }: {
  ctx: string; ns: string; version: string; snaps: VMSnap[]; vms: VM[]; vmis: VMI[]; showVm?: boolean; onError: (m?: string) => void;
}) {
  const [restoring, setRestoring] = useState<VMSnap>();
  const [deleting, setDeleting] = useState<VMSnap>();
  const [busy, setBusy] = useState(false);
  const sorted = [...snaps].sort((a, b) => (b.metadata.creationTimestamp ?? '').localeCompare(a.metadata.creationTimestamp ?? ''));
  const cols = showVm ? 7 : 6;

  const remove = async (s: VMSnap) => {
    setBusy(true);
    try {
      await k8s(ctx, `/apis/${GROUP}/${version}/namespaces/${ns}/virtualmachinesnapshots/${encodeURIComponent(s.metadata.name)}`, { method: 'DELETE' });
      onError(undefined);
    } catch (e: any) {
      onError(`${t('Delete')} ${s.metadata.name}: ${e.message}`);
    } finally {
      setBusy(false);
      setDeleting(undefined);
    }
  };

  return (
    <>
      <table className="mini">
        <thead>
          <tr>
            <th>{t('Name')}</th>
            {showVm && <th>VM</th>}
            <th>{t('Status')}</th>
            <th>{t('Consistency')}</th>
            <th>{t('Volumes')}</th>
            <th>{t('Taken')}</th>
            <th className="col-actions" />
          </tr>
        </thead>
        <tbody>
          {sorted.map((s) => {
            const st = s.status ?? {};
            const ready = st.readyToUse === true;
            const excluded = st.snapshotVolumes?.excludedVolumes ?? [];
            return (
              <tr key={s.metadata.uid}>
                <td><span className="name"><IconCamera /><span className="truncate">{s.metadata.name}</span></span></td>
                {showVm && <td>{s.spec?.source.name && vmLink(s.spec.source.name)}</td>}
                <td>
                  <span className={`pill ${phaseTone(st.phase)}`}>{st.phase ?? '—'}</span>
                  {st.error?.message && <div className="err sub wrap snap-err">{st.error.message}</div>}
                </td>
                <td className="muted">{consistency(s)}</td>
                <td>
                  {(st.snapshotVolumes?.includedVolumes ?? []).join(', ')}
                  {excluded.length > 0 && <span className="muted" title={t('Not snapshotted: {list}', { list: excluded.join(', ') })}> (+{excluded.length} {t('skipped')})</span>}
                </td>
                <td className="muted" title={st.creationTime}>{t('{age} ago', { age: age(st.creationTime ?? s.metadata.creationTimestamp) })}</td>
                <td className="col-actions">
                  <button className="btn btn-sm" disabled={!ready || busy} title={ready ? undefined : t('Not ready to use')} onClick={() => setRestoring(s)}>
                    <IconRestore /> {t('Restore')}
                  </button>
                  <button className="icon-btn danger" title={t('Delete')} disabled={busy} onClick={() => setDeleting(s)}><IconTrash /></button>
                </td>
              </tr>
            );
          })}
          {!sorted.length && <tr><td colSpan={cols} className="muted">{t('No snapshots yet.')}</td></tr>}
        </tbody>
      </table>
      {restoring && (
        <RestoreDialog
          ctx={ctx}
          ns={ns}
          version={version}
          snap={restoring}
          vms={vms}
          running={vmis.some((i) => i.metadata.name === restoring.spec?.source.name)}
          onClose={() => setRestoring(undefined)}
        />
      )}
      {deleting && (
        <ConfirmDelete what={t('Delete snapshot')} name={deleting.metadata.name} busy={busy} onOk={() => remove(deleting)} onCancel={() => setDeleting(undefined)} />
      )}
    </>
  );
}

function RestoreTable({ ctx, ns, version, restores, onError }: { ctx: string; ns: string; version: string; restores: VMRestore[]; onError: (m?: string) => void }) {
  const [deleting, setDeleting] = useState<VMRestore>();
  const [busy, setBusy] = useState(false);
  const sorted = [...restores].sort((a, b) => (b.metadata.creationTimestamp ?? '').localeCompare(a.metadata.creationTimestamp ?? ''));

  const remove = async (r: VMRestore) => {
    setBusy(true);
    try {
      await k8s(ctx, `/apis/${GROUP}/${version}/namespaces/${ns}/virtualmachinerestores/${encodeURIComponent(r.metadata.name)}`, { method: 'DELETE' });
      onError(undefined);
    } catch (e: any) {
      onError(`${t('Delete')} ${r.metadata.name}: ${e.message}`);
    } finally {
      setBusy(false);
      setDeleting(undefined);
    }
  };

  return (
    <>
      <table className="mini">
        <thead>
          <tr><th>{t('Name')}</th><th>VM</th><th>{t('Snapshot')}</th><th>{t('Status')}</th><th>{t('Message')}</th><th>{t('Age')}</th><th className="col-actions" /></tr>
        </thead>
        <tbody>
          {sorted.map((r) => {
            const st = r.status ?? {};
            // While it works, Ready=False carries the reason (waiting for the VM to stop, restoring volumes…).
            const c = st.conditions?.find((x) => x.type === 'Ready' && x.status !== 'True') ?? st.conditions?.find((x) => x.type === 'Failure' && x.status === 'True');
            const failed = st.conditions?.some((x) => x.type === 'Failure' && x.status === 'True');
            return (
              <tr key={r.metadata.uid}>
                <td>{r.metadata.name}</td>
                <td>{vmLink(r.spec?.target.name ?? '')}</td>
                <td className="muted">{r.spec?.virtualMachineSnapshotName}</td>
                <td>
                  <span className={`pill ${st.complete ? 'live' : failed ? 'down' : 'warn'}`}>
                    {st.complete ? t('Complete') : failed ? t('Failed') : t('In progress')}
                  </span>
                </td>
                <td className="wrap muted">{st.complete ? '' : c?.message ?? c?.reason}</td>
                <td className="muted">{age(st.restoreTime ?? r.metadata.creationTimestamp)}</td>
                <td className="col-actions">
                  <button className="icon-btn danger" title={t('Delete record')} disabled={busy} onClick={() => setDeleting(r)}><IconTrash /></button>
                </td>
              </tr>
            );
          })}
          {!sorted.length && <tr><td colSpan={7} className="muted">{t('No restores yet.')}</td></tr>}
        </tbody>
      </table>
      {deleting && (
        <ConfirmDelete what={t('Delete restore record')} name={deleting.metadata.name} busy={busy} onOk={() => remove(deleting)} onCancel={() => setDeleting(undefined)} />
      )}
    </>
  );
}

/* ---------------- page ---------------- */

export function SnapshotsView({ ctx, ns, version, missing, snaps, snapsError, restores, vms, vmis, onTake }: {
  ctx: string;
  ns: string;
  version?: string;
  missing: boolean;
  snaps?: VMSnap[];
  snapsError?: Error | null;
  restores?: VMRestore[];
  vms: VM[];
  vmis: VMI[];
  onTake: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [err, setErr] = useState<string>();
  const q = filter.toLowerCase();
  const shown = (snaps ?? []).filter((s) => s.metadata.name.toLowerCase().includes(q) || (s.spec?.source.name ?? '').toLowerCase().includes(q));
  const shownRestores = (restores ?? []).filter((r) => r.metadata.name.toLowerCase().includes(q) || (r.spec?.target.name ?? '').toLowerCase().includes(q));

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title"><h1>{t('Snapshots')}</h1><HelpLink topic="snapshots" /></div>
        <div className="toolbar">
          <label className="search small">
            <IconSearch />
            <input placeholder={t('Filter by snapshot or VM')} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
          <button className="btn btn-primary" disabled={!version || !vms.length} onClick={onTake}><IconPlus /> {t('Take snapshot')}</button>
        </div>
      </div>
      {err && (
        <div className="errbar">
          <span>{err}</span>
          <button className="icon-btn" onClick={() => setErr(undefined)} aria-label={t('Dismiss')}><IconX /></button>
        </div>
      )}
      {missing ? (
        <div className="state"><IconCamera width={28} height={28} /><p>{t('The KubeVirt snapshot API (snapshot.kubevirt.io) is not available on this cluster.')}</p></div>
      ) : !version || (!snaps && !snapsError) ? (
        <div className="state"><p>{t('Loading…')}</p></div>
      ) : (
        <div className="detail">
          <Card title={t('Snapshots')} full extra={<span className="muted sub">{t('{n} total', { n: shown.length })}</span>}>
            {snapsError ? (
              <p className="err">{snapsError.message}</p>
            ) : (
              <SnapshotTable ctx={ctx} ns={ns} version={version} snaps={shown} vms={vms} vmis={vmis} showVm onError={setErr} />
            )}
          </Card>
          <Card title={t('Restores')} full extra={<span className="muted sub">{t('history of restore operations')}</span>}>
            <RestoreTable ctx={ctx} ns={ns} version={version} restores={shownRestores} onError={setErr} />
          </Card>
        </div>
      )}
    </div>
  );
}
