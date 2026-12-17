// "Change profile / size" dialog of the VM page: swaps spec.preference and spec.instancetype of an existing VM
// (a merge patch, like `kubectl patch vm --type=merge`). KubeVirt applies them at the next start; the dialog can
// restart the VM right away. Typical use: a Windows VM moves from windows.2k25 (sata, e1000e) to
// windows.2k25.virtio once the virtio drivers are installed in the guest.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { IconX } from './Icons';
import type { InstanceType, Preference } from './InstanceTypes';
import { k8s } from './k8s';
import { t } from './i18n';
import { Field, HelpLink } from './ui';
import { VM } from './vm';

const IT = '/apis/instancetype.kubevirt.io/v1beta1';
const OS = 'instancetype.kubevirt.io/os-type';

type Ref = { name?: string; kind?: string };
/** "c/name" (cluster-wide) or "n/name" (namespaced), as in the wizard. */
const enc = (r?: Ref) => (r?.name ? `${r.kind && !r.kind.toLowerCase().includes('cluster') ? 'n' : 'c'}/${r.name}` : '');
const dec = (v: string, pref: boolean) => {
  const [scope, ...rest] = v.split('/');
  const cluster = scope !== 'n';
  return {
    name: rest.join('/'),
    kind: pref
      ? cluster ? 'VirtualMachineClusterPreference' : 'VirtualMachinePreference'
      : cluster ? 'VirtualMachineClusterInstancetype' : 'VirtualMachineInstancetype',
  };
};

