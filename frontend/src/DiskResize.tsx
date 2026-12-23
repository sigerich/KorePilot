// "Grow disk" dialog: increases the size of the PVC behind a VM disk (a merge patch of spec.resources.requests.storage,
// like `kubectl patch pvc`). Volumes only grow, never shrink. The StorageClass must allow expansion; the CSI driver
// grows the volume, and a running VM sees a Block volume grow within seconds (KubeVirt resizes the virtual disk). The
// guest then has to extend its partition and filesystem: the dialog ends with the commands, for the disk's device.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { IconGrow, IconX } from './Icons';
import { k8s, useCan } from './k8s';
import { t } from './i18n';
import { CopyButton, Field, HelpLink } from './ui';
import { bytes, fmtBytes } from './vm';

const PVCS = { version: 'v1', plural: 'persistentvolumeclaims', namespaced: true };
type PVCObj = {
  metadata: { name: string };
  spec?: { storageClassName?: string; volumeMode?: string; resources?: { requests?: { storage?: string } } };
  status?: { phase?: string; capacity?: { storage?: string }; conditions?: { type: string; status: string; message?: string }[] };
};
const GI = 2 ** 30;

/** The icon button that opens the dialog, shown only to accounts allowed to patch the PVC. */
export function GrowButton({ ctx, ns, claim, onClick }: { ctx: string; ns: string; claim: string; onClick: () => void }) {
  const can = useCan(ctx, ns, 'patch', PVCS, claim);
  if (!can) return null;
  return <button className="icon-btn" title={t('Grow disk')} onClick={onClick}><IconGrow /></button>;
}

