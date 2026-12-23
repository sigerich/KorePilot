// "Add NIC" and "Remove NIC" dialogs of the VM page. A NIC is an interface in spec.template.spec.domain.devices and
// the network of the same name, changed with a JSON patch guarded by the resourceVersion.
// KubeVirt plugs a bridge NIC on a Multus network into a running VM, but the virt-launcher pod must get the network
// too: in place with Multus' dynamic networks controller, otherwise by a live migration (KubeVirt sets the VM's
// MigrationRequired condition). Without either (one node, thin Multus) the NIC comes at the next restart: the dialog
// offers to migrate when the VM can move to another node, else to restart.
// Removing a bridge NIC from a running VM sets its state to "absent": KubeVirt unplugs it from the guest at once,
// drops the pod's leg at the next restart or migration, and then takes it out of the spec itself. Other NICs leave
// the spec and go at the next restart.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { IconX } from './Icons';
import { k8s, KObj } from './k8s';
import { t } from './i18n';
import { CopyButton, Field, HelpLink } from './ui';
import { specNics, VM, VMI } from './vm';
import { nextMac } from './Wizard';

const NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
type How = 'restart' | 'migrate' | 'later';

const vmPath = (ns: string, name: string, sub?: string) =>
  sub
    ? `/apis/subresources.kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}/${sub}`
    : `/apis/kubevirt.io/v1/namespaces/${ns}/virtualmachines/${encodeURIComponent(name)}`;

/** Can the running VM move to another node now? KubeVirt says if it's migratable; a migration needs a second node. */
function useCanMigrate(ctx: string, vmi?: VMI) {
  const migratable = vmi?.status?.conditions?.some((c) => c.type === 'LiveMigratable' && c.status === 'True');
  const nodes = useQuery({
    queryKey: ['nodes-count', ctx],
    enabled: !!migratable,
    retry: false,
    queryFn: () => k8s<{ items: KObj<{ unschedulable?: boolean }>[] }>(ctx, '/api/v1/nodes').then((l) => l.items.filter((n) => !n.spec?.unschedulable).length),
  });
  return !!migratable && (nodes.data ?? 0) > 1;
}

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

/** Restart or migrate after a change; a failure is reported, the change itself is done. */
async function apply(ctx: string, vm: VM, how: How): Promise<string | undefined> {
  if (how === 'later') return undefined;
  try {
    await k8s(ctx, vmPath(vm.metadata.namespace!, vm.metadata.name, how), { method: 'PUT', body: '{}' });
  } catch (e: any) {
    return how === 'restart'
      ? t('Restarting failed: {err}. Use Restart on the VM page.', { err: e.message })
      : t('Starting the migration failed: {err}. Use Migrate or Restart on the VM page.', { err: e.message });
  }
}

function HowChoice({ how, setHow, canMigrate, name, laterHint }: { how: How; setHow: (h: How) => void; canMigrate: boolean; name: string; laterHint: string }) {
  return (
    <div className="nic-how">
      {canMigrate && (
        <label className="check">
          <input type="radio" name="how" checked={how === 'migrate'} onChange={() => setHow('migrate')} />
          <span>{t('Migrate now')}<small>{t('The VM moves to another node and keeps running')}</small></span>
        </label>
      )}
      <label className="check">
        <input type="radio" name="how" checked={how === 'restart'} onChange={() => setHow('restart')} />
        <span>{t('Restart {n} now', { n: name })}<small>{t('The guest is shut down cleanly first')}</small></span>
      </label>
      <label className="check">
        <input type="radio" name="how" checked={how === 'later'} onChange={() => setHow('later')} />
        <span>{t('Later')}<small>{laterHint}</small></span>
      </label>
    </div>
  );
}

