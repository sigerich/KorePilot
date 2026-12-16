// "New virtual machine" wizard. Defaults follow iaas/korepilot-virt/samples/korepilot-ubuntu{0,1}.yaml:
// Ubuntu cloud image imported by CDI into a block PVC, optional raw block data disk, bridge on br-vm with a
// fixed MAC + static IP via cloud-init, a sudo user, tuned virtio disks/NICs, optional GPU.
// The last step shows the generated YAML (editable); Create POSTs each document in order.
import { useQuery } from '@tanstack/react-query';
import { ReactNode, useMemo, useState } from 'react';
import { parse, parseAllDocuments, stringify } from 'yaml';
import { IconX } from './Icons';
import { k8s, KObj } from './k8s';
import type { NAD } from './Network';
import type { Node } from './Nodes';
import { bytes, VM } from './vm';

type Source = 's3' | 'http' | 'registry' | 'pvc' | 'blank';
type Form = {
  name: string;
  runStrategy: string;
  cores: number;
  memGi: number;
  cpuModel: string;
  efi: boolean;
  secureBoot: boolean;
  gpu: string;
  gpuCount: number;
  source: Source;
  url: string;
  secret: string;
  pvc: string;
  rootGi: number;
  storageClass: string;
  dataDisk: boolean;
  dataGi: number;
  perf: boolean;
  network: string; // NAD name, '' = pod network (masquerade)
  mac: string;
  ipMode: 'static' | 'dhcp';
  ip: string;
  gateway: string;
  dns: string;
  nic: string;
  user: string;
  auth: 'hash' | 'plain' | 'none';
  hash: string;
  plain: string;
  sshKey: string;
  sshPwauth: boolean;
  eviction: string;
  grace: number;
};

const DEFAULTS: Form = {
  name: '',
  runStrategy: 'Always',
  cores: 20,
  memGi: 72,
  cpuModel: 'host-passthrough',
  efi: true,
  secureBoot: false,
  gpu: '',
  gpuCount: 1,
  source: 's3',
  url: 'http://s3-svc.korepilot-vms.svc:9000/vms/noble-server-cloudimg-amd64.img',
  secret: 's3-credentials',
  pvc: '',
  rootGi: 64,
  storageClass: '',
  dataDisk: true,
  dataGi: 256,
  perf: true,
  network: 'br-vm',
  mac: '',
  ipMode: 'static',
  ip: '',
  gateway: '10.20.0.1',
  dns: '1.1.1.1, 9.9.9.9',
  nic: 'enp1s0',
  user: 'athea',
  auth: 'hash',
  hash: '',
  plain: '',
  sshKey: '',
  sshPwauth: true,
  eviction: 'None',
  grace: 120,
};

const STEPS = ['General', 'Compute', 'Storage', 'Network', 'Access', 'Review'] as const;
const NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/* ---------- helpers: read an existing VM, find the next free name / MAC / IP ---------- */

function cloudInit(vm: VM) {
  const v = (vm.spec?.template?.spec?.volumes ?? []).find((x: any) => x.cloudInitNoCloud)?.cloudInitNoCloud ?? {};
  let user: any = {}, net: any = {};
  try { user = parse(v.userData ?? '') ?? {}; } catch { /* not YAML */ }
  try { net = parse(v.networkData ?? '') ?? {}; } catch { /* not YAML */ }
  return { user, net };
}

function staticAddrs(vm: VM): string[] {
  const eth = cloudInit(vm).net?.ethernets ?? {};
  return Object.values(eth).flatMap((e: any) => e?.addresses ?? []);
}