export function GrowDisk({ ctx, ns, claim, disk, target, running, onClose }: {
  ctx: string;
  ns: string;
  claim: string;
  disk?: string; // the VM's disk name, when opened from the VM page
  target?: string; // its device in the guest (vdb, sda…), from the running instance
  running?: boolean; // a VM using it runs
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const pvcQ = useQuery({
    queryKey: ['pvc', ctx, ns, claim],
    queryFn: () => k8s<PVCObj>(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims/${encodeURIComponent(claim)}`),
    retry: false,
  });
  const pvc = pvcQ.data;
  const sc = pvc?.spec?.storageClassName;
  // Tenant accounts may not read StorageClasses: then the API server is the one to say no.
  const scQ = useQuery({
    queryKey: ['sc', ctx, sc],
    enabled: !!sc,
    retry: false,
    queryFn: () => k8s<{ allowVolumeExpansion?: boolean }>(ctx, `/apis/storage.k8s.io/v1/storageclasses/${encodeURIComponent(sc!)}`),
  });
  const expandable = scQ.data ? !!scQ.data.allowVolumeExpansion : undefined;

  const cap = bytes(pvc?.status?.capacity?.storage);
  const req = bytes(pvc?.spec?.resources?.requests?.storage);
  const cond = pvc?.status?.conditions?.find((c) => c.status === 'True' && /Resiz/.test(c.type));
  const resizing = (cap !== undefined && req !== undefined && req > cap) || !!cond;
  const curGi = cap !== undefined ? cap / GI : undefined;
  const [size, setSize] = useState<string>();
  const shown = size ?? (curGi !== undefined ? String(Math.ceil(curGi)) : '');
  const gi = Number(shown);
  const ok = curGi !== undefined && Number.isInteger(gi) && gi > curGi && gi <= 1024 * 1024;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<string>();

  const grow = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      await k8s(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims/${encodeURIComponent(claim)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/merge-patch+json' },
        body: JSON.stringify({ spec: { resources: { requests: { storage: `${gi}Gi` } } } }),
      });
      setDone(`${gi}Gi`);
      qc.invalidateQueries({ queryKey: ['pvc', ctx, ns, claim] });
      qc.invalidateQueries({ queryKey: ['storage-pvcs', ctx, ns] });
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const block = pvc?.spec?.volumeMode === 'Block';
  const dev = target ? `/dev/${target}` : '/dev/vdX';
  const linux = [
    `# ${t('partitioned disk (e.g. root): partition 1, then its filesystem')}`,
    `sudo growpart ${dev} 1`,
    `sudo resize2fs ${dev}1     # xfs: xfs_growfs /mount/point`,
    `# ${t('filesystem on the whole disk')}`,
    `sudo resize2fs ${dev}      # xfs: xfs_growfs /mount/point`,
  ].join('\n');
  const steps = (
    <>
      <p>
        {running === undefined
          ? t('A running VM sees a larger Block volume within a few seconds; a stopped one at its next start.')
          : running
          ? block
            ? t('The running VM sees the larger disk within a few seconds.')
            : t('KubeVirt grows the disk image inside the volume: live when it can, otherwise at the next start.')
          : t('The VM sees the larger disk at its next start.')}{' '}
        {t('Then extend the partition and the filesystem inside the guest:')}
      </p>
      <ul className="grow-steps">
        <li>
          <b>Linux</b> · {t('Ubuntu and most cloud images grow their root partition by themselves at boot.')}
          <div className="code-row"><pre className="mono">{linux}</pre><CopyButton text={linux} /></div>
        </li>
        <li><b>Windows</b> · {t('Disk Management: right-click the volume, Extend Volume (or diskpart: select volume, extend).')}</li>
      </ul>
    </>
  );

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="dialog wide-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{t('Grow disk')} {disk ?? claim}</h2>
          <HelpLink topic="storage" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div className="dialog-body">
          {pvcQ.error ? (
            <p className="err">{(pvcQ.error as Error).message}</p>
          ) : !pvc ? (
            <p className="muted">{t('Loading…')}</p>
          ) : done ? (
            <>
              <p className="callout">{t('Requested: {claim} grows to {size}.', { claim, size: done })}</p>
              {steps}
            </>
          ) : (
            <>
              <p className="muted sub">
                PVC <span className="mono">{claim}</span> · {fmtBytes(cap) ?? '—'} · {sc ?? t('default')} · {pvc.spec?.volumeMode ?? 'Filesystem'}
              </p>
              {expandable === false ? (
                <p className="callout warn">{t('The storage class {sc} does not allow volume expansion.', { sc: sc! })}</p>
              ) : resizing ? (
                <p className="callout warn">
                  {t('A resize is already in progress ({from} → {to}).', { from: fmtBytes(cap) ?? '?', to: fmtBytes(req) ?? '?' })}
                  {cond?.message && ` ${cond.message}`}
                </p>
              ) : (
                <>
                  <Field label={t('New size (GiB)')} hint={curGi !== undefined ? t('Now {n}; a disk only grows', { n: fmtBytes(cap)! }) : undefined}>
                    <div className="grow-input">
                      <input type="number" min={Math.floor(curGi ?? 0) + 1} step={1} value={shown} autoFocus onChange={(e) => setSize(e.target.value)} />
                      <span className="chips">
                        {curGi !== undefined && [
                          ['+10 GiB', Math.ceil(curGi) + 10],
                          ['+50%', Math.ceil(curGi * 1.5)],
                          ['×2', Math.ceil(curGi * 2)],
                        ].map(([l, v]) => (
                          <button key={l} type="button" className="chip" onClick={() => setSize(String(v))}>{l}</button>
                        ))}
                      </span>
                    </div>
                  </Field>
                  {steps}
                </>
              )}
              {err && <p className="err">{err}</p>}
            </>
          )}
        </div>
        <div className="dialog-foot">
          <span className="spacer" />
          {done ? (
            <button className="btn btn-primary" onClick={onClose} autoFocus>{t('Close')}</button>
          ) : (
            <>
              <button className="btn" onClick={onClose}>{t('Cancel')}</button>
              <button className="btn btn-primary" disabled={busy || !ok || resizing || expandable === false} onClick={grow}>
                {busy ? t('Working…') : ok ? t('Grow to {size}', { size: `${gi} GiB` }) : t('Grow')}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
