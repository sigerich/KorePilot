// "New virtual machine" wizard. Defaults follow iaas/korepilot-virt/samples/korepilot-ubuntu{0,1}.yaml:
// Ubuntu cloud image imported by CDI into a block PVC, optional raw block data disk, bridge on br-vm with a
// fixed MAC + static IP via cloud-init, a sudo user, tuned virtio disks/NICs, optional GPU.
// The last step shows the generated YAML (editable); Create POSTs each document in order.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { parse, parseAllDocuments, stringify } from 'yaml';
import { IconX } from './Icons';
import { k8s, KObj } from './k8s';
import type { NAD } from './Network';
import type { Node } from './Nodes';
import { bytes, VM } from './vm';
import { DEFAULT_IMAGE_URL, DEFAULT_S3_SECRET, DV, dvGi, dvSource, DvSourceKind, HttpHint, ImageUrlInput, usersOf } from './Storage';
import { sourceDefaults, storedName, useImages } from './images';
import { Field } from './ui';
import { t, tOpt } from './i18n';

type Source = DvSourceKind | 'dv'; // dv = an existing DataVolume, cloned or attached as is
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
  dv: string;
  dvMode: 'clone' | 'attach';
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
  url: DEFAULT_IMAGE_URL,
  secret: DEFAULT_S3_SECRET,
  pvc: '',
  dv: '',
  dvMode: 'clone',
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

export function staticAddrs(vm: VM): string[] {
  const eth = cloudInit(vm).net?.ethernets ?? {};
  return Object.values(eth).flatMap((e: any) => e?.addresses ?? []);
}

