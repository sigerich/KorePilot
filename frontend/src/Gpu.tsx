// "Add GPU" and "Remove GPU" dialogs of the VM page: an entry in spec.template.spec.domain.devices.gpus (a PCI or
// mediated device the nodes advertise, as permitted in the KubeVirt CR), changed with a JSON patch guarded by the
// resourceVersion. KubeVirt doesn't hot-plug passed-through devices: the change comes at the next start, and the
// dialog can restart the VM right away.
// Free cards are counted per node, as allocatable minus what running pods hold (any namespace): a VM needs all its
// cards on one node. The VM's own cards count as free for it, since a restart releases them first.
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { IconX } from './Icons';
import { k8s, KObj } from './k8s';
import { t } from './i18n';
import { Field, HelpLink } from './ui';
import { VM, VMI } from './vm';

type Node = KObj<{ unschedulable?: boolean }, { allocatable?: Record<string, string> }>;
type Pod = KObj<{ nodeName?: string; containers?: { resources?: { limits?: Record<string, string>; requests?: Record<string, string> } }[] }>;

/** Device resources the nodes advertise (nvidia.com/L40S …): per node, allocatable and held by running pods. */
export function useDevices(ctx: string, enabled = true) {
  const nodes = useQuery({
    queryKey: ['nodes', ctx],
    enabled,
    retry: false,
    queryFn: () => k8s<{ items: Node[] }>(ctx, '/api/v1/nodes').then((l) => l.items ?? []),
  });
  const pods = useQuery({
    queryKey: ['running-pods', ctx],
    enabled,
    retry: false,
    queryFn: () => k8s<{ items: Pod[] }>(ctx, `/api/v1/pods?fieldSelector=${encodeURIComponent('status.phase=Running')}`).then((l) => l.items ?? []),
  });
  const devices = useMemo(() => {
    const m = new Map<string, { node: string; total: number; held: number }[]>();
    for (const n of nodes.data ?? []) {
      if (n.spec?.unschedulable) continue;
      for (const [k, v] of Object.entries(n.status?.allocatable ?? {})) {
        if (!k.includes('/') || k.startsWith('devices.kubevirt.io/') || k.startsWith('hugepages') || v === '0') continue;
        const held = (pods.data ?? []).filter((p) => p.spec?.nodeName === n.metadata.name)
          .reduce((a, p) => a + (p.spec?.containers ?? []).reduce((b, c) => b + Number(c.resources?.limits?.[k] ?? c.resources?.requests?.[k] ?? 0), 0), 0);
        m.set(k, [...(m.get(k) ?? []), { node: n.metadata.name, total: Number(v), held }]);
      }
    }
    return m;
  }, [nodes.data, pods.data]);
  return { devices, known: pods.isSuccess, loading: nodes.isLoading };
}

const vmPath = (ns: string, name: string) => `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}`;

async function patchVm(ctx: string, vm: VM, ops: object[]) {
  try {
    await k8s(ctx, vmPath(vm.metadata.namespace!, vm.metadata.name), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json-patch+json' },
      body: JSON.stringify([{ op: 'test', path: '/metadata/resourceVersion', value: vm.metadata.resourceVersion }, ...ops]),
    });
  } catch (e: any) {
    throw /test|resourceVersion/i.test(e.message) ? new Error(t('The VM changed meanwhile: close and try again.')) : e;
  }
}

async function restartVm(ctx: string, vm: VM) {
  try {
    await k8s(ctx, `/apis/subresources.kubevirt.io/v1/namespaces/${vm.metadata.namespace}/virtualmachines/${encodeURIComponent(vm.metadata.name)}/restart`, { method: 'PUT', body: '{}' });
  } catch (e: any) {
    return t('Restarting failed: {err}. Use Restart on the VM page.', { err: e.message });
  }
}

