// "New virtual machine" wizard. Defaults follow the reference Ubuntu VMs (ubuntu0 / ubuntu1):
// Ubuntu cloud image imported by CDI into a block PVC, optional raw block data disk, bridge on br-vm with a
// fixed MAC + static IP via cloud-init, a sudo user, tuned virtio disks/NICs, optional GPU.
// The last step shows the generated YAML (editable); Create POSTs each document in order.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { parse, parseAllDocuments, stringify } from 'yaml';
import { IconX } from './Icons';
import { k8s, KObj, R, useWatchList } from './k8s';
import type { NAD } from './Network';
import type { Node } from './Nodes';
import { bytes, VM } from './vm';
import { defaultImageUrl, DEFAULT_S3_SECRET, DV, dvGi, dvSource, DvSourceKind, HttpHint, ImageUrlInput, usersOf } from './Storage';
import { sourceDefaults, storedName, useImages } from './images';
import { Field, HelpLink } from './ui';
import type { InstanceType, Preference } from './InstanceTypes';
import { t, tOpt } from './i18n';
import { parseTags, tagLabels, tagsOf, tagText } from './tags';

type Source = DvSourceKind | 'dv'; // dv = an existing DataVolume, cloned or attached as is
type Form = {
  name: string;
  tags: string; // as typed: "web, env=prod" (tags.ts)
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
  guestAgent: boolean; // cloud-init installs and starts qemu-guest-agent (guest OS info, users, consistent snapshots)
  eviction: string;
  grace: number;
  size: string; // '' = custom cores/memory, else an instancetype ref ("c/u1.large" cluster, "n/name" namespaced)
  profile: string; // '' = none (the wizard sets virtio etc. itself), else a preference ref, same encoding
  fwFromProfile: boolean; // firmware comes from the profile (else efi / secureBoot below)
  tpm: boolean; // keep the profile's vTPM (false writes tpm.enabled=false)
  virtioCd: boolean; // attach the virtio-win driver CD (Windows)
};

const DEFAULTS: Form = {
  name: '',
  tags: '',
  runStrategy: 'Always',
  cores: 20,
  memGi: 72,
  cpuModel: 'host-passthrough',
  efi: true,
  secureBoot: false,
  gpu: '',
  gpuCount: 1,
  source: 's3',
  url: '', // defaultImageUrl(ns), set in Wizard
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
  guestAgent: true,
  eviction: 'None',
  grace: 120,
  size: '',
  profile: '',
  fwFromProfile: false,
  tpm: true,
  virtioCd: false,
};

/* ---------- sizes (instancetypes) and OS profiles (preferences) ---------- */

const CLUSTER_IT = 'VirtualMachineClusterInstancetype';
const NS_IT = 'VirtualMachineInstancetype';
const CLUSTER_PREF = 'VirtualMachineClusterPreference';
const NS_PREF = 'VirtualMachinePreference';

/** "c/u1.large" -> { name, kind } for spec.instancetype / spec.preference. */
function ref(v: string, pref: boolean) {
  const [scope, ...rest] = v.split('/');
  const name = rest.join('/');
  return { name, kind: scope === 'n' ? (pref ? NS_PREF : NS_IT) : pref ? CLUSTER_PREF : CLUSTER_IT };
}
/** spec.instancetype / spec.preference of a VM -> "c/name" | "n/name" | "". */
function refOf(r: { name?: string; kind?: string } | undefined) {
  if (!r?.name) return '';
  return `${r.kind && !r.kind.toLowerCase().includes('cluster') ? 'n' : 'c'}/${r.name}`;
}

export const isWindowsPref = (p?: Preference, name = '') =>
  p?.metadata.labels?.['instancetype.kubevirt.io/os-type'] === 'windows' || ref(name, true).name.startsWith('windows');

