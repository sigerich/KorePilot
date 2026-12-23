// "Add disk" dialog of the VM page: a new blank disk (a PVC created for it) or a free PVC of the namespace, added to
// the VM's disks and volumes with a JSON patch (guarded by the resourceVersion, so a concurrent change isn't lost).
// KubeVirt attaches it at the next start; the dialog can restart the VM right away. Live hotplug isn't used: it
// needs a SCSI bus, and KubeVirt 1.9 loops creating and deleting attachment pods in namespaces whose default
// ServiceAccount doesn't mount its token (the RKE2 CIS profile sets that everywhere).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { IconX } from './Icons';
import { k8s, KObj } from './k8s';
import { t } from './i18n';
import { isCdiHelper, Pod, PVC, pvcUsers } from './Storage';
import { CopyButton, Field, HelpLink } from './ui';
import { bytes, fmtBytes, VM } from './vm';

const NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
type Bus = '' | 'virtio' | 'sata' | 'scsi';

export function AddDisk({ ctx, vm, vms, running, onClose, onError }: {
  ctx: string;
  vm: VM;
  vms: VM[];
  running: boolean;
  onClose: () => void;
  onError: (msg?: string) => void;
}) {
  const qc = useQueryClient();
  const ns = vm.metadata.namespace!;
  const name = vm.metadata.name;
  const tpl = vm.spec?.template?.spec ?? {};
  const disks: any[] = tpl.domain?.devices?.disks ?? [];
  const vols: any[] = tpl.volumes ?? [];
  const taken = new Set([...disks, ...vols].map((d) => d.name as string));
  const firstFree = () => {
    for (let i = 1; ; i++) if (!taken.has(`disk${i}`)) return `disk${i}`;
  };

  const pvcQ = useQuery({
    queryKey: ['storage-pvcs', ctx, ns],
    queryFn: () => k8s<{ items: PVC[] }>(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims`).then((l) => l.items ?? []),
    retry: false,
    refetchOnMount: 'always',
  });
  const podQ = useQuery({
    queryKey: ['storage-pods', ctx, ns],
    queryFn: () => k8s<{ items: Pod[] }>(ctx, `/api/v1/namespaces/${ns}/pods`).then((l) => l.items ?? []),
    retry: false,
    refetchOnMount: 'always',
  });
  const scQ = useQuery({
    queryKey: ['storageclasses', ctx],
    queryFn: () => k8s<{ items: KObj[] }>(ctx, '/apis/storage.k8s.io/v1/storageclasses'),
    retry: false,
    refetchOnMount: 'always',
  });
  // PVCs no VM and no pod uses (CDI's short-lived helpers aside): the ones that can become this VM's disk.
  const free = useMemo(() => (pvcQ.data ?? []).filter((p) => {
    if (isCdiHelper(p) || p.metadata.deletionTimestamp) return false;
    const u = pvcUsers(p, vms, podQ.data ?? []);
    return !u.vms.length && !u.pods.length;
  }), [pvcQ.data, podQ.data, vms]);
  const names = new Set((pvcQ.data ?? []).map((p) => p.metadata.name));

  const [mode, setMode] = useState<'new' | 'pvc'>('new');
  const [disk, setDisk] = useState(firstFree);
  const [gi, setGi] = useState('10');
  const [sc, setSc] = useState('');
  const [volumeMode, setVolumeMode] = useState<'Block' | 'Filesystem'>('Block');
  const [claim, setClaim] = useState('');
  // With an OS profile, the bus may come from it (Windows: sata); without one, virtio.
  const [bus, setBus] = useState<Bus>(vm.spec?.preference ? '' : 'virtio');
  const [restart, setRestart] = useState(running);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<{ serial: string; blank: boolean; restartErr?: string }>();

  const pvcName = `${name}-${disk}`;
  const picked = free.find((p) => p.metadata.name === claim);
  const size = Number(gi);
  const problem =
    !NAME_RE.test(disk) || disk.length > 63 ? t('Disk name: lowercase letters, digits and dashes.')
    : taken.has(disk) ? t('The VM already has a disk or volume named {name}.', { name: disk })
    : mode === 'new' && pvcName.length > 63 ? t('PVC name {name} is longer than 63 characters.', { name: pvcName })
    : mode === 'new' && names.has(pvcName) ? t('PVC {name} already exists: pick it under "Existing PVC" or choose another disk name.', { name: pvcName })
    : mode === 'new' && !(Number.isInteger(size) && size >= 1 && size <= 1024 * 1024) ? t('Size: a whole number of GiB, from 1.')
    : mode === 'pvc' && !picked ? t('Pick a PVC.')
    : undefined;
  // Shown in the guest under /dev/disk/by-id; virtio-blk keeps 20 characters.
  const serial = disk.slice(0, 20);

  const add = async () => {
    setBusy(true);
    setErr(undefined);
    const base = `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}`;
    let created: string | undefined;
    try {
      let volume: any;
      if (mode === 'new') {
        await k8s(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims`, {
          method: 'POST',
          body: JSON.stringify({
            apiVersion: 'v1',
            kind: 'PersistentVolumeClaim',
            metadata: { name: pvcName, namespace: ns },
            spec: { accessModes: ['ReadWriteOnce'], volumeMode, ...(sc ? { storageClassName: sc } : {}), resources: { requests: { storage: `${size}Gi` } } },
          }),
        });
        created = pvcName;
        volume = { name: disk, persistentVolumeClaim: { claimName: pvcName } };
      } else {
        // A DataVolume's PVC is named by its DataVolume: refer to that, so KubeVirt waits for an import in progress.
        const dv = picked!.metadata.ownerReferences?.find((o) => o.kind === 'DataVolume');
        volume = dv ? { name: disk, dataVolume: { name: dv.name } } : { name: disk, persistentVolumeClaim: { claimName: claim } };
      }
      const d = { name: disk, serial, disk: bus ? { bus } : {} };
      const dev = '/spec/template/spec/domain/devices';
      const patch = [
        { op: 'test', path: '/metadata/resourceVersion', value: vm.metadata.resourceVersion },
        tpl.domain?.devices ? (tpl.domain.devices.disks ? { op: 'add', path: `${dev}/disks/-`, value: d } : { op: 'add', path: `${dev}/disks`, value: [d] })
          : { op: 'add', path: dev, value: { disks: [d] } },
        tpl.volumes ? { op: 'add', path: '/spec/template/spec/volumes/-', value: volume } : { op: 'add', path: '/spec/template/spec/volumes', value: [volume] },
      ];
      try {
        await k8s(ctx, base, { method: 'PATCH', headers: { 'Content-Type': 'application/json-patch+json' }, body: JSON.stringify(patch) });
      } catch (e: any) {
        // The VM wasn't changed: don't leave the new PVC behind.
        if (created) await k8s(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims/${encodeURIComponent(created)}`, { method: 'DELETE' }).catch(() => undefined);
        created = undefined;
        throw /test|resourceVersion/i.test(e.message) ? new Error(t('The VM changed meanwhile: close and try again.')) : e;
      }
      let restartErr: string | undefined;
      if (running && restart) {
        try {
          await k8s(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}/restart`, { method: 'PUT', body: '{}' });
        } catch (e: any) {
          restartErr = t('Restarting failed: {err}. Use Restart on the VM page.', { err: e.message });
        }
      }
      qc.invalidateQueries({ queryKey: ['storage-pvcs', ctx, ns] });
      onError(undefined);
      setDone({ serial, blank: mode === 'new', restartErr });
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const byId = bus === 'virtio' || bus === '' ? `/dev/disk/by-id/virtio-${done?.serial ?? serial}` : undefined;
  const linux = [
    byId ? `D=${byId}` : `lsblk -o NAME,SIZE,SERIAL     # ${t('the disk with serial {s}', { s: done?.serial ?? serial })}`,
    ...(byId ? [] : ['D=/dev/sdX']),
    'sudo mkfs.ext4 $D',
    `sudo mkdir -p /mnt/${disk}`,
    `echo "$D /mnt/${disk} ext4 nofail 0 2" | sudo tee -a /etc/fstab`,
    `sudo mount /mnt/${disk}`,
  ].join('\n');

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="dialog wide-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{t('Add disk')}</h2>
          <HelpLink topic="add-disk" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        {done ? (
          <>
            <div className="dialog-body">
              <p>
                {running && restart ? t('Disk {name} added; {vm} restarts with it.', { name: disk, vm: name })
                  : running ? t('Disk {name} added: {vm} gets it at its next restart.', { name: disk, vm: name })
                  : t('Disk {name} added: {vm} gets it at its next start.', { name: disk, vm: name })}
              </p>
              {done.restartErr && <p className="err">{done.restartErr}</p>}
              {done.blank && (
                <>
                  <p>{t('A new disk is empty. In a Linux guest, format and mount it:')}</p>
                  <div className="code-row"><pre className="mono">{linux}</pre><CopyButton text={linux} /></div>
                  <p className="muted sub">{t('Windows: Disk Management, initialize the new disk, then create a volume.')}</p>
                </>
              )}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn btn-primary" onClick={onClose}>{t('Close')}</button>
            </div>
          </>
        ) : (
          <>
            <div className="dialog-body">
              <div className="seg add-disk-mode" role="tablist">
                <button className={mode === 'new' ? 'active' : ''} onClick={() => setMode('new')}>{t('New blank disk')}</button>
                <button className={mode === 'pvc' ? 'active' : ''} onClick={() => setMode('pvc')}>{t('Existing PVC')}</button>
              </div>
              <div className="form-grid">
                <Field label={t('Disk name')} hint={mode === 'new' ? t('PVC {name}', { name: pvcName }) : t('Its name in the VM; the guest sees it as serial {s}', { s: serial })}>
                  <input value={disk} onChange={(e) => setDisk(e.target.value.trim())} spellCheck={false} />
                </Field>
                <Field label={t('Bus')} hint={bus === '' ? t('From the OS profile (virtio unless it says otherwise)') : bus === 'virtio' ? t('Fastest; the guest needs virtio drivers (Linux has them)') : undefined}>
                  <select value={bus} onChange={(e) => setBus(e.target.value as Bus)}>
                    {vm.spec?.preference && <option value="">{t('Profile default')}</option>}
                    <option value="virtio">virtio</option>
                    <option value="sata">sata</option>
                    <option value="scsi">scsi</option>
                  </select>
                </Field>
                {mode === 'new' ? (
                  <>
                    <Field label={t('Size (GiB)')}>
                      <input type="number" min={1} step={1} value={gi} onChange={(e) => setGi(e.target.value)} />
                    </Field>
                    <Field label={t('Storage class')}>
                      <select value={sc} onChange={(e) => setSc(e.target.value)}>
                        <option value="">{t('Cluster default')}</option>
                        {(scQ.data?.items ?? []).map((s) => <option key={s.metadata.name} value={s.metadata.name}>{s.metadata.name}</option>)}
                      </select>
                    </Field>
                    <Field label={t('Volume mode')} hint={volumeMode === 'Block' ? t('A raw device: the fastest for VMs') : t('A disk image file on a filesystem')}>
                      <select value={volumeMode} onChange={(e) => setVolumeMode(e.target.value as 'Block' | 'Filesystem')}>
                        <option value="Block">Block</option>
                        <option value="Filesystem">Filesystem</option>
                      </select>
                    </Field>
                  </>
                ) : (
                  <Field label="PVC" wide hint={pvcQ.isSuccess && !free.length ? t('No free PVC in {ns}: every one is used by a VM or a pod.', { ns }) : t('PVCs no VM or pod uses')}>
                    <select value={claim} onChange={(e) => setClaim(e.target.value)}>
                      <option value="">{pvcQ.isLoading ? t('Loading…') : '—'}</option>
                      {free.map((p) => (
                        <option key={p.metadata.name} value={p.metadata.name}>
                          {p.metadata.name} · {fmtBytes(bytes(p.status?.capacity?.storage ?? p.spec?.resources?.requests?.storage)) ?? '—'} · {p.spec?.volumeMode ?? 'Filesystem'}
                          {p.metadata.ownerReferences?.some((o) => o.kind === 'DataVolume') ? ' · DataVolume' : ''}
                        </option>
                      ))}
                    </select>
                  </Field>
                )}
              </div>
              {mode === 'pvc' && picked?.metadata.ownerReferences?.some((o) => o.kind === 'DataVolume') && (
                <p className="callout warn">{t('The guest writes to this disk. If it is an image other VMs are cloned from, clone it instead (Storage page).')}</p>
              )}
              <p className="muted sub">
                {running ? t('KubeVirt attaches it at the next start.') : t('KubeVirt attaches it when the VM starts.')}
                {running && !restart && ` ${t('Until then the VM page shows what waits for a restart.')}`}
              </p>
              {running && (
                <label className="check">
                  <input type="checkbox" checked={restart} onChange={(e) => setRestart(e.target.checked)} />
                  <span>{t('Restart {n} now', { n: name })}<small>{t('The guest is shut down cleanly first')}</small></span>
                </label>
              )}
              {problem && (disk || mode === 'pvc') && <p className="err">{problem}</p>}
              {err && <p className="err">{err}</p>}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn" onClick={onClose}>{t('Cancel')}</button>
              <button className="btn btn-primary" disabled={busy || !!problem} onClick={add}>
                {busy ? t('Working…') : running && restart ? t('Add and restart') : t('Add')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