function RestartBox({ name, restart, setRestart }: { name: string; restart: boolean; setRestart: (b: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={restart} onChange={(e) => setRestart(e.target.checked)} />
      <span>{t('Restart {n} now', { n: name })}<small>{t('The guest is shut down cleanly first')}</small></span>
    </label>
  );
}

export function AddGpu({ ctx, vm, vmi, onClose, onError }: {
  ctx: string;
  vm: VM;
  vmi?: VMI;
  onClose: () => void;
  onError: (msg?: string) => void;
}) {
  const name = vm.metadata.name;
  const running = !!vmi;
  const devs = vm.spec?.template?.spec?.domain?.devices ?? {};
  const gpus: any[] = devs.gpus ?? [];
  const taken = new Set([...gpus, ...(devs.hostDevices ?? [])].map((g: any) => g.name as string));
  const { devices, known, loading } = useDevices(ctx);
  const list = [...devices.keys()].sort();
  const [res, setRes] = useState<string>();
  const resource = res ?? list[0];
  const [count, setCount] = useState('1');
  const n = Number(count);
  const [restart, setRestart] = useState(running);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<{ note?: string; added: string[] }>();

  // What this VM holds now, on its node: a restart gives those back to it.
  const own = (k: string) =>
    running ? (((vmi?.spec?.domain?.devices?.gpus ?? []) as any[]).concat(vmi?.spec?.domain?.devices?.hostDevices ?? []).filter((g) => g.deviceName === k).length) : 0;
  const wantOf = (k: string) => [...gpus, ...(devs.hostDevices ?? [])].filter((g: any) => g.deviceName === k).length;
  const freeOn = (k: string) => (devices.get(k) ?? []).map((x) => ({ ...x, free: x.total - x.held + (x.node === vmi?.status?.nodeName ? own(k) : 0) }));
  const best = resource ? Math.max(0, ...freeOn(resource).map((x) => x.free)) : 0;
  const total = resource ? (devices.get(resource) ?? []).reduce((a, x) => a + x.total, 0) : 0;
  const need = resource ? wantOf(resource) + n : n;

  const base = (resource?.split('/').pop() ?? 'gpu').toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const names = useMemo(() => {
    const out: string[] = [];
    for (let i = 0; out.length < (Number.isInteger(n) && n > 0 ? n : 0); i++) {
      const c = i === 0 ? base : `${base}-${i}`;
      if (!taken.has(c) && !out.includes(c)) out.push(c);
    }
    return out;
  }, [base, n, gpus.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const problem =
    !resource ? (loading ? undefined : t('The nodes advertise no GPU or other device.'))
    : !(Number.isInteger(n) && n >= 1 && n <= 16) ? t('Count: a whole number from 1.')
    : undefined;

  const add = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const entries = names.map((nm) => ({ name: nm, deviceName: resource! }));
      const dev = '/spec/template/spec/domain/devices';
      await patchVm(ctx, vm, vm.spec?.template?.spec?.domain?.devices
        ? gpus.length ? entries.map((e) => ({ op: 'add', path: `${dev}/gpus/-`, value: e })) : [{ op: 'add', path: `${dev}/gpus`, value: entries }]
        : [{ op: 'add', path: dev, value: { gpus: entries } }]);
      const note = running && restart ? await restartVm(ctx, vm) : undefined;
      onError(undefined);
      setDone({ note, added: names });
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
          <h2>{t('Add GPU')}</h2>
          <HelpLink topic="add-gpu" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        {done ? (
          <>
            <div className="dialog-body">
              <p>
                {running && restart ? t('{list} added; {vm} restarts with it.', { list: done.added.join(', '), vm: name })
                  : running ? t('{list} added: {vm} gets it at its next restart.', { list: done.added.join(', '), vm: name })
                  : t('{list} added: {vm} gets it at its next start.', { list: done.added.join(', '), vm: name })}
              </p>
              {done.note && <p className="err">{done.note}</p>}
              <p className="muted">{t('In the guest, install the vendor\'s driver (on Ubuntu: sudo ubuntu-drivers install, then reboot); lspci shows the card.')}</p>
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn btn-primary" onClick={onClose}>{t('Close')}</button>
            </div>
          </>
        ) : (
          <>
            <div className="dialog-body">
              <div className="form-grid">
                <Field label={t('Device')} hint={resource && known ? t('{free} free of {total} on one node', { free: best, total }) : undefined}>
                  <select value={resource ?? ''} onChange={(e) => setRes(e.target.value)} disabled={!list.length}>
                    {!list.length && <option value="">{loading ? t('Loading…') : '—'}</option>}
                    {list.map((k) => <option key={k} value={k}>{k}</option>)}
                  </select>
                </Field>
                <Field label={t('Count')} hint={names.length ? t('Named {list} in the VM', { list: names.join(', ') }) : undefined}>
                  <input type="number" min={1} max={16} step={1} value={count} onChange={(e) => setCount(e.target.value)} />
                </Field>
              </div>
              {resource && known && need > best && (
                <p className="callout warn">
                  {t('The VM would need {need} {dev} on one node, and at most {free} are free: after the restart it stays pending until enough are free.', { need, dev: resource.split('/').pop()!, free: best })}
                </p>
              )}
              <p className="muted sub">
                {t('The card is passed through whole: the VM can no longer live-migrate.')} {running ? t('KubeVirt attaches it at the next start.') : t('KubeVirt attaches it when the VM starts.')}
                {running && !restart && ` ${t('Until then the VM page shows what waits for a restart.')}`}
              </p>
              {running && <RestartBox name={name} restart={restart} setRestart={setRestart} />}
              {problem && <p className="err">{problem}</p>}
              {err && <p className="err">{err}</p>}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn" onClick={onClose}>{t('Cancel')}</button>
              <button className="btn btn-primary" disabled={busy || !!problem || !resource} onClick={add}>
                {busy ? t('Working…') : running && restart ? t('Add and restart') : t('Add')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function RemoveGpu({ ctx, vm, vmi, gpu, onClose, onError }: {
  ctx: string;
  vm: VM;
  vmi?: VMI;
  gpu: string; // its name in spec.domain.devices.gpus or hostDevices
  onClose: () => void;
  onError: (msg?: string) => void;
}) {
  const name = vm.metadata.name;
  const running = !!vmi;
  const devs = vm.spec?.template?.spec?.domain?.devices ?? {};
  const gi = (devs.gpus ?? []).findIndex((g: any) => g.name === gpu);
  const hi = (devs.hostDevices ?? []).findIndex((g: any) => g.name === gpu);
  const entry = gi >= 0 ? devs.gpus[gi] : hi >= 0 ? devs.hostDevices[hi] : undefined;
  const [restart, setRestart] = useState(running);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<{ note?: string }>();

  const remove = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const dev = '/spec/template/spec/domain/devices';
      await patchVm(ctx, vm, [{ op: 'remove', path: gi >= 0 ? `${dev}/gpus/${gi}` : `${dev}/hostDevices/${hi}` }]);
      const note = running && restart ? await restartVm(ctx, vm) : undefined;
      onError(undefined);
      setDone({ note });
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{t('Remove {name}', { name: gpu })}</h2>
          <HelpLink topic="add-gpu" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        {done ? (
          <>
            <div className="dialog-body">
              <p>
                {running && restart ? t('{name} removed; {vm} restarts without it.', { name: gpu, vm: name })
                  : running ? t('{name} removed: {vm} keeps the card until its next restart.', { name: gpu, vm: name })
                  : t('{name} removed from {vm}.', { name: gpu, vm: name })}
              </p>
              {done.note && <p className="err">{done.note}</p>}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn btn-primary" onClick={onClose}>{t('Close')}</button>
            </div>
          </>
        ) : (
          <>
            <div className="dialog-body">
              <p className="mono">{entry?.deviceName}</p>
              <p className="muted sub">{running ? t('KubeVirt applies it at the next start: the card is free for other VMs after that.') : t('The VM starts without it next time.')}</p>
              {running && <RestartBox name={name} restart={restart} setRestart={setRestart} />}
              {err && <p className="err">{err}</p>}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn" onClick={onClose}>{t('Cancel')}</button>
              <button className="btn btn-danger" disabled={busy || !entry} onClick={remove}>
                {busy ? t('Working…') : running && restart ? t('Remove and restart') : t('Remove')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