export function ChangeProfile({ ctx, vm, running, onClose, onError }: {
  ctx: string;
  vm: VM;
  running: boolean;
  onClose: () => void;
  onError: (msg?: string) => void;
}) {
  const ns = vm.metadata.namespace!;
  const name = vm.metadata.name;
  const cur = { profile: enc(vm.spec?.preference), size: enc(vm.spec?.instancetype) };
  const [profile, setProfile] = useState(cur.profile);
  const [size, setSize] = useState(cur.size);
  const [restart, setRestart] = useState(running);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  // Same query keys as the wizard: the lists are shared in the cache.
  const list = <T,>(key: string, path: string) =>
    useQuery({ queryKey: [key, ctx, path], queryFn: () => k8s<{ items: T[] }>(ctx, path).then((l) => l.items ?? []), retry: false, refetchOnMount: 'always' });
  const cPrefs = list<Preference>('vmcp', `${IT}/virtualmachineclusterpreferences`);
  const nPrefs = list<Preference>('vmp', `${IT}/namespaces/${ns}/virtualmachinepreferences`);
  const cTypes = list<InstanceType>('vmcf', `${IT}/virtualmachineclusterinstancetypes`);
  const nTypes = list<InstanceType>('vmf', `${IT}/namespaces/${ns}/virtualmachineinstancetypes`);
  const prefs = [...(cPrefs.data ?? []).map((o) => ({ v: `c/${o.metadata.name}`, o })), ...(nPrefs.data ?? []).map((o) => ({ v: `n/${o.metadata.name}`, o }))];
  const types = [...(cTypes.data ?? []).map((o) => ({ v: `c/${o.metadata.name}`, o })), ...(nTypes.data ?? []).map((o) => ({ v: `n/${o.metadata.name}`, o }))];

  const curPref = prefs.find((p) => p.v === cur.profile)?.o;
  const newPref = prefs.find((p) => p.v === profile)?.o;
  // Offer the profiles of the same OS family first (a Windows VM gets the Windows ones), the rest after.
  const os = curPref?.metadata.labels?.[OS];
  const same = prefs.filter((p) => !os || p.o.metadata.labels?.[OS] === os);
  const other = prefs.filter((p) => os && p.o.metadata.labels?.[OS] !== os);
  const label = (p: { v: string; o: Preference }) =>
    `${p.o.metadata.annotations?.['openshift.io/display-name'] ?? p.o.metadata.name} (${p.o.metadata.name})${p.v.startsWith('n/') ? ` · ${ns}` : ''}`;

  const busOf = (p?: Preference) => (p?.spec?.devices?.preferredDiskBus as string | undefined) ?? 'virtio';
  const nicOf = (p?: Preference) => (p?.spec?.devices?.preferredInterfaceModel as string | undefined) ?? 'virtio';
  const toVirtio = !!newPref && profile !== cur.profile && busOf(curPref) !== 'virtio' && busOf(newPref) === 'virtio';
  const windows = newPref?.metadata.labels?.[OS] === 'windows';
  // Disks and NICs that name their bus / model keep it: the profile only fills in what the VM leaves out.
  const tpl = vm.spec?.template?.spec?.domain?.devices ?? {};
  const pinned = [
    ...(tpl.disks ?? []).filter((d: any) => d.disk?.bus).map((d: any) => `${d.name} (${d.disk.bus})`),
    ...(tpl.interfaces ?? []).filter((i: any) => i.model).map((i: any) => `${i.name} (${i.model})`),
  ];

  const changed = profile !== cur.profile || size !== cur.size;
  const save = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const spec: Record<string, unknown> = {};
      if (profile !== cur.profile) spec.preference = profile ? dec(profile, true) : null;
      if (size !== cur.size) spec.instancetype = dec(size, false);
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
          <h2>{t('Change profile and size')}</h2>
          <HelpLink topic="vm" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div className="dialog-body">
          <div className="form-grid">
            <Field
              label={t('OS profile')}
              wide
              hint={newPref ? t('Disk bus {bus}, NIC {nic}', { bus: busOf(newPref), nic: nicOf(newPref) }) : undefined}
            >
              <select value={profile} onChange={(e) => setProfile(e.target.value)}>
                {!cur.profile && <option value="">{t('None')}</option>}
                {same.map((p) => <option key={p.v} value={p.v}>{label(p)}</option>)}
                {other.length > 0 && <optgroup label={t('Other')}>{other.map((p) => <option key={p.v} value={p.v}>{label(p)}</option>)}</optgroup>}
                {cur.profile && !curPref && <option value={cur.profile}>{dec(cur.profile, true).name}</option>}
              </select>
            </Field>
            {cur.size && (
              <Field label={t('Size')} wide>
                <select value={size} onChange={(e) => setSize(e.target.value)}>
                  {types.map(({ v, o }) => (
                    <option key={v} value={v}>
                      {o.metadata.name} · {o.spec?.cpu?.guest} vCPU · {o.spec?.memory?.guest}{v.startsWith('n/') ? ` · ${ns}` : ''}
                    </option>
                  ))}
                  {!types.some((x) => x.v === cur.size) && <option value={cur.size}>{dec(cur.size, false).name}</option>}
                </select>
              </Field>
            )}
          </div>

          {toVirtio && (
            <p className="callout warn">
              {windows
                ? t('Windows boots from virtio only if its virtio disk driver is installed and starts at boot: run virtio-win-guest-tools.exe, then make sure the viostor service exists (sc.exe config viostor start= boot). Otherwise Windows stops with INACCESSIBLE_BOOT_DEVICE; switch back to the previous profile to recover.')
                : t('The guest needs virtio drivers to boot from a virtio disk.')}
              {windows && ` ${t('The NIC becomes a new adapter: set the static IP on it again.')}`}
            </p>
          )}
          {pinned.length > 0 && profile !== cur.profile && (
            <p className="muted sub">{t('Set in the VM itself, not changed by the profile: {list}', { list: pinned.join(', ') })}</p>
          )}
          <p className="muted sub">{t('KubeVirt applies it at the next start.')}</p>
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
          <button className="btn btn-primary" disabled={busy || !changed} onClick={save}>
            {busy ? t('Working…') : running && restart ? t('Apply and restart') : t('Apply')}
          </button>
        </div>
      </div>
    </div>
  );
}
