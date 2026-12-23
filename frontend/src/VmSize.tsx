// "Change size" dialog of the VM page: swaps spec.instancetype of an existing VM, or sets the vCPUs and memory of a
// VM sized by hand (no instancetype), as a merge patch, like `kubectl patch vm --type=merge`. KubeVirt applies it
// at the next start; the dialog can restart the VM right away, and until then the VM page says what waits for a
// restart. The OS profile (spec.preference) is not offered here: it changes disk buses and NIC models, which a
// guest without the matching drivers doesn't survive (see "Windows VMs" in the README for the kubectl way).
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { IconX } from './Icons';
import type { InstanceType } from './InstanceTypes';
import { k8s } from './k8s';
import { t } from './i18n';
import { Field, HelpLink } from './ui';
import { bytes, fmtBytes, memQuantity, resizeDomain, vcpus, VM, VMI, wanted } from './vm';

const IT = '/apis/instancetype.kubevirt.io/v1beta1';

type Ref = { name?: string; kind?: string };
/** "c/name" (cluster-wide) or "n/name" (namespaced), as in the wizard. */
const enc = (r?: Ref) => (r?.name ? `${r.kind && !r.kind.toLowerCase().includes('cluster') ? 'n' : 'c'}/${r.name}` : '');
const dec = (v: string) => {
  const [scope, ...rest] = v.split('/');
  return { name: rest.join('/'), kind: scope !== 'n' ? 'VirtualMachineClusterInstancetype' : 'VirtualMachineInstancetype' };
};

export function ChangeSize({ ctx, vm, vmi, running, onClose, onError }: {
  ctx: string;
  vm: VM;
  vmi?: VMI;
  running: boolean;
  onClose: () => void;
  onError: (msg?: string) => void;
}) {
  const ns = vm.metadata.namespace!;
  const name = vm.metadata.name;
  const cur = { size: enc(vm.spec?.instancetype) };
  const [size, setSize] = useState(cur.size);
  // A VM sized by hand: its vCPUs and memory, editable. (With an instancetype, the size is the instancetype.)
  const dom = vm.spec?.template?.spec?.domain;
  const custom = !vm.spec?.instancetype;
  const curSize = wanted(dom);
  // What the running instance has, when a change already waits for a restart.
  const live = { cpu: vcpus(vmi?.status?.currentCPUTopology), mem: bytes(vmi?.status?.memory?.guestCurrent) };
  const hintCpu = live.cpu !== undefined && live.cpu !== curSize.cpu ? t('Running with {n}', { n: live.cpu }) : curSize.cpu !== undefined ? t('Now {n}', { n: curSize.cpu }) : undefined;
  const hintMem = live.mem !== undefined && live.mem !== curSize.mem ? t('Running with {n}', { n: fmtBytes(live.mem)! }) : curSize.mem !== undefined ? t('Now {n}', { n: fmtBytes(curSize.mem)! }) : undefined;
  const [cpu, setCpu] = useState(String(curSize.cpu ?? 1));
  const [mem, setMem] = useState(String(curSize.mem ? Math.round((curSize.mem / 2 ** 30) * 100) / 100 : 1));
  const [restart, setRestart] = useState(running);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  // Same query keys as the wizard: the lists are shared in the cache.
  const list = <T,>(key: string, path: string) =>
    useQuery({ queryKey: [key, ctx, path], queryFn: () => k8s<{ items: T[] }>(ctx, path).then((l) => l.items ?? []), retry: false, refetchOnMount: 'always' });
  const cTypes = list<InstanceType>('vmcf', `${IT}/virtualmachineclusterinstancetypes`);
  const nTypes = list<InstanceType>('vmf', `${IT}/namespaces/${ns}/virtualmachineinstancetypes`);
  const types = [...(cTypes.data ?? []).map((o) => ({ v: `c/${o.metadata.name}`, o })), ...(nTypes.data ?? []).map((o) => ({ v: `n/${o.metadata.name}`, o }))];

  const nCpu = Number(cpu), gib = Number(mem);
  const sizeOk = Number.isInteger(nCpu) && nCpu >= 1 && nCpu <= 1024 && gib >= 0.25 && gib <= 16384;
  const resized = custom && sizeOk && (nCpu !== curSize.cpu || Math.round(gib * 1024) !== Math.round((curSize.mem ?? 0) / 2 ** 20));
  const resize = resized ? resizeDomain(dom, nCpu, memQuantity(gib)) : undefined;
  const changed = size !== cur.size || resized;
  const save = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const spec: Record<string, unknown> = {};
      if (size !== cur.size) spec.instancetype = dec(size);
      if (resize?.domain) spec.template = { spec: { domain: resize.domain } };
      await k8s(ctx, `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/merge-patch+json' },
        body: JSON.stringify({ spec }),
      });
      if (running && restart)
        await k8s(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}/restart`, { method: 'PUT', body: '{}' });
      onError(undefined);
      onClose();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="dialog wide-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{t('Change size')}</h2>
          <HelpLink topic="vm" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div className="dialog-body">
          <div className="form-grid">
            {custom && (
              <>
                <Field label="vCPU" hint={hintCpu}>
                  <input type="number" min={1} max={1024} step={1} value={cpu} onChange={(e) => setCpu(e.target.value)} />
                </Field>
                <Field label={t('Memory (GiB)')} hint={hintMem}>
                  <input type="number" min={0.25} max={16384} step={0.25} value={mem} onChange={(e) => setMem(e.target.value)} />
                </Field>
              </>
            )}
            {cur.size && (
              <Field label={t('Size')} wide>
                <select value={size} onChange={(e) => setSize(e.target.value)}>
                  {types.map(({ v, o }) => (
                    <option key={v} value={v}>
                      {o.metadata.name} · {o.spec?.cpu?.guest} vCPU · {o.spec?.memory?.guest}{v.startsWith('n/') ? ` · ${ns}` : ''}
                    </option>
                  ))}
                  {!types.some((x) => x.v === cur.size) && <option value={cur.size}>{dec(cur.size).name}</option>}
                </select>
              </Field>
            )}
          </div>

          {custom && !sizeOk && <p className="err">{t('vCPU: a whole number from 1; memory: at least 0.25 GiB.')}</p>}
          {resize?.error && <p className="err">{resize.error}</p>}
          {resized && !resize?.error && (
            <p className="muted sub">{t('If the node has no room for the new size, the VM stays pending after the restart: lower it again to start it.')}</p>
          )}
          <p className="muted sub">
            {t('KubeVirt applies it at the next start.')}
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
          <button className="btn btn-primary" disabled={busy || !changed || (custom && !sizeOk) || !!resize?.error} onClick={save}>
            {busy ? t('Working…') : running && restart ? t('Apply and restart') : t('Apply')}
          </button>
        </div>
      </div>
    </div>
  );
}