export function nextName(vms: VM[], base = 'ubuntu') {
  const taken = new Set(vms.map((v) => v.metadata.name));
  for (let i = 0; ; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
}

export function nextMac(vms: VM[]) {
  const macs = vms.flatMap((v) => (v.spec?.template?.spec?.domain?.devices?.interfaces ?? []).map((i: any) => i.macAddress).filter(Boolean)) as string[];
  if (!macs.length) return '02:00:00:00:01:01';
  const n = Math.max(...macs.map((m) => parseInt(m.replace(/:/g, ''), 16))) + 1;
  return n.toString(16).padStart(12, '0').match(/../g)!.join(':');
}

export function nextIp(vms: VM[], fallback = '10.20.0.11/24') {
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
  // A VM that runs on a standalone DataVolume: offer to clone that one (attaching it twice can't work).
  const attachedDv: string | undefined = vm.spec?.dataVolumeTemplates?.length ? undefined : vols.find((v) => v.name === 'root')?.dataVolume?.name;
  const sourceKind: Source = attachedDv ? 'dv' : src.s3 ? 's3' : src.http ? 'http' : src.registry ? 'registry' : src.pvc ? 'pvc' : 'blank';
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
    dv: attachedDv ?? '',
    dvMode: 'clone',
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

  const attach = f.source === 'dv' && f.dvMode === 'attach';
  const source = f.source === 'dv' ? dvSource('pvc', { ...f, pvc: f.dv }, ns) : dvSource(f.source, f, ns);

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
      // Attached DataVolume: the VM uses it directly, so no template (and it isn't deleted with the VM).
      ...(attach ? {} : {
        dataVolumeTemplates: [
          {
            metadata: { name: `${f.name}-root` },
            spec: {
              source,
              storage: { volumeMode: 'Block', accessModes: ['ReadWriteOnce'], ...sc, resources: { requests: { storage: `${f.rootGi}Gi` } } },
            },
          },
        ],
      }),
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
            { name: 'root', dataVolume: { name: attach ? f.dv : `${f.name}-root` } },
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
  if (!plural) throw new Error(t("Can't create kind {kind} from the wizard", { kind: o?.kind ?? '?' }));
  const [g, v] = (o.apiVersion as string).includes('/') ? o.apiVersion.split('/') : ['', o.apiVersion];
  return `${g ? `/apis/${g}/${v}` : `/api/${v}`}/namespaces/${o.metadata?.namespace ?? ns}/${plural}`;
}

/* ---------- UI ---------- */

export function Wizard({ ctx, ns, vms, nodes, initialDv, onClose, onCreated }: {
  ctx: string;
  initialDv?: string; // #/new/<dv>: start with that DataVolume as root disk
  ns: string;
  vms: VM[];
  nodes: Node[];
  onClose: () => void;
  onCreated: (name: string) => void;
}) {
  const [step, setStep] = useState(0);
  const [copyFrom, setCopyFrom] = useState('');
  const [f, setF] = useState<Form>(() => ({
    ...DEFAULTS, name: nextName(vms), mac: nextMac(vms), ip: nextIp(vms),
    ...(initialDv ? { source: 'dv' as const, dv: initialDv } : {}),
  }));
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
  const dvsQ = useQuery({
    queryKey: ['dvs', ctx, ns],
    queryFn: () => k8s<{ items: DV[] }>(ctx, `/apis/cdi.kubevirt.io/v1beta1/namespaces/${ns}/datavolumes`),
    retry: false,
  });
  const dvs = dvsQ.data?.items ?? [];
  const selDv = dvs.find((d) => d.metadata.name === f.dv);
  const selDvUsers = selDv ? usersOf(selDv, vms) : [];
  // A clone can't be smaller than its source: grow the root size to fit the chosen DataVolume.
  const pickDv = (name: string) => {
    const gi = dvGi(dvs.find((d) => d.metadata.name === name));
    setF((o) => ({ ...o, dv: name, rootGi: Math.max(o.rootGi, gi) }));
    setYaml(undefined);
  };
  useEffect(() => {
    if (initialDv && dvsQ.data) pickDv(initialDv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDv, !!dvsQ.data]);
  // KorePilot's image store: the http source starts on it.
  const store = useImages();
  const fromStore = f.source === 'http' ? storedName(store.data, f.url) : undefined;
  const setSource = (source: Source) => (setF((o) => ({ ...o, source, ...sourceDefaults(source, store.data) })), setYaml(undefined));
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
      !NAME_RE.test(f.name) && t('Name: lowercase letters, digits and dashes, starting and ending with a letter or digit'),
      vms.some((v) => v.metadata.name === f.name) && t('A VM named {name} already exists', { name: f.name }),
    ].filter(Boolean) as string[],
    1: [f.cores < 1 && t('At least 1 core'), f.memGi < 1 && t('At least 1 GiB of memory')].filter(Boolean) as string[],
    2: [
      ['s3', 'http', 'registry'].includes(f.source) && !f.url.trim() && t('Image URL is required'),
      f.source === 'pvc' && !f.pvc && t('Pick the PVC to clone'),
      f.source === 'dv' && !f.dv && t('Pick a DataVolume'),
      f.source === 'dv' && f.dvMode === 'attach' && selDvUsers.length > 0 && t('{name} is already the disk of {vm}: clone it instead', { name: f.dv, vm: selDvUsers.map((v) => v.metadata.name).join(', ') }),
      f.source === 'dv' && f.dvMode === 'clone' && selDv && f.rootGi < dvGi(selDv) && t('Root disk must be at least as big as the DataVolume ({n} GiB)', { n: dvGi(selDv) }),
      !(f.source === 'dv' && f.dvMode === 'attach') && f.rootGi < 1 && t('Root disk size must be at least 1 GiB'),
      f.dataDisk && f.dataGi < 1 && t('Data disk size must be at least 1 GiB'),
    ].filter(Boolean) as string[],
    3: [
      !!f.network && f.mac && !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(f.mac) && t('MAC address looks wrong (aa:bb:cc:dd:ee:ff)'),
      !!f.network && f.ipMode === 'static' && !/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(f.ip) && t('IP must be in CIDR form, e.g. 10.20.0.13/24'),
      !!f.network && f.mac && vms.some((v) => (v.spec?.template?.spec?.domain?.devices?.interfaces ?? []).some((i: any) => i.macAddress?.toLowerCase() === f.mac.toLowerCase())) && t('MAC {mac} is already used by another VM', { mac: f.mac }),
      !!f.network && f.ipMode === 'static' && vms.some((v) => staticAddrs(v).some((a) => a.split('/')[0] === f.ip.split('/')[0])) && t('IP {ip} is already used by another VM', { ip: f.ip.split('/')[0] }),
    ].filter(Boolean) as string[],
    4: [
      !f.user.trim() && t('User name is required'),
      f.auth === 'hash' && f.hash && !f.hash.startsWith('$') && t('Hashed password should look like $6$salt$… (mkpasswd -m sha-512)'),
      f.auth === 'none' && !f.sshKey.trim() && t("Without a password, add an SSH key or you won't be able to log in"),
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
      setErr(`${e.message}${ok.length ? ` — ${t('already created: {list} (delete or reuse them before retrying)', { list: ok.join(', ') })}` : ''}`);
    } finally {
      setBusy(false);
    }
  };

  const num = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => set(k, Number(e.target.value) as any);
  const txt = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => set(k, e.target.value as any);
  const chk = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => set(k, e.target.checked as any);

  return (
    <div className="modal-backdrop">
      <div className="wizard" role="dialog" aria-label={t('New virtual machine')}>
        <div className="dialog-head">
          <h2>{t('New virtual machine')}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>

        <div className="wizard-main">
          <ol className="steps">
            {STEPS.map((s, i) => (
              <li key={s}>
                <button className={`${i === step ? 'active' : ''} ${i < step ? 'done' : ''}`} onClick={() => setStep(i)} disabled={i > step && !STEPS.slice(0, i).every((_, j) => stepOk(j))}>
                  <span className="step-n">{i + 1}</span>{t(s)}
                </button>
              </li>
            ))}
          </ol>

          <div className="wizard-body">
            {step === 0 && (
              <div className="form-grid">
                <Field label={t('Start from')} hint={t('Copy sizes, image, network and user from an existing VM; name, MAC and IP are picked fresh.')} wide>
                  <select value={copyFrom} onChange={(e) => applyCopy(e.target.value)}>
                    <option value="">{t('KorePilot Ubuntu defaults (like ubuntu0 / ubuntu1)')}</option>
                    {vms.map((v) => <option key={v.metadata.name} value={v.metadata.name}>{t('Copy of {name}', { name: v.metadata.name })}</option>)}
                  </select>
                </Field>
                <Field label={t('Name')} hint={t('Also names its disks: {a}-root, {a}-data', { a: f.name || '…' })}>
                  <input value={f.name} onChange={txt('name')} autoFocus />
                </Field>
                <Field label={t('Namespace')}><input value={ns} disabled /></Field>
                <Field label={t('Run strategy')} hint={tOpt({
                  Always: 'Started now and kept running (restarted if it stops or crashes)',
                  Halted: 'Created stopped; start it later',
                  RerunOnFailure: 'Started now; restarted only if it fails',
                  Manual: 'Started and stopped only by hand',
                }[f.runStrategy])}>
                  <select value={f.runStrategy} onChange={txt('runStrategy')}>
                    <option>Always</option><option>Halted</option><option>RerunOnFailure</option><option>Manual</option>
                  </select>
                </Field>
                <Field label={t('Eviction strategy')} hint={t("None: local disks, no live migration; don't block node drains")}>
                  <select value={f.eviction} onChange={txt('eviction')}>
                    <option>None</option><option>LiveMigrate</option><option>LiveMigrateIfPossible</option><option>External</option>
                  </select>
                </Field>
                <Field label={t('Shutdown grace (s)')} hint={t('Time for a clean ACPI shutdown before the VM is killed')}>
                  <input type="number" min={0} value={f.grace} onChange={num('grace')} />
                </Field>
              </div>
            )}

            {step === 1 && (
              <div className="form-grid">
                <Field label={t('vCPU cores')} hint={maxCores ? t('Largest node: {n} cores', { n: maxCores }) : undefined}>
                  <input type="number" min={1} value={f.cores} onChange={num('cores')} />
                </Field>
                <Field label={t('Memory (GiB)')} hint={maxMemGi ? t('Largest node: {n} GiB', { n: maxMemGi }) : undefined}>
                  <input type="number" min={1} value={f.memGi} onChange={num('memGi')} />
                </Field>
                <Field label={t('CPU model')} hint={t('host-passthrough: fastest, but the VM can only move to identical hosts')}>
                  <select value={f.cpuModel} onChange={txt('cpuModel')}>
                    <option value="host-passthrough">host-passthrough</option>
                    <option value="host-model">host-model</option>
                    <option value="">{t('cluster default')}</option>
                  </select>
                </Field>
                <Field label={t('Firmware')}>
                  <select value={f.efi ? (f.secureBoot ? 'sb' : 'efi') : 'bios'} onChange={(e) => (set('efi', e.target.value !== 'bios'), set('secureBoot', e.target.value === 'sb'))}>
                    <option value="efi">UEFI</option><option value="sb">UEFI + Secure Boot</option><option value="bios">BIOS</option>
                  </select>
                </Field>
                <Field label="GPU" hint={devices.length ? t('Passed through to the VM (claims whole cards)') : t('No GPUs or devices advertised by the nodes')}>
                  <select value={f.gpu} onChange={txt('gpu')} disabled={!devices.length}>
                    <option value="">{t('None')}</option>
                    {devices.map(([k, n]) => <option key={k} value={k}>{t('{k} ({n} on the cluster)', { k, n })}</option>)}
                  </select>
                </Field>
                {f.gpu && (
                  <Field label={t('GPU count')}>
                    <input type="number" min={1} max={devices.find(([k]) => k === f.gpu)?.[1]} value={f.gpuCount} onChange={num('gpuCount')} />
                  </Field>
                )}
                <label className="check wide">
                  <input type="checkbox" checked={f.perf} onChange={chk('perf')} />
                  <span>
                    {t('Performance tuning')}
                    <small>{t('I/O threads, one virtio queue per vCPU for disks and NIC, no host page cache (cache=none, io=native), own I/O thread for the data disk')}</small>
                  </span>
                </label>
              </div>
            )}

            {step === 2 && (
              <div className="form-grid">
                <Field
                  label={t('Root disk source')}
                  hint={f.source === 'dv' && f.dvMode === 'attach'
                    ? t('The VM uses this disk itself: not copied, and kept if the VM is deleted')
                    : t('Imported by CDI into a new block volume owned by the VM (deleted with it)')}
                >
                  <select value={f.source} onChange={(e) => setSource(e.target.value as Source)}>
                    <option value="s3">{t('S3 object (cloud image)')}</option>
                    <option value="http">{t('HTTP(S) URL (KorePilot images)')}</option>
                    <option value="dv">{t('Existing DataVolume')}</option>
                    {/* Other CDI sources are off for now; still shown when cloning a VM built from one. */}
                    {f.source === 'registry' && <option value="registry">{t('Container registry (containerDisk image)')}</option>}
                    {f.source === 'pvc' && <option value="pvc">{t('Clone an existing PVC')}</option>}
                    {f.source === 'blank' && <option value="blank">{t('Blank disk')}</option>}
                  </select>
                </Field>
                {!(f.source === 'dv' && f.dvMode === 'attach') && (
                  <Field label={t('Root disk size (GiB)')} hint={t('cloud-init grows / to this at first boot')}>
                    <input type="number" min={1} value={f.rootGi} onChange={num('rootGi')} />
                  </Field>
                )}
                {f.source === 'dv' && (
                  <>
                    <Field
                      label={t('DataVolume')}
                      hint={selDv && selDv.status?.phase !== 'Succeeded' ? t('Not imported yet ({phase}): the VM waits for it', { phase: selDv.status?.phase ?? '?' }) : undefined}
                    >
                      <select value={f.dv} onChange={(e) => pickDv(e.target.value)}>
                        <option value="">{dvsQ.error ? t('DataVolumes not available') : t('Choose…')}</option>
                        {dvs.map((d) => {
                          const users = usersOf(d, vms).map((v) => v.metadata.name);
                          return (
                            <option key={d.metadata.name} value={d.metadata.name}>
                              {d.metadata.name} · {dvGi(d)} GiB · {d.status?.phase ?? '?'}{users.length ? ` · ${t('used by {vm}', { vm: users.join(', ') })}` : ''}
                            </option>
                          );
                        })}
                        {f.dv && !selDv && <option value={f.dv}>{f.dv}</option>}
                      </select>
                    </Field>
                    <Field
                      label={t('Use it how')}
                      hint={f.dvMode === 'clone'
                        ? t('The VM gets its own copy; the DataVolume stays a reusable image')
                        : t('One VM only; changes go straight to this DataVolume')}
                    >
                      <select value={f.dvMode} onChange={txt('dvMode')}>
                        <option value="clone">{t('Clone it (recommended)')}</option>
                        <option value="attach">{t('Use it directly')}</option>
                      </select>
                    </Field>
                  </>
                )}
                {['s3', 'http', 'registry'].includes(f.source) && (
                  <Field
                    label={f.source === 'registry' ? t('Image') : t('Image URL')}
                    wide
                    hint={f.source === 's3' ? t('Path-style: <endpoint>/<bucket>/<key>') : f.source === 'http' ? <HttpHint store={store.data} fromStore={fromStore} /> : undefined}
                  >
                    <ImageUrlInput id="wz-urls" source={f.source} url={f.url} setUrl={(u) => set('url', u)} store={store.data} suggestions={[DEFAULT_IMAGE_URL]} />
                  </Field>
                )}
                {(f.source === 's3' || (f.source === 'http' && !fromStore)) && (
                  <Field label={t('Credentials secret')} hint={f.source === 's3' ? t('Secret with accessKeyId / secretKey') : t('Optional: accessKeyId / secretKey for basic auth')}>
                    <input value={f.secret} onChange={txt('secret')} list="wz-secrets" />
                    <datalist id="wz-secrets">{secrets.data?.items.map((s) => <option key={s.metadata.name} value={s.metadata.name} />)}</datalist>
                  </Field>
                )}
                {f.source === 'pvc' && (
                  <Field label={t('PVC to clone')}>
                    <select value={f.pvc} onChange={txt('pvc')}>
                      <option value="">{t('Choose…')}</option>
                      {pvcs.data?.items.map((p) => <option key={p.metadata.name}>{p.metadata.name}</option>)}
                    </select>
                  </Field>
                )}
                <Field label={t('Storage class')} hint={defaultSc ? t('Empty = cluster default ({sc})', { sc: defaultSc }) : t('Empty = cluster default')}>
                  <select value={f.storageClass} onChange={txt('storageClass')}>
                    <option value="">{t('Cluster default')}{defaultSc ? ` (${defaultSc})` : ''}</option>
                    {scs.data?.items.map((s) => <option key={s.metadata.name}>{s.metadata.name}</option>)}
                  </select>
                </Field>
                <label className="check wide">
                  <input type="checkbox" checked={f.dataDisk} onChange={chk('dataDisk')} />
                  <span>
                    {t('Data disk')}
                    <small>
                      {t('Raw block PVC')} <code>{f.name || '…'}-data</code>{t(', seen in the guest as')} <code>/dev/disk/by-id/virtio-data</code>.{' '}
                      {t('Kept if the VM is deleted.')}
                    </small>
                  </span>
                </label>
                {f.dataDisk && (
                  <Field label={t('Data disk size (GiB)')}>
                    <input type="number" min={1} value={f.dataGi} onChange={num('dataGi')} />
                  </Field>
                )}
              </div>
            )}

            {step === 3 && (
              <div className="form-grid">
                <Field label={t('Network')} hint={f.network ? t('Bridged onto the node network: the VM gets its own MAC and IP on it') : t('NAT behind the pod IP; reachable from the cluster only through services')}>
                  <select value={f.network} onChange={txt('network')}>
                    {nads.map((n) => <option key={n.metadata.name} value={n.metadata.name}>{n.metadata.name} ({t('bridge')})</option>)}
                    {!nads.some((n) => n.metadata.name === f.network) && f.network && <option value={f.network}>{f.network}</option>}
                    <option value="">{t('Pod network (masquerade)')}</option>
                  </select>
                </Field>
                {f.network && (
                  <>
                    <Field label={t('MAC address')} hint={t("Fixed, so the guest's network config can match it")}>
                      <input value={f.mac} onChange={txt('mac')} className="mono" />
                    </Field>
                    <Field label={t('Addressing')}>
                      <select value={f.ipMode} onChange={txt('ipMode')}>
                        <option value="static">{t('Static (cloud-init)')}</option>
                        <option value="dhcp">{t('DHCP / guest default')}</option>
                      </select>
                    </Field>
                    {f.ipMode === 'static' && (
                      <>
                        <Field label={t('IP address / prefix')}><input value={f.ip} onChange={txt('ip')} className="mono" /></Field>
                        <Field label={t('Gateway')}><input value={f.gateway} onChange={txt('gateway')} className="mono" /></Field>
                        <Field label={t('DNS servers')} hint={t('Comma separated')}><input value={f.dns} onChange={txt('dns')} className="mono" /></Field>
                        <Field label={t('Guest NIC name')}><input value={f.nic} onChange={txt('nic')} className="mono" /></Field>
                      </>
                    )}
                  </>
                )}
              </div>
            )}

            {step === 4 && (
              <div className="form-grid">
                <Field label={t('User')} hint={t('Created by cloud-init with passwordless sudo')}>
                  <input value={f.user} onChange={txt('user')} />
                </Field>
                <Field label={t('Password')}>
                  <select value={f.auth} onChange={txt('auth')}>
                    <option value="hash">{t('Hashed password')}</option>
                    <option value="plain">{t('Plain password')}</option>
                    <option value="none">{t('No password (SSH key only)')}</option>
                  </select>
                </Field>
                {f.auth === 'hash' && (
                  <Field label={t('Password hash')} wide hint={<>{t('Generate with')} <code>mkpasswd -m sha-512</code>. {copyFrom ? t('Copied from {name}.', { name: copyFrom }) : t('Tip: “Copy of ubuntu0” on the first step reuses its password.')}</>}>
                    <input value={f.hash} onChange={txt('hash')} className="mono" placeholder="$6$salt$…" />
                  </Field>
                )}
                {f.auth === 'plain' && (
                  <Field label={t('Plain password')} wide hint={t('Stored as-is in the VM spec (anyone who can read the VM sees it). Prefer a hash.')}>
                    <input type="password" value={f.plain} onChange={txt('plain')} />
                  </Field>
                )}
                <Field label={t('SSH authorized keys')} wide hint={t('One per line (optional)')}>
                  <textarea rows={3} value={f.sshKey} onChange={txt('sshKey')} className="mono" placeholder="ssh-ed25519 AAAA… you@host" />
                </Field>
                <label className="check wide">
                  <input type="checkbox" checked={f.sshPwauth} onChange={chk('sshPwauth')} />
                  <span>{t('Allow SSH password login')} <small>{t('Cloud images disable it by default')}</small></span>
                </label>
              </div>
            )}

            {step === 5 && (
              <div className="review">
                <div className="review-sum">
                  <b>{f.name}</b> · {f.cores} vCPU · {f.memGi} GiB{f.gpu && ` · ${f.gpuCount}× ${f.gpu.split('/')[1]}`} · {t('root')} {f.source === 'dv' && f.dvMode === 'attach' ? f.dv : `${f.rootGi} GiB`}{f.dataDisk && ` + ${t('data')} ${f.dataGi} GiB`}
                  {' · '}{f.network ? `${f.network}${f.ipMode === 'static' ? ` ${f.ip}` : ''}` : t('pod network')} · {f.runStrategy === 'Always' ? t('starts right away') : f.runStrategy}
                </div>
                <div className="review-head">
                  <span className="muted sub">{t('This is what will be created. You can edit it; changes in the form reset it.')}</span>
                  {yaml !== undefined && <button className="linkish" onClick={() => setYaml(undefined)}>{t('Reset to form')}</button>}
                </div>
                <textarea className="yaml-edit mono" spellCheck={false} value={text} onChange={(e) => setYaml(e.target.value)} />
                {done.length > 0 && !err && <p className="ok">{t('Created {list}.', { list: done.join(', ') })}</p>}
              </div>
            )}

            {problems[step]?.length > 0 && (
              <ul className="problems">{problems[step].map((p) => <li key={p}>{p}</li>)}</ul>
            )}
            {err && <p className="err">{err}</p>}
          </div>
        </div>

        <div className="dialog-foot">
          <button className="btn" onClick={onClose}>{t('Cancel')}</button>
          <span className="spacer" />
          {step > 0 && <button className="btn" onClick={() => setStep(step - 1)}>{t('Back')}</button>}
          {step < STEPS.length - 1 ? (
            <button className="btn btn-primary" disabled={!stepOk(step)} onClick={() => setStep(step + 1)}>{t('Next')}</button>
          ) : (
            <button className="btn btn-primary" disabled={busy || !STEPS.every((_, i) => stepOk(i))} onClick={create}>
              {busy ? t('Creating…') : t('Create VM')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