/** What a preference asks for, as far as the wizard cares. */
function prefWants(p?: Preference) {
  const s = p?.spec ?? {};
  const efi = s.firmware?.preferredEfi;
  return {
    diskBus: (s.devices?.preferredDiskBus as string | undefined) ?? 'virtio',
    efi: !!efi || !!s.firmware?.preferredUseEfi,
    secureBoot: !!efi?.secureBoot || !!s.firmware?.preferredUseSecureBoot,
    persistentEfi: !!efi?.persistent,
    tpm: !!s.devices?.preferredTPM,
    persistentTpm: !!s.devices?.preferredTPM?.persistent,
    grace: s.preferredTerminationGracePeriodSeconds as number | undefined,
    minCpu: s.requirements?.cpu?.guest as number | undefined,
    minMem: s.requirements?.memory?.guest as string | undefined,
  };
}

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
    tags: tagsOf(vm).map(tagText).join(', '),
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
    size: refOf(vm.spec?.instancetype),
    profile: refOf(vm.spec?.preference),
    fwFromProfile: !!vm.spec?.preference && !d.firmware,
    tpm: d.devices?.tpm?.enabled !== false,
    virtioCd: vols.some((v) => v.name === 'virtio-drivers'),
  };
}

/* ---------- form -> manifests ---------- */

/** Context manifests() needs besides the form: the chosen profile and the KubeVirt version (driver CD tag). */
export type Extra = { profile?: Preference; kubevirtVersion?: string };

