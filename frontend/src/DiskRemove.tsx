// "Remove disk" dialog of the VM page: takes a disk out of the VM (its disks entry, its volume and, for a disk the VM
// made itself, its dataVolumeTemplates entry: KubeVirt refuses a template no volume uses), with a JSON patch guarded
// by the resourceVersion. KubeVirt applies it at the next start; the dialog can restart the VM right away.
// The disk's data is kept by default: a DataVolume the VM made is then released (its ownerReference to the VM goes),
// or it would be deleted with the VM. Or the DataVolume / PVC is deleted; Kubernetes waits until no pod uses it.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { IconTrash, IconX } from './Icons';
import { k8s, R, useCan } from './k8s';
import { t } from './i18n';
import { Pod, PVC, pvcUsers } from './Storage';
import { HelpLink } from './ui';
import { bytes, fmtBytes, VM } from './vm';

const PVCS = { version: 'v1', plural: 'persistentvolumeclaims', namespaced: true };

/** The icon button that opens the dialog, shown only to accounts allowed to change the VM. */
export function RemoveButton({ ctx, vm, onClick }: { ctx: string; vm: VM; onClick: () => void }) {
  const can = useCan(ctx, vm.metadata.namespace!, 'patch', R.vms, vm.metadata.name);
  if (!can) return null;
  return <button className="icon-btn danger" title={t('Remove disk')} onClick={onClick}><IconTrash /></button>;
}