function nextName(vms: VM[], base = 'ubuntu') {
  const taken = new Set(vms.map((v) => v.metadata.name));
  for (let i = 0; ; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
}

function nextMac(vms: VM[]) {
  const macs = vms.flatMap((v) => (v.spec?.template?.spec?.domain?.devices?.interfaces ?? []).map((i: any) => i.macAddress).filter(Boolean)) as string[];
  if (!macs.length) return '02:00:00:00:01:01';
  const n = Math.max(...macs.map((m) => parseInt(m.replace(/:/g, ''), 16))) + 1;
  return n.toString(16).padStart(12, '0').match(/../g)!.join(':');
}

function nextIp(vms: VM[], fallback = '10.20.0.11/24') {
  const addrs = vms.flatMap(staticAddrs).filter((a) => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(a));
  if (!addrs.length) return fallback;
  const [first] = addrs;
  const [net, prefix] = first.split('/');
  const base = net.split('.').slice(0, 3).join('.');
  const used = new Set(addrs.filter((a) => a.startsWith(base + '.')).map((a) => Number(a.split('/')[0].split('.')[3])));
  let h = Math.max(...used) + 1;
  while (used.has(h) && h < 254) h++;
  return `${base}.${h}/${prefix}`;
}

/** Fill the form from an existing VM (sizes, image, network, user), keeping a fresh name / MAC / IP. */
export function fromVm(vm: VM, vms: VM[]): Form {
  const t = vm.spec?.template?.spec ?? {};
  const d = t.domain ?? {};
  const dvt = vm.spec?.dataVolumeTemplates?.[0]?.spec ?? {};
  const src = dvt.source ?? {};
  const vols: any[] = t.volumes ?? [];
  const dataVol = vols.find((v) => v.name === 'data');
  const iface = d.devices?.interfaces?.[0] ?? {};
  const net = (t.networks ?? []).find((n: any) => n.name === iface.name) ?? {};
  const ci = cloudInit(vm);
  const u = (ci.user?.users ?? []).find((x: any) => typeof x === 'object') ?? {};
  const eth: any = Object.entries(ci.net?.ethernets ?? {})[0] ?? [];
  const ethCfg = eth[1] ?? {};
  const gw = (ethCfg.routes ?? []).find((r: any) => r.to === 'default' || r.to === '0.0.0.0/0')?.via ?? ethCfg.gateway4;
  const gpu = d.devices?.gpus?.[0]?.deviceName ?? '';
  const sourceKind: Source = src.s3 ? 's3' : src.http ? 'http' : src.registry ? 'registry' : src.pvc ? 'pvc' : 'blank';
  return {
    ...DEFAULTS,
    name: nextName(vms, vm.metadata.name.replace(/\d+$/, '')),
    runStrategy: vm.spec?.runStrategy ?? DEFAULTS.runStrategy,
    cores: d.cpu?.cores ?? DEFAULTS.cores,
    memGi: Math.round((bytes(d.memory?.guest) ?? DEFAULTS.memGi * 2 ** 30) / 2 ** 30),
    cpuModel: d.cpu?.model ?? '',
    efi: !!d.firmware?.bootloader?.efi,
    secureBoot: d.firmware?.bootloader?.efi?.secureBoot ?? false,
    gpu,
    gpuCount: d.devices?.gpus?.length || 1,
    source: sourceKind,
    url: src.s3?.url ?? src.http?.url ?? src.registry?.url ?? DEFAULTS.url,
    secret: src.s3?.secretRef ?? src.http?.secretRef ?? DEFAULTS.secret,
    pvc: src.pvc?.name ?? '',
    rootGi: Math.round((bytes(dvt.storage?.resources?.requests?.storage ?? dvt.pvc?.resources?.requests?.storage) ?? 64 * 2 ** 30) / 2 ** 30),
    storageClass: dvt.storage?.storageClassName ?? '',
    dataDisk: !!dataVol,
    perf: d.ioThreadsPolicy === 'auto' || !!d.devices?.blockMultiQueue,
    network: net.multus?.networkName?.split('/').pop() ?? (net.pod ? '' : DEFAULTS.network),
    mac: nextMac(vms),
    ipMode: ethCfg.addresses?.length ? 'static' : 'dhcp',
    ip: nextIp(vms),
    gateway: gw ?? DEFAULTS.gateway,
    dns: (ethCfg.nameservers?.addresses ?? []).join(', ') || DEFAULTS.dns,
    nic: ethCfg['set-name'] ?? eth[0] ?? DEFAULTS.nic,
    user: u.name ?? DEFAULTS.user,
    auth: u.passwd ? 'hash' : u.plain_text_passwd ? 'plain' : DEFAULTS.auth,
    hash: u.passwd ?? '',
    plain: '',
    sshKey: (u.ssh_authorized_keys ?? []).join('\n'),
    sshPwauth: ci.user?.ssh_pwauth ?? true,
    eviction: t.evictionStrategy ?? DEFAULTS.eviction,
    grace: t.terminationGracePeriodSeconds ?? DEFAULTS.grace,
  };
}

/* ---------- form -> manifests ---------- */

export function manifests(f: Form, ns: string): object[] {
  const docs: object[] = [];
  const perfDisk = f.perf ? { cache: 'none', io: 'native' } : {};
  const sc = f.storageClass ? { storageClassName: f.storageClass } : {};

  if (f.dataDisk) {
    docs.push({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: { name: `${f.name}-data`, namespace: ns },
      spec: { accessModes: ['ReadWriteOnce'], volumeMode: 'Block', ...sc, resources: { requests: { storage: `${f.dataGi}Gi` } } },
    });
  }

  const source =
    f.source === 's3' ? { s3: { url: f.url, ...(f.secret ? { secretRef: f.secret } : {}) } }
    : f.source === 'http' ? { http: { url: f.url, ...(f.secret ? { secretRef: f.secret } : {}) } }
    : f.source === 'registry' ? { registry: { url: f.url.startsWith('docker://') ? f.url : `docker://${f.url}` } }
    : f.source === 'pvc' ? { pvc: { namespace: ns, name: f.pvc } }
    : { blank: {} };

  const user: any = { name: f.user, sudo: 'ALL=(ALL) NOPASSWD:ALL', shell: '/bin/bash', groups: ['sudo'] };
  if (f.auth === 'hash' && f.hash) Object.assign(user, { lock_passwd: false, passwd: f.hash });
  if (f.auth === 'plain' && f.plain) Object.assign(user, { lock_passwd: false, plain_text_passwd: f.plain });
  if (f.sshKey.trim()) user.ssh_authorized_keys = f.sshKey.split('\n').map((k) => k.trim()).filter(Boolean);
  const userData = '#cloud-config\n' + stringify({ ...(f.sshPwauth ? { ssh_pwauth: true } : {}), users: [user] });

  const bridged = !!f.network;
  const networkData =
    bridged && f.ipMode === 'static'
      ? stringify({
          version: 2,
          ethernets: {
            [f.nic]: {
              match: { macaddress: f.mac },
              'set-name': f.nic,
              addresses: [f.ip],
              ...(f.gateway ? { routes: [{ to: 'default', via: f.gateway }] } : {}),
              ...(f.dns.trim() ? { nameservers: { addresses: f.dns.split(/[\s,]+/).filter(Boolean) } } : {}),
            },
          },
        })
      : undefined;

  const disks: any[] = [
    { name: 'root', bootOrder: 1, disk: { bus: 'virtio' }, ...perfDisk },
    ...(f.dataDisk ? [{ name: 'data', serial: 'data', disk: { bus: 'virtio' }, ...perfDisk, ...(f.perf ? { dedicatedIOThread: true } : {}) }] : []),
    { name: 'cloudinit', disk: { bus: 'virtio' } },
  ];

  docs.push({
    apiVersion: 'kubevirt.io/v1',
    kind: 'VirtualMachine',
    metadata: { name: f.name, namespace: ns },
    spec: {
      runStrategy: f.runStrategy,
      dataVolumeTemplates: [
        {
          metadata: { name: `${f.name}-root` },
          spec: {
            source,
            storage: { volumeMode: 'Block', accessModes: ['ReadWriteOnce'], ...sc, resources: { requests: { storage: `${f.rootGi}Gi` } } },
          },
        },
      ],
      template: {
        spec: {
          evictionStrategy: f.eviction,
          terminationGracePeriodSeconds: f.grace,
          domain: {
            ...(f.efi ? { firmware: { bootloader: { efi: { secureBoot: f.secureBoot } } } } : {}),
            ...(f.perf ? { ioThreadsPolicy: 'auto' } : {}),
            cpu: { cores: f.cores, ...(f.cpuModel ? { model: f.cpuModel } : {}) },
            memory: { guest: `${f.memGi}Gi` },
            devices: {
              ...(f.perf ? { blockMultiQueue: true, networkInterfaceMultiqueue: true } : {}),
              rng: {},
              ...(f.gpu ? { gpus: Array.from({ length: f.gpuCount }, (_, i) => {
                    const base = (f.gpu.split('/').pop() ?? 'gpu').toLowerCase().replace(/[^a-z0-9-]/g, '-');
                    return { name: f.gpuCount > 1 ? `${base}-${i}` : base, deviceName: f.gpu };
                  }) } : {}),
              disks,
              interfaces: [
                bridged
                  ? { name: f.network, bridge: {}, ...(f.mac ? { macAddress: f.mac } : {}) }
                  : { name: 'default', masquerade: {} },
              ],
            },
          },
          networks: [bridged ? { name: f.network, multus: { networkName: f.network } } : { name: 'default', pod: {} }],
          volumes: [
            { name: 'root', dataVolume: { name: `${f.name}-root` } },
            ...(f.dataDisk ? [{ name: 'data', persistentVolumeClaim: { claimName: `${f.name}-data` } }] : []),
            { name: 'cloudinit', cloudInitNoCloud: { userData, ...(networkData ? { networkData } : {}) } },
          ],
        },
      },
    },
  });
  return docs;
}

const PLURAL: Record<string, string> = {
  PersistentVolumeClaim: 'persistentvolumeclaims',
  VirtualMachine: 'virtualmachines',
  DataVolume: 'datavolumes',
  Secret: 'secrets',
  ConfigMap: 'configmaps',
};
function createPath(o: any, ns: string) {
  const plural = PLURAL[o?.kind];
  if (!plural) throw new Error(`Can't create kind ${o?.kind ?? '?'} from the wizard`);
  const [g, v] = (o.apiVersion as string).includes('/') ? o.apiVersion.split('/') : ['', o.apiVersion];
  return `${g ? `/apis/${g}/${v}` : `/api/${v}`}/namespaces/${o.metadata?.namespace ?? ns}/${plural}`;
}

/* ---------- UI ---------- */

function Field({ label, hint, children, wide }: { label: string; hint?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`field ${wide ? 'wide' : ''}`}>
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function Wizard({ ctx, ns, vms, nodes, onClose, onCreated }: {
  ctx: string;
  ns: string;
  vms: VM[];
  nodes: Node[];
  onClose: () => void;
  onCreated: (name: string) => void;
}) {
  const [step, setStep] = useState(0);
  const [copyFrom, setCopyFrom] = useState('');
  const [f, setF] = useState<Form>(() => ({ ...DEFAULTS, name: nextName(vms), mac: nextMac(vms), ip: nextIp(vms) }));
  const [yaml, setYaml] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<string[]>([]);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => (setF((o) => ({ ...o, [k]: v })), setYaml(undefined));

  const nadsQ = useQuery({
    queryKey: ['nads', ctx, ns],
    queryFn: () => k8s<{ items: NAD[] }>(ctx, `/apis/k8s.cni.cncf.io/v1/namespaces/${ns}/network-attachment-definitions`),
    retry: false,
  });
  const nads = nadsQ.data?.items ?? [];
  const scs = useQuery({
    queryKey: ['storageclasses', ctx],
    queryFn: () => k8s<{ items: KObj[] }>(ctx, '/apis/storage.k8s.io/v1/storageclasses'),
    retry: false,
  });
  const secrets = useQuery({
    queryKey: ['secrets', ctx, ns],
    queryFn: () => k8s<{ items: KObj[] }>(ctx, `/api/v1/namespaces/${ns}/secrets`),
    retry: false,
  });
  const pvcs = useQuery({
    queryKey: ['pvcs', ctx, ns],
    queryFn: () => k8s<{ items: KObj[] }>(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims`),
    retry: false,
  });

  // GPUs and other devices the nodes offer (nvidia.com/L40S …), with how many are free in total.
  const devices = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of nodes)
      for (const [k, v] of Object.entries(n.status?.allocatable ?? {}))
        if (k.includes('/') && !k.startsWith('devices.kubevirt.io/') && !k.startsWith('hugepages') && v !== '0') m.set(k, (m.get(k) ?? 0) + Number(v));
    return [...m];
  }, [nodes]);
  const maxCores = Math.max(0, ...nodes.map((n) => Number(n.status?.allocatable?.cpu ?? 0)));
  const maxMemGi = Math.max(0, ...nodes.map((n) => Math.floor((bytes(n.status?.allocatable?.memory) ?? 0) / 2 ** 30)));
  const defaultSc = scs.data?.items.find((s) => s.metadata.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true')?.metadata.name;

  // Problems that block the step (shown under the step, Next disabled).
  const problems: Record<number, string[]> = {
    0: [
      !NAME_RE.test(f.name) && 'Name: lowercase letters, digits and dashes, starting and ending with a letter or digit',
      vms.some((v) => v.metadata.name === f.name) && `A VM named ${f.name} already exists`,
    ].filter(Boolean) as string[],
    1: [f.cores < 1 && 'At least 1 core', f.memGi < 1 && 'At least 1 GiB of memory'].filter(Boolean) as string[],
    2: [
      ['s3', 'http', 'registry'].includes(f.source) && !f.url.trim() && 'Image URL is required',
      f.source === 'pvc' && !f.pvc && 'Pick the PVC to clone',
      f.rootGi < 1 && 'Root disk size must be at least 1 GiB',
      f.dataDisk && f.dataGi < 1 && 'Data disk size must be at least 1 GiB',
    ].filter(Boolean) as string[],
    3: [
      !!f.network && f.mac && !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(f.mac) && 'MAC address looks wrong (aa:bb:cc:dd:ee:ff)',
      !!f.network && f.ipMode === 'static' && !/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(f.ip) && 'IP must be in CIDR form, e.g. 10.20.0.13/24',
      !!f.network && f.mac && vms.some((v) => (v.spec?.template?.spec?.domain?.devices?.interfaces ?? []).some((i: any) => i.macAddress?.toLowerCase() === f.mac.toLowerCase())) && `MAC ${f.mac} is already used by another VM`,
      !!f.network && f.ipMode === 'static' && vms.some((v) => staticAddrs(v).some((a) => a.split('/')[0] === f.ip.split('/')[0])) && `IP ${f.ip.split('/')[0]} is already used by another VM`,
    ].filter(Boolean) as string[],
    4: [
      !f.user.trim() && 'User name is required',
      f.auth === 'hash' && f.hash && !f.hash.startsWith('$') && 'Hashed password should look like $6$salt$… (mkpasswd -m sha-512)',
      f.auth === 'none' && !f.sshKey.trim() && 'Without a password, add an SSH key or you won\'t be able to log in',
    ].filter(Boolean) as string[],
    5: [],
  };
  const stepOk = (i: number) => !problems[i]?.length;

  const applyCopy = (name: string) => {
    setCopyFrom(name);
    const vm = vms.find((v) => v.metadata.name === name);
    setF(vm ? fromVm(vm, vms) : { ...DEFAULTS, name: nextName(vms), mac: nextMac(vms), ip: nextIp(vms) });
    setYaml(undefined);
  };

  const generated = useMemo(() => manifests(f, ns).map((d) => stringify(d)).join('---\n'), [f, ns]);
  const text = yaml ?? generated;

  const create = async () => {
    setBusy(true);
    setErr(undefined);
    const ok: string[] = [];
    try {
      const docs = parseAllDocuments(text).map((d) => {
        if (d.errors.length) throw new Error(`YAML: ${d.errors[0].message}`);
        return d.toJSON();
      }).filter(Boolean);
      let vmName = f.name;
      for (const o of docs) {
        await k8s(ctx, createPath(o, ns), { method: 'POST', body: JSON.stringify(o) });
        ok.push(`${o.kind} ${o.metadata?.name}`);
        if (o.kind === 'VirtualMachine') vmName = o.metadata.name;
      }
      setDone(ok);
      onCreated(vmName);
    } catch (e: any) {
      setDone(ok);
      setErr(`${e.message}${ok.length ? ` — already created: ${ok.join(', ')} (delete or reuse them before retrying)` : ''}`);
    } finally {
      setBusy(false);
    }
  };

  const num = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => set(k, Number(e.target.value) as any);
  const txt = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => set(k, e.target.value as any);
  const chk = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => set(k, e.target.checked as any);

  return (
    <div className="modal-backdrop">
      <div className="wizard" role="dialog" aria-label="New virtual machine">
        <div className="dialog-head">
          <h2>New virtual machine</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close"><IconX /></button>
        </div>

        <div className="wizard-main">
          <ol className="steps">
            {STEPS.map((s, i) => (
              <li key={s}>
                <button className={`${i === step ? 'active' : ''} ${i < step ? 'done' : ''}`} onClick={() => setStep(i)} disabled={i > step && !STEPS.slice(0, i).every((_, j) => stepOk(j))}>
                  <span className="step-n">{i + 1}</span>{s}
                </button>
              </li>
            ))}
          </ol>

          <div className="wizard-body">
            {step === 0 && (
              <div className="form-grid">
                <Field label="Start from" hint="Copy sizes, image, network and user from an existing VM; name, MAC and IP are picked fresh." wide>
                  <select value={copyFrom} onChange={(e) => applyCopy(e.target.value)}>
                    <option value="">KorePilot Ubuntu defaults (like ubuntu0 / ubuntu1)</option>
                    {vms.map((v) => <option key={v.metadata.name} value={v.metadata.name}>Copy of {v.metadata.name}</option>)}
                  </select>
                </Field>
                <Field label="Name" hint={`Also names its disks: ${f.name || '…'}-root, ${f.name || '…'}-data`}>
                  <input value={f.name} onChange={txt('name')} autoFocus />
                </Field>
                <Field label="Namespace"><input value={ns} disabled /></Field>
                <Field label="Run strategy" hint={{
                  Always: 'Started now and kept running (restarted if it stops or crashes)',
                  Halted: 'Created stopped; start it later',
                  RerunOnFailure: 'Started now; restarted only if it fails',
                  Manual: 'Started and stopped only by hand',
                }[f.runStrategy]}>
                  <select value={f.runStrategy} onChange={txt('runStrategy')}>
                    <option>Always</option><option>Halted</option><option>RerunOnFailure</option><option>Manual</option>
                  </select>
                </Field>
                <Field label="Eviction strategy" hint="None: local disks, no live migration; don't block node drains">
                  <select value={f.eviction} onChange={txt('eviction')}>
                    <option>None</option><option>LiveMigrate</option><option>LiveMigrateIfPossible</option><option>External</option>
                  </select>
                </Field>
                <Field label="Shutdown grace (s)" hint="Time for a clean ACPI shutdown before the VM is killed">
                  <input type="number" min={0} value={f.grace} onChange={num('grace')} />
                </Field>
              </div>
            )}

            {step === 1 && (
              <div className="form-grid">
                <Field label="vCPU cores" hint={maxCores ? `Largest node: ${maxCores} cores` : undefined}>
                  <input type="number" min={1} value={f.cores} onChange={num('cores')} />
                </Field>
                <Field label="Memory (GiB)" hint={maxMemGi ? `Largest node: ${maxMemGi} GiB` : undefined}>
                  <input type="number" min={1} value={f.memGi} onChange={num('memGi')} />
                </Field>
                <Field label="CPU model" hint="host-passthrough: fastest, but the VM can only move to identical hosts">
                  <select value={f.cpuModel} onChange={txt('cpuModel')}>
                    <option value="host-passthrough">host-passthrough</option>
                    <option value="host-model">host-model</option>
                    <option value="">cluster default</option>
                  </select>
                </Field>
                <Field label="Firmware">
                  <select value={f.efi ? (f.secureBoot ? 'sb' : 'efi') : 'bios'} onChange={(e) => (set('efi', e.target.value !== 'bios'), set('secureBoot', e.target.value === 'sb'))}>
                    <option value="efi">UEFI</option><option value="sb">UEFI + Secure Boot</option><option value="bios">BIOS</option>
                  </select>
                </Field>
                <Field label="GPU" hint={devices.length ? 'Passed through to the VM (claims whole cards)' : 'No GPUs or devices advertised by the nodes'}>
                  <select value={f.gpu} onChange={txt('gpu')} disabled={!devices.length}>
                    <option value="">None</option>
                    {devices.map(([k, n]) => <option key={k} value={k}>{k} ({n} on the cluster)</option>)}
                  </select>
                </Field>
                {f.gpu && (
                  <Field label="GPU count">
                    <input type="number" min={1} max={devices.find(([k]) => k === f.gpu)?.[1]} value={f.gpuCount} onChange={num('gpuCount')} />
                  </Field>
                )}
                <label className="check wide">
                  <input type="checkbox" checked={f.perf} onChange={chk('perf')} />
                  <span>
                    Performance tuning
                    <small>I/O threads, one virtio queue per vCPU for disks and NIC, no host page cache (cache=none, io=native), own I/O thread for the data disk</small>
                  </span>
                </label>
              </div>
            )}

            {step === 2 && (
              <div className="form-grid">
                <Field label="Root disk source" hint="Imported by CDI into a new block volume owned by the VM (deleted with it)">
                  <select value={f.source} onChange={txt('source')}>
                    <option value="s3">S3 object (cloud image)</option>
                    <option value="http">HTTP(S) URL</option>
                    <option value="registry">Container registry (containerDisk image)</option>
                    <option value="pvc">Clone an existing PVC</option>
                    <option value="blank">Blank disk</option>
                  </select>
                </Field>
                <Field label="Root disk size (GiB)" hint="cloud-init grows / to this at first boot">
                  <input type="number" min={1} value={f.rootGi} onChange={num('rootGi')} />
                </Field>
                {['s3', 'http', 'registry'].includes(f.source) && (
                  <Field label={f.source === 'registry' ? 'Image' : 'Image URL'} wide hint={f.source === 's3' ? 'Path-style: <endpoint>/<bucket>/<key>' : undefined}>
                    <input value={f.url} onChange={txt('url')} className="mono" />
                  </Field>
                )}
                {(f.source === 's3' || f.source === 'http') && (
                  <Field label="Credentials secret" hint={f.source === 's3' ? 'Secret with accessKeyId / secretKey' : 'Optional: accessKeyId / secretKey for basic auth'}>
                    <input value={f.secret} onChange={txt('secret')} list="wz-secrets" />
                    <datalist id="wz-secrets">{secrets.data?.items.map((s) => <option key={s.metadata.name} value={s.metadata.name} />)}</datalist>
                  </Field>
                )}
                {f.source === 'pvc' && (
                  <Field label="PVC to clone">
                    <select value={f.pvc} onChange={txt('pvc')}>
                      <option value="">Choose…</option>
                      {pvcs.data?.items.map((p) => <option key={p.metadata.name}>{p.metadata.name}</option>)}
                    </select>
                  </Field>
                )}
                <Field label="Storage class" hint={defaultSc ? `Empty = cluster default (${defaultSc})` : 'Empty = cluster default'}>
                  <select value={f.storageClass} onChange={txt('storageClass')}>
                    <option value="">Cluster default{defaultSc ? ` (${defaultSc})` : ''}</option>
                    {scs.data?.items.map((s) => <option key={s.metadata.name}>{s.metadata.name}</option>)}
                  </select>
                </Field>
                <label className="check wide">
                  <input type="checkbox" checked={f.dataDisk} onChange={chk('dataDisk')} />
                  <span>
                    Data disk
                    <small>Raw block PVC <code>{f.name || '…'}-data</code>, seen in the guest as <code>/dev/disk/by-id/virtio-data</code>. Kept if the VM is deleted.</small>
                  </span>
                </label>
                {f.dataDisk && (
                  <Field label="Data disk size (GiB)">
                    <input type="number" min={1} value={f.dataGi} onChange={num('dataGi')} />
                  </Field>
                )}
              </div>
            )}

            {step === 3 && (
              <div className="form-grid">
                <Field label="Network" hint={f.network ? 'Bridged onto the node network: the VM gets its own MAC and IP on it' : 'NAT behind the pod IP; reachable from the cluster only through services'}>
                  <select value={f.network} onChange={txt('network')}>
                    {nads.map((n) => <option key={n.metadata.name} value={n.metadata.name}>{n.metadata.name} (bridge)</option>)}
                    {!nads.some((n) => n.metadata.name === f.network) && f.network && <option value={f.network}>{f.network}</option>}
                    <option value="">Pod network (masquerade)</option>
                  </select>
                </Field>
                {f.network && (
                  <>
                    <Field label="MAC address" hint="Fixed, so the guest's network config can match it">
                      <input value={f.mac} onChange={txt('mac')} className="mono" />
                    </Field>
                    <Field label="Addressing">
                      <select value={f.ipMode} onChange={txt('ipMode')}>
                        <option value="static">Static (cloud-init)</option>
                        <option value="dhcp">DHCP / guest default</option>
                      </select>
                    </Field>
                    {f.ipMode === 'static' && (
                      <>
                        <Field label="IP address / prefix"><input value={f.ip} onChange={txt('ip')} className="mono" /></Field>
                        <Field label="Gateway"><input value={f.gateway} onChange={txt('gateway')} className="mono" /></Field>
                        <Field label="DNS servers" hint="Comma separated"><input value={f.dns} onChange={txt('dns')} className="mono" /></Field>
                        <Field label="Guest NIC name"><input value={f.nic} onChange={txt('nic')} className="mono" /></Field>
                      </>
                    )}
                  </>
                )}
              </div>
            )}

            {step === 4 && (
              <div className="form-grid">
                <Field label="User" hint="Created by cloud-init with passwordless sudo">
                  <input value={f.user} onChange={txt('user')} />
                </Field>
                <Field label="Password">
                  <select value={f.auth} onChange={txt('auth')}>
                    <option value="hash">Hashed password</option>
                    <option value="plain">Plain password</option>
                    <option value="none">No password (SSH key only)</option>
                  </select>
                </Field>
                {f.auth === 'hash' && (
                  <Field label="Password hash" wide hint={<>Generate with <code>mkpasswd -m sha-512</code>. {copyFrom ? `Copied from ${copyFrom}.` : 'Tip: “Copy of ubuntu0” on the first step reuses its password.'}</>}>
                    <input value={f.hash} onChange={txt('hash')} className="mono" placeholder="$6$salt$…" />
                  </Field>
                )}
                {f.auth === 'plain' && (
                  <Field label="Plain password" wide hint="Stored as-is in the VM spec (anyone who can read the VM sees it). Prefer a hash.">
                    <input type="password" value={f.plain} onChange={txt('plain')} />
                  </Field>
                )}
                <Field label="SSH authorized keys" wide hint="One per line (optional)">
                  <textarea rows={3} value={f.sshKey} onChange={txt('sshKey')} className="mono" placeholder="ssh-ed25519 AAAA… you@host" />
                </Field>
                <label className="check wide">
                  <input type="checkbox" checked={f.sshPwauth} onChange={chk('sshPwauth')} />
                  <span>Allow SSH password login <small>Cloud images disable it by default</small></span>
                </label>
              </div>
            )}

            {step === 5 && (
              <div className="review">
                <div className="review-sum">
                  <b>{f.name}</b> · {f.cores} vCPU · {f.memGi} GiB{f.gpu && ` · ${f.gpuCount}× ${f.gpu.split('/')[1]}`} · root {f.rootGi} GiB{f.dataDisk && ` + data ${f.dataGi} GiB`}
                  {' · '}{f.network ? `${f.network}${f.ipMode === 'static' ? ` ${f.ip}` : ''}` : 'pod network'} · {f.runStrategy === 'Always' ? 'starts right away' : f.runStrategy}
                </div>
                <div className="review-head">
                  <span className="muted sub">This is what will be created. You can edit it; changes in the form reset it.</span>
                  {yaml !== undefined && <button className="linkish" onClick={() => setYaml(undefined)}>Reset to form</button>}
                </div>
                <textarea className="yaml-edit mono" spellCheck={false} value={text} onChange={(e) => setYaml(e.target.value)} />
                {done.length > 0 && !err && <p className="ok">Created {done.join(', ')}.</p>}
              </div>
            )}

            {problems[step]?.length > 0 && (
              <ul className="problems">{problems[step].map((p) => <li key={p}>{p}</li>)}</ul>
            )}
            {err && <p className="err">{err}</p>}
          </div>
        </div>

        <div className="dialog-foot">
          <button className="btn" onClick={onClose}>Cancel</button>
          <span className="spacer" />
          {step > 0 && <button className="btn" onClick={() => setStep(step - 1)}>Back</button>}
          {step < STEPS.length - 1 ? (
            <button className="btn btn-primary" disabled={!stepOk(step)} onClick={() => setStep(step + 1)}>Next</button>
          ) : (
            <button className="btn btn-primary" disabled={busy || !STEPS.every((_, i) => stepOk(i))} onClick={create}>
              {busy ? 'Creating…' : 'Create VM'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