export function manifests(f: Form, ns: string, x: Extra = {}): object[] {
  const docs: object[] = [];
  const want = prefWants(x.profile);
  const win = !!f.profile && isWindowsPref(x.profile, f.profile);
  // With a profile, disk buses come from it (Windows: sata); the wizard only forces virtio without one.
  const bus = f.profile ? {} : { bus: 'virtio' };
  const virtioBus = !f.profile || want.diskBus === 'virtio';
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
  // The guest agent: cloud images don't ship it. The package doesn't always start itself, hence the runcmd.
  const agent = f.guestAgent
    ? { package_update: true, packages: ['qemu-guest-agent'], runcmd: [['systemctl', 'enable', '--now', 'qemu-guest-agent']] }
    : {};
  const userData = '#cloud-config\n' + stringify({ ...(f.sshPwauth ? { ssh_pwauth: true } : {}), users: [user], ...agent });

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
    { name: 'root', bootOrder: 1, disk: { ...bus }, ...perfDisk },
    // a dedicated I/O thread is virtio-only (KubeVirt rejects it on sata)
    ...(f.dataDisk ? [{ name: 'data', serial: 'data', disk: { ...bus }, ...perfDisk, ...(f.perf && virtioBus ? { dedicatedIOThread: true } : {}) }] : []),
    // Windows has no cloud-init: no NoCloud disk; the driver CD instead, when asked for
    ...(win ? [] : [{ name: 'cloudinit', disk: { ...bus } }]),
    ...(f.virtioCd ? [{ name: 'virtio-drivers', cdrom: { bus: 'sata' } }] : []),
  ];
  const firmware = f.profile && f.fwFromProfile ? {} : f.efi ? { firmware: { bootloader: { efi: { secureBoot: f.secureBoot } } } } : {};
  const tpm = f.profile && want.tpm && !f.tpm ? { tpm: { enabled: false } } : {};

  docs.push({
    apiVersion: 'kubevirt.io/v1',
    kind: 'VirtualMachine',
    metadata: {
      name: f.name,
      namespace: ns,
      ...(parseTags(f.tags).tags.length ? { labels: tagLabels(parseTags(f.tags).tags) } : {}),
    },
    spec: {
      runStrategy: f.runStrategy,
      ...(f.size ? { instancetype: ref(f.size, false) } : {}),
      ...(f.profile ? { preference: ref(f.profile, true) } : {}),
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
            ...firmware,
            ...(f.perf ? { ioThreadsPolicy: 'auto' } : {}),
            // a size (instancetype) owns vCPUs and memory: the VM may not set them too
            ...(f.size
              ? f.cpuModel ? { cpu: { model: f.cpuModel } } : {}
              : { cpu: { cores: f.cores, ...(f.cpuModel ? { model: f.cpuModel } : {}) }, memory: { guest: `${f.memGi}Gi` } }),
            devices: {
              ...tpm,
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
                  : { name: 'default', masquerade: {}, ...(f.mac ? { macAddress: f.mac } : {}) }, // fixed, or it changes at every start and the guest's network config no longer matches
              ],
            },
          },
          networks: [bridged ? { name: f.network, multus: { networkName: f.network } } : { name: 'default', pod: {} }],
          volumes: [
            { name: 'root', dataVolume: { name: attach ? f.dv : `${f.name}-root` } },
            ...(f.dataDisk ? [{ name: 'data', persistentVolumeClaim: { claimName: `${f.name}-data` } }] : []),
            ...(win ? [] : [{ name: 'cloudinit', cloudInitNoCloud: { userData, ...(networkData ? { networkData } : {}) } }]),
            ...(f.virtioCd ? [{ name: 'virtio-drivers', containerDisk: { image: `quay.io/kubevirt/virtio-container-disk:${x.kubevirtVersion ?? 'latest'}` } }] : []),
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

/** What a size needs from the nodes (only the demanding series need anything). */
function sizeNeeds(it: InstanceType) {
  const s = it.spec ?? {};
  return [
    s.cpu?.dedicatedCPUPlacement && t('dedicated CPUs'),
    s.memory?.hugepages?.pageSize && t('hugepages {size}', { size: s.memory.hugepages.pageSize }),
    ...(s.gpus ?? []).map((g) => g.deviceName),
  ].filter(Boolean) as string[];
}

/** Sizes grouped by series, general purpose first, smallest first within a series. */
function seriesOf(sizes: { v: string; o: InstanceType }[]) {
  const ORDER = ['u1', 'o1'];
  const m = new Map<string, { v: string; o: InstanceType }[]>();
  for (const x of sizes) {
    const prefix = x.v.startsWith('n/') ? '~ns' : x.o.metadata.name.split('.')[0];
    const label = x.v.startsWith('n/') ? t('This namespace') : x.o.metadata.annotations?.['instancetype.kubevirt.io/displayName'] ?? prefix;
    const key = `${ORDER.includes(prefix) ? ORDER.indexOf(prefix) : 9}|${prefix}|${label}`;
    m.set(key, [...(m.get(key) ?? []), x]);
  }
  return [...m]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, list]) => [k.split('|')[2], list.sort((a, b) => (a.o.spec?.cpu?.guest ?? 0) - (b.o.spec?.cpu?.guest ?? 0) || (bytes(a.o.spec?.memory?.guest) ?? 0) - (bytes(b.o.spec?.memory?.guest) ?? 0))] as const);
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
    ...DEFAULTS, url: defaultImageUrl(ns), name: nextName(vms), mac: nextMac(vms), ip: nextIp(vms),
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
    refetchOnMount: 'always',
  });
  const nads = nadsQ.data?.items ?? [];
  const scs = useQuery({
    queryKey: ['storageclasses', ctx],
    queryFn: () => k8s<{ items: KObj[] }>(ctx, '/apis/storage.k8s.io/v1/storageclasses'),
    retry: false,
    refetchOnMount: 'always',
  });
  const secrets = useQuery({
    queryKey: ['secrets', ctx, ns],
    queryFn: () => k8s<{ items: KObj[] }>(ctx, `/api/v1/namespaces/${ns}/secrets`),
    retry: false,
    refetchOnMount: 'always',
  });
  // Live (LIST + WATCH, shared with the Storage page): a DataVolume created a moment ago shows up here.
  const dvsQ = useWatchList<DV>(ctx, R.dvs, ns);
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
  const setSource = (source: Source) => (setF((o) => ({ ...o, source, ...sourceDefaults(source, store.data, ns) })), setYaml(undefined));
  const pvcs = useQuery({
    queryKey: ['pvcs', ctx, ns],
    queryFn: () => k8s<{ items: KObj[] }>(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims`),
    retry: false,
    refetchOnMount: 'always',
  });

  // Sizes (instancetypes) and OS profiles (preferences): cluster-wide ones plus the namespace's own.
  const listOf = <T,>(key: string, path: string) =>
    useQuery({ queryKey: [key, ctx, path], queryFn: () => k8s<{ items: T[] }>(ctx, path).then((l) => l.items ?? []), retry: false, refetchOnMount: 'always' });
  const IT = '/apis/instancetype.kubevirt.io/v1beta1';
  const cTypes = listOf<InstanceType>('vmcf', `${IT}/virtualmachineclusterinstancetypes`);
  const nTypes = listOf<InstanceType>('vmf', `${IT}/namespaces/${ns}/virtualmachineinstancetypes`);
  const cPrefs = listOf<Preference>('vmcp', `${IT}/virtualmachineclusterpreferences`);
  const nPrefs = listOf<Preference>('vmp', `${IT}/namespaces/${ns}/virtualmachinepreferences`);
  const sizes = useMemo(() => [
    ...(cTypes.data ?? []).map((o) => ({ v: `c/${o.metadata.name}`, o })),
    ...(nTypes.data ?? []).map((o) => ({ v: `n/${o.metadata.name}`, o })),
  ], [cTypes.data, nTypes.data]);
  const profiles = useMemo(() => [
    ...(cPrefs.data ?? []).map((o) => ({ v: `c/${o.metadata.name}`, o })),
    ...(nPrefs.data ?? []).map((o) => ({ v: `n/${o.metadata.name}`, o })),
  ], [cPrefs.data, nPrefs.data]);
  const size = sizes.find((x) => x.v === f.size)?.o;
  const profile = profiles.find((x) => x.v === f.profile)?.o;
  const want = prefWants(profile);
  const win = !!f.profile && isWindowsPref(profile, f.profile);
  // KubeVirt version: tag of the virtio-win driver CD. vmStateStorageClass: where a persistent TPM / EFI is kept
  // (unknown when the KubeVirt CR can't be read: then assume it isn't set).
  const kvVersion = useQuery({
    queryKey: ['kvversion', ctx],
    queryFn: () => k8s<{ gitVersion?: string }>(ctx, '/apis/subresources.kubevirt.io/v1/version').then((v) => v.gitVersion),
    retry: false,
  });
  const stateSc = useQuery({
    queryKey: ['kvstatesc', ctx],
    queryFn: () => k8s<{ items: KObj<any>[] }>(ctx, '/apis/kubevirt.io/v1/kubevirts').then((l) => (l.items?.[0]?.spec?.configuration?.vmStateStorageClass as string) ?? ''),
    retry: false,
  });
  const hasStateSc = !!stateSc.data;

  /** Picking a profile also sets what goes with it: Windows has no cloud-init, wants the driver CD, a long shutdown. */
  const pickProfile = (v: string) => {
    const p = profiles.find((x) => x.v === v)?.o;
    const w = prefWants(p);
    const isWin = !!v && isWindowsPref(p, v);
    setF((o) => ({
      ...o,
      profile: v,
      // persistent EFI needs vmStateStorageClass: without it, plain EFI with the profile's Secure Boot choice
      fwFromProfile: !!v && (!w.persistentEfi || hasStateSc),
      efi: v ? w.efi || o.efi : o.efi,
      secureBoot: v ? w.secureBoot : o.secureBoot,
      tpm: !w.persistentTpm || hasStateSc,
      virtioCd: isWin && !ref(v, true).name.endsWith('.virtio'),
      dataDisk: isWin ? false : o.dataDisk,
      grace: v && w.grace ? w.grace : o.grace,
    }));
    setYaml(undefined);
  };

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
      ...parseTags(f.tags).bad.map((b) => t('Not a valid tag: {tag} (letters, digits, - _ . ; key=value or a single word)', { tag: b })),
    ].filter(Boolean) as string[],
    1: [
      !f.size && f.cores < 1 && t('At least 1 core'),
      !f.size && f.memGi < 1 && t('At least 1 GiB of memory'),
      // the profile's minimum (KubeVirt would refuse the VM anyway, but later and less clearly)
      want.minCpu && (size?.spec?.cpu?.guest ?? f.cores) < want.minCpu && t('The {p} profile needs at least {n} vCPU', { p: ref(f.profile, true).name, n: want.minCpu }),
      want.minMem && (bytes(size?.spec?.memory?.guest) ?? f.memGi * 2 ** 30) < (bytes(want.minMem) ?? 0) && t('The {p} profile needs at least {m} of memory', { p: ref(f.profile, true).name, m: want.minMem }),
      f.profile && f.tpm && want.persistentTpm && !hasStateSc && t('A persistent vTPM needs vmStateStorageClass in the KubeVirt config: turn the vTPM off or set it'),
    ].filter(Boolean) as string[],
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
      !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(f.mac) && t('MAC address looks wrong (aa:bb:cc:dd:ee:ff)'),
      !win && !!f.network && f.ipMode === 'static' && !/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(f.ip) && t('IP must be in CIDR form, e.g. 10.20.0.13/24'),
      f.mac && vms.some((v) => (v.spec?.template?.spec?.domain?.devices?.interfaces ?? []).some((i: any) => i.macAddress?.toLowerCase() === f.mac.toLowerCase())) && t('MAC {mac} is already used by another VM', { mac: f.mac }),
      !win && !!f.network && f.ipMode === 'static' && vms.some((v) => staticAddrs(v).some((a) => a.split('/')[0] === f.ip.split('/')[0])) && t('IP {ip} is already used by another VM', { ip: f.ip.split('/')[0] }),
    ].filter(Boolean) as string[],
    4: win ? [] : [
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

  const generated = useMemo(
    () => manifests(f, ns, { profile, kubevirtVersion: kvVersion.data }).map((d) => stringify(d)).join('---\n'),
    [f, ns, profile, kvVersion.data],
  );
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
          <HelpLink topic="new-vm" newTab />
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
                <Field
                  label={t('OS profile')}
                  wide
                  hint={!profiles.length
                    ? t('No profiles on this cluster (KubeVirt common-instancetypes are off)')
                    : f.profile
                      ? <>{t('Disk bus {bus}, NIC {nic}, firmware, clock and Hyper-V tuning come from the profile.', { bus: want.diskBus, nic: profile?.spec?.devices?.preferredInterfaceModel ?? 'virtio' })}{win && ` ${t('Windows: no cloud-init; set the password and IP in the console at first boot.')}`}</>
                      : t('None: the wizard sets a Linux VM up itself (virtio disks and NIC, cloud-init).')}
                >
                  <select value={f.profile} onChange={(e) => pickProfile(e.target.value)} disabled={!profiles.length}>
                    <option value="">{t('None (Linux, set by the wizard)')}</option>
                    {(['linux', 'windows', ''] as const).map((os) => {
                      const list = profiles.filter(({ o }) => (o.metadata.labels?.['instancetype.kubevirt.io/os-type'] ?? '') === os || (os === '' && !['linux', 'windows'].includes(o.metadata.labels?.['instancetype.kubevirt.io/os-type'] ?? '')));
                      if (!list.length) return null;
                      return (
                        <optgroup key={os || 'other'} label={os === 'linux' ? 'Linux' : os === 'windows' ? 'Windows' : t('Other')}>
                          {list.map(({ v, o }) => (
                            <option key={v} value={v}>
                              {o.metadata.annotations?.['openshift.io/display-name'] ?? o.metadata.name} ({o.metadata.name}){v.startsWith('n/') ? ` · ${ns}` : ''}
                            </option>
                          ))}
                        </optgroup>
                      );
                    })}
                    {f.profile && !profile && <option value={f.profile}>{ref(f.profile, true).name}</option>}
                  </select>
                </Field>
                <Field label={t('Name')} hint={t('Also names its disks: {a}-root, {a}-data', { a: f.name || '…' })}>
                  <input value={f.name} onChange={txt('name')} autoFocus />
                </Field>
                <Field label={t('Namespace')}><input value={ns} disabled /></Field>
                <Field label={t('Tags')} wide hint={t('Comma-separated, e.g. web, env=prod. Filter the VM list by them; stored as labels tags.korepilot.io/…')}>
                  <input value={f.tags} onChange={txt('tags')} placeholder="web, env=prod" spellCheck={false} />
                </Field>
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
                <Field
                  label={t('Size')}
                  wide
                  hint={size
                    ? <>{t('{c} vCPU · {m} memory, from the instancetype.', { c: size.spec?.cpu?.guest ?? '?', m: size.spec?.memory?.guest ?? '?' })}{sizeNeeds(size).length > 0 && ` ${t('Needs: {list}.', { list: sizeNeeds(size).join(', ') })}`}</>
                    : sizes.length ? t('Custom: set vCPUs and memory below, or pick a size (instancetype).') : t('No sizes on this cluster (KubeVirt common-instancetypes are off)')}
                >
                  <select value={f.size} onChange={txt('size')} disabled={!sizes.length && !f.size}>
                    <option value="">{t('Custom')}</option>
                    {seriesOf(sizes).map(([series, list]) => (
                      <optgroup key={series} label={series}>
                        {list.map(({ v, o }) => (
                          <option key={v} value={v}>
                            {o.metadata.name} · {o.spec?.cpu?.guest} vCPU · {o.spec?.memory?.guest}{sizeNeeds(o).length ? ` · ${t('needs {list}', { list: sizeNeeds(o).join(', ') })}` : ''}{v.startsWith('n/') ? ` · ${ns}` : ''}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                    {f.size && !size && <option value={f.size}>{ref(f.size, false).name}</option>}
                  </select>
                </Field>
                {!f.size && (
                  <>
                    <Field label={t('vCPU cores')} hint={maxCores ? t('Largest node: {n} cores', { n: maxCores }) : undefined}>
                      <input type="number" min={1} value={f.cores} onChange={num('cores')} />
                    </Field>
                    <Field label={t('Memory (GiB)')} hint={maxMemGi ? t('Largest node: {n} GiB', { n: maxMemGi }) : undefined}>
                      <input type="number" min={1} value={f.memGi} onChange={num('memGi')} />
                    </Field>
                  </>
                )}
                <Field label={t('CPU model')} hint={t('host-passthrough: fastest, but the VM can only move to identical hosts')}>
                  <select value={f.cpuModel} onChange={txt('cpuModel')}>
                    <option value="host-passthrough">host-passthrough</option>
                    <option value="host-model">host-model</option>
                    <option value="">{t('cluster default')}</option>
                  </select>
                </Field>
                <Field
                  label={t('Firmware')}
                  hint={f.profile && want.persistentEfi && !hasStateSc ? t('The profile keeps EFI variables on a volume, which needs vmStateStorageClass (not set): plain UEFI instead.') : undefined}
                >
                  <select
                    value={f.profile && f.fwFromProfile ? 'profile' : f.efi ? (f.secureBoot ? 'sb' : 'efi') : 'bios'}
                    onChange={(e) => {
                      const v = e.target.value;
                      setF((o) => ({ ...o, fwFromProfile: v === 'profile', efi: v === 'profile' ? o.efi : v !== 'bios', secureBoot: v === 'profile' ? o.secureBoot : v === 'sb' }));
                      setYaml(undefined);
                    }}
                  >
                    {f.profile && <option value="profile">{t('From the profile')}{want.efi ? ` (UEFI${want.secureBoot ? ' + Secure Boot' : ''}${want.persistentEfi ? `, ${t('persistent')}` : ''})` : ''}</option>}
                    <option value="efi">UEFI</option><option value="sb">UEFI + Secure Boot</option><option value="bios">BIOS</option>
                  </select>
                </Field>
                {f.profile && want.tpm && (
                  <label className="check">
                    <input type="checkbox" checked={f.tpm} onChange={chk('tpm')} />
                    <span>
                      {t('Virtual TPM')}
                      <small>{want.persistentTpm ? (hasStateSc ? t('From the profile, kept on a volume ({sc})', { sc: stateSc.data! }) : t('The profile wants a persistent one, which needs vmStateStorageClass (not set)')) : t('From the profile')}</small>
                    </span>
                  </label>
                )}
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
                  <Field label={t('Root disk size (GiB)')} hint={win ? t('At least the image size; extend C: in Windows afterwards') : t('cloud-init grows / to this at first boot')}>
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
                    <ImageUrlInput id="wz-urls" source={f.source} url={f.url} setUrl={(u) => set('url', u)} store={store.data} suggestions={[defaultImageUrl(ns)]} />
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
                {win && (
                  <label className="check wide">
                    <input type="checkbox" checked={f.virtioCd} onChange={chk('virtioCd')} />
                    <span>
                      {t('virtio-win driver CD')}
                      <small>{t('quay.io/kubevirt/virtio-container-disk:{v}, as a CD: install the guest tools, then switch to the .virtio profile.', { v: kvVersion.data ?? 'latest' })}</small>
                    </span>
                  </label>
                )}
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
                <Field label={t('MAC address')} hint={t("Fixed, so the guest's network config can match it")}>
                  <input value={f.mac} onChange={txt('mac')} className="mono" />
                </Field>
                {f.network && (
                  <>
                    {win ? (
                      <p className="muted sub wide">{t('Windows: set the IP address inside the guest (no cloud-init).')}{f.ip ? ` ${t('Next free one here: {ip}.', { ip: f.ip })}` : ''}</p>
                    ) : (
                    <>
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
                  </>
                )}
              </div>
            )}

            {step === 4 && win && (
              <div className="form-grid">
                <p className="muted wide">
                  {t('Windows images have no cloud-init: the user, password and SSH settings here don’t apply. A generalized (sysprepped) image asks for the Administrator password at first boot: open the VNC console.')}
                </p>
              </div>
            )}
            {step === 4 && !win && (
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
                <label className="check wide">
                  <input type="checkbox" checked={f.guestAgent} onChange={chk('guestAgent')} />
                  <span>{t('Install the QEMU guest agent')} <small>{t('At first boot (needs Internet access from the VM). Gives the guest OS and logged-in users, and consistent snapshots')}</small></span>
                </label>
              </div>
            )}

            {step === 5 && (
              <div className="review">
                <div className="review-sum">
                  <b>{f.name}</b>{f.profile && ` · ${ref(f.profile, true).name}`} · {size ? `${ref(f.size, false).name} (${size.spec?.cpu?.guest} vCPU · ${size.spec?.memory?.guest})` : `${f.cores} vCPU · ${f.memGi} GiB`}{f.gpu && ` · ${f.gpuCount}× ${f.gpu.split('/')[1]}`} · {t('root')} {f.source === 'dv' && f.dvMode === 'attach' ? f.dv : `${f.rootGi} GiB`}{f.dataDisk && ` + ${t('data')} ${f.dataGi} GiB`}
                  {' · '}{f.network ? `${f.network}${f.ipMode === 'static' && !win ? ` ${f.ip}` : ''}` : t('pod network')} · {f.runStrategy === 'Always' ? t('starts right away') : f.runStrategy}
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