export function AddNic({ ctx, vm, vmi, vms, onClose, onError }: {
  ctx: string;
  vm: VM;
  vmi?: VMI;
  vms: VM[];
  onClose: () => void;
  onError: (msg?: string) => void;
}) {
  const ns = vm.metadata.namespace!;
  const name = vm.metadata.name;
  const running = !!vmi;
  const spec = vm.spec?.template?.spec ?? {};
  const ifaces: any[] = spec.domain?.devices?.interfaces ?? [];
  const nets: any[] = spec.networks ?? [];
  // A VM that declares no NIC gets the pod network from KubeVirt; declaring one would drop it, so it is written out.
  const { ifaces: allIfaces, nets: allNets, implicit } = specNics(vm);
  const taken = new Set([...allIfaces, ...allNets].map((x) => x.name as string));
  const hasPod = allNets.some((n) => n.pod);

  const nads = useQuery({
    queryKey: ['nads', ctx, ns],
    retry: false,
    queryFn: () => k8s<{ items: KObj[] }>(ctx, `/apis/k8s.cni.cncf.io/v1/namespaces/${ns}/network-attachment-definitions`).then((l) => l.items ?? []),
  });
  const canMigrate = useCanMigrate(ctx, vmi);

  // "" = the pod network (masquerade), only when the VM doesn't have it yet; otherwise a NetworkAttachmentDefinition
  const [net, setNet] = useState<string>();
  const nadNames = (nads.data ?? []).map((n) => n.metadata.name);
  const network = net ?? nadNames[0] ?? (hasPod ? undefined : '');
  const free = (base: string) => {
    if (!taken.has(base)) return base;
    for (let i = 1; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  };
  const [nameEdit, setNameEdit] = useState<string>();
  const ifName = nameEdit ?? (network === undefined ? '' : free(network || 'default'));
  const [mac, setMac] = useState(() => nextMac(vms));
  const [model, setModel] = useState(vm.spec?.preference ? '' : 'virtio');
  const [how, setHow] = useState<How>('restart');
  const howNow: How = how === 'migrate' && !canMigrate ? 'restart' : how;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<{ note?: string; how: How; name: string }>();

  const problem =
    network === undefined ? (nads.isLoading ? undefined : t('No NetworkAttachmentDefinition in {ns}, and the VM already has the pod network.', { ns }))
    : !NAME_RE.test(ifName) || ifName.length > 63 ? t('Name: lowercase letters, digits and dashes.')
    : taken.has(ifName) ? t('The VM already has an interface or network named {name}.', { name: ifName })
    : mac && !MAC_RE.test(mac) ? t('MAC: six hex pairs, e.g. 02:00:00:00:01:05.')
    : undefined;

  const add = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const iface = {
        name: ifName,
        ...(network ? { bridge: {} } : { masquerade: {} }),
        ...(model ? { model } : {}),
        ...(mac ? { macAddress: mac.toLowerCase() } : {}),
      };
      const nw = network ? { name: ifName, multus: { networkName: network } } : { name: ifName, pod: {} };
      const dev = '/spec/template/spec/domain/devices';
      await patchVm(ctx, vm, [
        spec.domain?.devices
          ? ifaces.length ? { op: 'add', path: `${dev}/interfaces/-`, value: iface } : { op: 'add', path: `${dev}/interfaces`, value: [...(implicit ? allIfaces : []), iface] }
          : { op: 'add', path: dev, value: { interfaces: [...(implicit ? allIfaces : []), iface] } },
        nets.length ? { op: 'add', path: '/spec/template/spec/networks/-', value: nw } : { op: 'add', path: '/spec/template/spec/networks', value: [...(implicit ? allNets : []), nw] },
      ]);
      const note = running ? await apply(ctx, vm, howNow) : undefined;
      onError(undefined);
      setDone({ note, how: howNow, name: ifName });
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const m = mac ? mac.toLowerCase() : '<mac>';
  const nm = done?.name ?? ifName; // the VM has it once added: the suggestion would move on
  const netplan = [
    `sudo tee /etc/netplan/60-${nm}.yaml >/dev/null <<'EOF'`,
    'network:',
    '  version: 2',
    '  ethernets:',
    `    ${nm}:`,
    `      match: { macaddress: "${m}" }`,
    `      set-name: ${nm.slice(0, 15)}`,
    '      addresses: [192.0.2.10/24]   # ' + t('or: dhcp4: true'),
    'EOF',
    `sudo chmod 600 /etc/netplan/60-${nm}.yaml && sudo netplan apply`,
  ].join('\n');

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="dialog wide-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{t('Add NIC')}</h2>
          <HelpLink topic="add-nic" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        {done ? (
          <>
            <div className="dialog-body">
              <p>
                {!running ? t('NIC {name} added: {vm} gets it at its next start.', { name: nm, vm: name })
                  : done.how === 'migrate' ? t('NIC {name} added; {vm} gets it as it migrates.', { name: nm, vm: name })
                  : done.how === 'restart' ? t('NIC {name} added; {vm} restarts with it.', { name: nm, vm: name })
                  : t('NIC {name} added: {vm} gets it at its next restart (or a live migration).', { name: nm, vm: name })}
              </p>
              {done.note && <p className="err">{done.note}</p>}
              {network ? (
                <>
                  <p>{t('The guest then has to configure it. On Ubuntu (netplan), with a static address, or DHCP if the network has a server:')}</p>
                  <div className="code-row"><pre className="mono">{netplan}</pre><CopyButton text={netplan} /></div>
                  <p className="muted sub">{t('Windows: the new adapter shows in Network Connections; set its address there.')}</p>
                </>
              ) : (
                <p className="muted">{t('The pod network gives the guest its address by DHCP.')}</p>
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
              <div className="form-grid">
                <Field label={t('Network')} hint={network ? t('Bridged to {nad} (NetworkAttachmentDefinition)', { nad: network }) : network === '' ? t('Behind the pod IP (masquerade, NAT)') : undefined}>
                  <select value={network ?? ''} onChange={(e) => { setNet(e.target.value); setNameEdit(undefined); }}>
                    {nadNames.map((n) => <option key={n} value={n}>{n}</option>)}
                    {!hasPod && <option value="">{t('Pod network')}</option>}
                  </select>
                </Field>
                <Field label={t('Name')} hint={t('The interface and network name in the VM')}>
                  <input value={ifName} onChange={(e) => setNameEdit(e.target.value.trim())} spellCheck={false} />
                </Field>
                <Field label="MAC" hint={t('Next free one suggested; empty = KubeVirt picks one')}>
                  <input value={mac} onChange={(e) => setMac(e.target.value.trim())} spellCheck={false} placeholder="02:00:00:00:01:05" />
                </Field>
                <Field label={t('Model')} hint={model === '' ? t('From the OS profile (virtio unless it says otherwise)') : model === 'virtio' ? t('Fastest; the guest needs virtio drivers (Linux has them)') : undefined}>
                  <select value={model} onChange={(e) => setModel(e.target.value)}>
                    {vm.spec?.preference && <option value="">{t('Profile default')}</option>}
                    <option value="virtio">virtio</option>
                    <option value="e1000e">e1000e</option>
                  </select>
                </Field>
              </div>
              {running && (
                <>
                  <p className="muted sub">
                    {canMigrate
                      ? t('A running VM gets a new NIC through a live migration, or at its next restart.')
                      : t('A running VM gets a new NIC at its next restart: KubeVirt plugs it in live only by moving the VM to another node, and this one can\'t move (one node, or not migratable).')}
                  </p>
                  <HowChoice how={howNow} setHow={setHow} canMigrate={canMigrate} name={name} laterHint={t('Until then the VM page shows what waits for a restart.')} />
                </>
              )}
              {problem && <p className="err">{problem}</p>}
              {err && <p className="err">{err}</p>}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn" onClick={onClose}>{t('Cancel')}</button>
              <button className="btn btn-primary" disabled={busy || !!problem || network === undefined} onClick={add}>
                {busy ? t('Working…') : running && howNow === 'restart' ? t('Add and restart') : running && howNow === 'migrate' ? t('Add and migrate') : t('Add')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function RemoveNic({ ctx, vm, vmi, iface, onClose, onError }: {
  ctx: string;
  vm: VM;
  vmi?: VMI;
  iface: string;
  onClose: () => void;
  onError: (msg?: string) => void;
}) {
  const name = vm.metadata.name;
  const running = !!vmi;
  const spec = vm.spec?.template?.spec ?? {};
  const ifaces: any[] = spec.domain?.devices?.interfaces ?? [];
  const nets: any[] = spec.networks ?? [];
  const ii = ifaces.findIndex((x) => x.name === iface);
  const ni = nets.findIndex((x) => x.name === iface);
  const it = ifaces[ii] ?? {};
  const nw = nets[ni] ?? {};
  // KubeVirt unplugs a bridge NIC on a Multus network from a running guest
  const live = running && !!it.bridge && !!nw.multus;
  const canMigrate = useCanMigrate(ctx, vmi);
  const [how, setHow] = useState<How>(live ? 'later' : 'restart');
  const howNow: How = how === 'migrate' && !canMigrate ? 'restart' : how;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<{ note?: string }>();
  const last = ifaces.filter((x) => x.state !== 'absent').length === 1;

  const remove = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const dev = '/spec/template/spec/domain/devices';
      await patchVm(ctx, vm, live
        ? [{ op: 'add', path: `${dev}/interfaces/${ii}/state`, value: 'absent' }]
        : [
            ...(ii >= 0 ? [{ op: 'remove', path: `${dev}/interfaces/${ii}` }] : []),
            ...(ni >= 0 ? [{ op: 'remove', path: `/spec/template/spec/networks/${ni}` }] : []),
          ]);
      const note = running ? await apply(ctx, vm, howNow) : undefined;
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
      <div className="dialog wide-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2>{t('Remove NIC {name}', { name: iface })}</h2>
          <HelpLink topic="add-nic" newTab />
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        {done ? (
          <>
            <div className="dialog-body">
              <p>
                {!running ? t('NIC {name} removed from {vm}.', { name: iface, vm: name })
                  : live ? t('NIC {name} unplugged from the guest. Its network leaves the pod at the next restart or migration; KubeVirt then drops it from the VM.', { name: iface })
                  : howNow === 'restart' ? t('NIC {name} removed; {vm} restarts without it.', { name: iface, vm: name })
                  : t('NIC {name} removed: {vm} keeps it until its next restart.', { name: iface, vm: name })}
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
              <p>
                {nw.pod ? t('Pod network') : nw.multus ? `multus · ${nw.multus.networkName}` : '—'}
                {it.macAddress ? ` · ${it.macAddress}` : ''}
              </p>
              {last && <p className="callout warn">{t('It is the VM\'s only NIC: the VM is left without a network.')}</p>}
              {nw.pod && !last && <p className="callout warn">{t('This is the pod network: Kubernetes Services stop reaching the VM.')}</p>}
              <p className="muted sub">
                {!running ? t('The VM starts without it next time.')
                  : live ? t('The guest loses it now (KubeVirt unplugs it live). The pod keeps its network leg until the next restart or migration.')
                  : t('KubeVirt applies it at the next start.')}
              </p>
              {running && <HowChoice how={howNow} setHow={setHow} canMigrate={canMigrate} name={name} laterHint={live ? t('Nothing waits in the guest; the pod is cleaned up at its next restart.') : t('Until then the VM page shows what waits for a restart.')} />}
              {err && <p className="err">{err}</p>}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn" onClick={onClose}>{t('Cancel')}</button>
              <button className="btn btn-danger" disabled={busy || ii < 0} onClick={remove}>
                {busy ? t('Working…') : running && howNow === 'restart' ? t('Remove and restart') : running && howNow === 'migrate' ? t('Remove and migrate') : t('Remove')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