export function RemoveDisk({ ctx, vm, vms, disk, running, onClose, onError }: {
  ctx: string;
  vm: VM;
  vms: VM[];
  disk: string; // the disk's name in the VM
  running: boolean;
  onClose: () => void;
  onError: (msg?: string) => void;
}) {
  const qc = useQueryClient();
  const ns = vm.metadata.namespace!;
  const name = vm.metadata.name;
  const spec = vm.spec?.template?.spec ?? {};
  const disks: any[] = spec.domain?.devices?.disks ?? [];
  const vols: any[] = spec.volumes ?? [];
  const di = disks.findIndex((d) => d.name === disk);
  const vi = vols.findIndex((v) => v.name === disk);
  const vol = vols[vi] ?? {};
  const dvName: string | undefined = vol.dataVolume?.name;
  const ti = dvName ? (vm.spec?.dataVolumeTemplates ?? []).findIndex((d: any) => d.metadata?.name === dvName) : -1;
  const claim: string | undefined = vol.persistentVolumeClaim?.claimName ?? dvName;
  // KubeVirt boots from the lowest bootOrder, or from the first disk when no disk sets one.
  const boots = disks.some((d) => d.bootOrder) ? disks[di]?.bootOrder === Math.min(...disks.filter((d) => d.bootOrder).map((d) => d.bootOrder)) : di === 0;

  const pvcQ = useQuery({
    queryKey: ['pvc', ctx, ns, claim],
    enabled: !!claim,
    retry: false,
    queryFn: () => k8s<PVC>(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims/${encodeURIComponent(claim!)}`),
  });
  const podQ = useQuery({
    queryKey: ['storage-pods', ctx, ns],
    enabled: !!claim,
    retry: false,
    queryFn: () => k8s<{ items: Pod[] }>(ctx, `/api/v1/namespaces/${ns}/pods`).then((l) => l.items ?? []),
  });
  const pvc = pvcQ.data;
  // The DataVolume behind the disk: the volume names it, or it owns the PVC.
  const dv = dvName ?? pvc?.metadata.ownerReferences?.find((o) => o.kind === 'DataVolume')?.name;
  const users = pvc ? pvcUsers(pvc, vms.filter((v) => v.metadata.name !== name), podQ.data ?? []) : { vms: [], pods: [] };
  const shared = users.vms.length + users.pods.length > 0;
  const canDelete = useCan(ctx, ns, 'delete', dv ? R.dvs : PVCS, (dv ?? claim) || '-', undefined, !!claim);

  const [del, setDel] = useState(false);
  const [restart, setRestart] = useState(running);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<string>();

  const remove = async () => {
    setBusy(true);
    setErr(undefined);
    const base = `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}`;
    try {
      const patch: object[] = [{ op: 'test', path: '/metadata/resourceVersion', value: vm.metadata.resourceVersion }];
      if (di >= 0) patch.push({ op: 'remove', path: `/spec/template/spec/domain/devices/disks/${di}` });
      if (vi >= 0) patch.push({ op: 'remove', path: `/spec/template/spec/volumes/${vi}` });
      if (ti >= 0) patch.push({ op: 'remove', path: `/spec/dataVolumeTemplates/${ti}` });
      try {
        await k8s(ctx, base, { method: 'PATCH', headers: { 'Content-Type': 'application/json-patch+json' }, body: JSON.stringify(patch) });
      } catch (e: any) {
        throw /test|resourceVersion/i.test(e.message) ? new Error(t('The VM changed meanwhile: close and try again.')) : e;
      }
      const notes: string[] = [];
      if (del && claim) {
        const path = dv
          ? `/apis/cdi.kubevirt.io/v1beta1/namespaces/${ns}/datavolumes/${encodeURIComponent(dv)}`
          : `/api/v1/namespaces/${ns}/persistentvolumeclaims/${encodeURIComponent(claim)}`;
        try {
          await k8s(ctx, path, { method: 'DELETE' });
          notes.push(running ? t('{name} is deleted once the VM no longer uses it.', { name: dv ?? claim }) : t('{name} deleted.', { name: dv ?? claim }));
        } catch (e: any) {
          notes.push(t('The disk is out of the VM, but deleting {name} failed: {err}', { name: dv ?? claim, err: e.message }));
        }
      } else if (ti >= 0 && dv) {
        // Made by the VM: release it, or Kubernetes deletes it with the VM.
        const dvPath = `/apis/cdi.kubevirt.io/v1beta1/namespaces/${ns}/datavolumes/${encodeURIComponent(dv)}`;
        try {
          const cur = await k8s<{ metadata: { ownerReferences?: { kind: string; name: string }[] } }>(ctx, dvPath);
          const refs = cur.metadata.ownerReferences ?? [];
          const keep = refs.filter((o) => !(o.kind === 'VirtualMachine' && o.name === name));
          if (keep.length !== refs.length)
            await k8s(ctx, dvPath, { method: 'PATCH', headers: { 'Content-Type': 'application/merge-patch+json' }, body: JSON.stringify({ metadata: { ownerReferences: keep.length ? keep : null } }) });
          notes.push(t('DataVolume {name} kept: the Storage page lists it, and Add disk… attaches it again.', { name: dv }));
        } catch (e: any) {
          notes.push(t('The disk is out of the VM, but DataVolume {name} still belongs to it and will be deleted with the VM: {err}', { name: dv, err: e.message }));
        }
      } else if (claim) {
        notes.push(t('{name} kept: the Storage page lists it, and Add disk… attaches it again.', { name: dv ?? claim }));
      }
      if (running && restart) {
        try {
          await k8s(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}/restart`, { method: 'PUT', body: '{}' });
        } catch (e: any) {
          notes.push(t('Restarting failed: {err}. Use Restart on the VM page.', { err: e.message }));
        }
      }
      qc.invalidateQueries({ queryKey: ['storage-pvcs', ctx, ns] });
      onError(undefined);
      setDone(notes.join(' '));
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const what = dv ? `DataVolume ${dv}` : claim ? `PVC ${claim}` : undefined;
  const size = fmtBytes(bytes(pvc?.status?.capacity?.storage ?? pvc?.spec?.resources?.requests?.storage));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="dialog wide-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{t('Remove disk {name}', { name: disk })}</h2>
          <HelpLink topic="remove-disk" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        {done !== undefined ? (
          <>
            <div className="dialog-body">
              <p>
                {running && restart ? t('Disk {name} removed; {vm} restarts without it.', { name: disk, vm: name })
                  : running ? t('Disk {name} removed: {vm} still has it until its next restart.', { name: disk, vm: name })
                  : t('Disk {name} removed from {vm}.', { name: disk, vm: name })}
              </p>
              {done && <p className="muted">{done}</p>}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn btn-primary" onClick={onClose}>{t('Close')}</button>
            </div>
          </>
        ) : (
          <>
            <div className="dialog-body">
              {what && <p>{what}{size ? ` · ${size}` : ''}</p>}
              {boots && <p className="callout warn">{t('The VM boots from this disk: without it, it won\'t start (unless another disk is bootable).')}</p>}
              {vol.cloudInitNoCloud || vol.cloudInitConfigDrive ? <p className="callout warn">{t('This is the cloud-init disk: the guest stops getting its user, SSH keys and network settings from it.')}</p> : null}
              {claim && (
                <div className="snap-modes">
                  <label className="check">
                    <input type="radio" name="keep" checked={!del} onChange={() => setDel(false)} />
                    <span>{t('Keep the disk')}<small>{t('Its data stays: the Storage page lists it, and Add disk… attaches it again, to this VM or another.')}</small></span>
                  </label>
                  <label className={`check ${shared || canDelete === false ? 'disabled' : ''}`}>
                    <input type="radio" name="keep" checked={del} disabled={shared || canDelete === false} onChange={() => setDel(true)} />
                    <span>
                      {t('Delete the disk and its data')}
                      <small>
                        {shared ? t('Also used by {list}: it can only be kept.', { list: [...users.vms.map((v) => v.metadata.name), ...users.pods.map((p) => `pod ${p.metadata.name}`)].join(', ') })
                          : canDelete === false ? t('Your account may not delete it.')
                          : t('{name} is deleted; this can\'t be undone.', { name: what! })}
                      </small>
                    </span>
                  </label>
                </div>
              )}
              <p className="muted sub">
                {running ? t('KubeVirt applies it at the next start.') : t('The VM starts without it next time.')}
                {running && !restart && ` ${t('Until then the VM page shows what waits for a restart.')}`}
              </p>
              {running && (
                <label className="check">
                  <input type="checkbox" checked={restart} onChange={(e) => setRestart(e.target.checked)} />
                  <span>{t('Restart {n} now', { n: name })}<small>{t('The guest is shut down cleanly first')}</small></span>
                </label>
              )}
              {err && <p className="err">{err}</p>}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn" onClick={onClose}>{t('Cancel')}</button>
              <button className={`btn ${del ? 'btn-danger' : 'btn-primary'}`} disabled={busy || di < 0 || (!!claim && pvcQ.isLoading)} onClick={remove}>
                {busy ? t('Working…') : del ? t('Remove and delete') : running && restart ? t('Remove and restart') : t('Remove')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
