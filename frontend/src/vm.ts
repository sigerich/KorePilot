// VM / VMI types and small helpers shared by the list and the detail page.
import { KObj } from './k8s';
import { getLang, t } from './i18n';

export type Topo = { sockets?: number; cores?: number; threads?: number };
type Res = { requests?: Record<string, string>; limits?: Record<string, string> };
export type Condition = { type: string; status: string; reason?: string; message?: string; lastTransitionTime?: string | null; lastProbeTime?: string | null };

export type VM = KObj<
  {
    runStrategy?: string;
    running?: boolean;
    instancetype?: { name: string; kind?: string };
    preference?: { name: string; kind?: string };
    dataVolumeTemplates?: any[];
    template?: { metadata?: any; spec?: any };
  },
  { printableStatus?: string; ready?: boolean; conditions?: Condition[]; runStrategy?: string; volumeSnapshotStatuses?: { name: string; enabled: boolean; reason?: string }[] }
>;

export type VMIInterface = {
  name?: string;
  interfaceName?: string;
  ipAddress?: string;
  ipAddresses?: string[];
  mac?: string;
  linkState?: string;
  infoSource?: string;
};

export type VMI = KObj<
  any,
  {
    phase?: string;
    nodeName?: string;
    interfaces?: VMIInterface[];
    currentCPUTopology?: Topo;
    memory?: { guestAtBoot?: string; guestCurrent?: string; guestRequested?: string; memoryOverhead?: string };
    conditions?: Condition[];
    guestOSInfo?: { prettyName?: string; kernelRelease?: string; machine?: string };
    machine?: { type?: string };
    qosClass?: string;
    launcherContainerImageVersion?: string;
    migrationMethod?: string;
    migrationState?: {
      completed?: boolean; failed?: boolean; startTimestamp?: string; endTimestamp?: string; targetNode?: string; sourceNode?: string;
      migrationUid?: string; mode?: string; failureReason?: string; abortRequested?: boolean; abortStatus?: string;
    };
    phaseTransitionTimestamps?: { phase: string; phaseTransitionTimestamp: string }[];
    volumeStatus?: {
      name: string;
      target?: string;
      size?: number;
      persistentVolumeClaimInfo?: { claimName?: string; accessModes?: string[]; capacity?: { storage?: string }; volumeMode?: string };
    }[];
  }
>;

// printableStatus -> Kontinuum pill tone
export function tone(st: string) {
  if (st === 'Running') return 'live';
  if (st === 'Stopped' || st === '-') return 'idle';
  if (/^(Err|Error)|CrashLoop|Unschedulable|Failed/i.test(st)) return 'down';
  return 'warn'; // Starting, Stopping, Migrating, Provisioning, Paused, WaitingForVolumeBinding…
}

// Kubernetes quantity ("72Gi", "512M", "1.5Gi", "68719476736", "1e9") -> bytes
export function bytes(q?: string) {
  const m = q?.match(/^([\d.]+(?:[eE][+-]?\d+)?)\s*([kKMGTPE]i?)?$/);
  if (!m) return undefined;
  // No suffix: plain bytes (CDI writes DataVolume PVC sizes that way).
  const pow = m[2] ? 'KMGTPE'.indexOf(m[2][0].toUpperCase()) + 1 : 0;
  return Number(m[1]) * (m[2]?.endsWith('i') ? 1024 : 1000) ** pow;
}
export function fmtBytes(b?: number) {
  if (b === undefined) return undefined;
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) (b /= 1024), i++;
  return `${Number.isInteger(b) ? b : b.toFixed(1)} ${u[i]}`;
}
export const vcpus = (t?: Topo) => (t ? (t.sockets ?? 1) * (t.cores ?? 1) * (t.threads ?? 1) : undefined);

// Live values from the running VMI (reflect hotplug), else what the VM spec asks for.
export function sizing(v: VM, vmi?: VMI) {
  const d = v.spec?.template?.spec?.domain;
  const r: Res | undefined = d?.resources;
  const cpu = vcpus(vmi?.status?.currentCPUTopology) ?? vcpus(d?.cpu) ?? r?.requests?.cpu ?? r?.limits?.cpu;
  const mem = fmtBytes(
    bytes(vmi?.status?.memory?.guestCurrent) ?? bytes(d?.memory?.guest) ?? bytes(r?.requests?.memory) ?? bytes(r?.limits?.memory),
  );
  return { cpu, mem, it: v.spec?.instancetype?.name };
}

/** A passed-through device: GPU (spec.domain.devices.gpus) or other host device (hostDevices). */
export type PassDev = { resource: string; count: number; kind: 'gpu' | 'host'; names: string[] };

/**
 * GPUs and host devices of a VM, grouped by resource ("nvidia.com/L40S" ×2). Read from the VMI when it runs
 * (an instancetype's GPUs are expanded there), else from the VM's template.
 */
export function devicesOf(v: VM, vmi?: VMI): PassDev[] {
  const d = (vmi?.spec?.domain ?? v.spec?.template?.spec?.domain)?.devices ?? {};
  const by = new Map<string, PassDev>();
  const add = (list: { name: string; deviceName: string }[] | undefined, kind: PassDev['kind']) =>
    (list ?? []).forEach((g) => {
      const e = by.get(`${kind}|${g.deviceName}`) ?? { resource: g.deviceName, count: 0, kind, names: [] };
      e.count++;
      e.names.push(g.name);
      by.set(`${kind}|${g.deviceName}`, e);
    });
  add(d.gpus, 'gpu');
  add(d.hostDevices, 'host');
  return [...by.values()];
}
/** "L40S", "2× L40S". */
export const devLabel = (x: PassDev) => `${x.count > 1 ? `${x.count}× ` : ''}${x.resource.split('/').pop()}`;

export const runStrategy = (v: VM) => v.spec?.runStrategy ?? (v.spec?.running === undefined ? undefined : v.spec.running ? 'Always' : 'Halted');

// What each run strategy means, shown next to it on the detail page.
export const RUN_STRATEGY_HELP: Record<string, string> = {
  Always: 'Always running: restarted if it stops or crashes',
  RerunOnFailure: 'Restarted only if it fails; a clean guest shutdown stays stopped',
  Once: 'Runs once; not restarted on failure or shutdown',
  Manual: 'Only started and stopped by hand',
  Halted: 'Kept stopped',
};

// "3d 4h", "12m", "40s"
export function age(ts?: string | null) {
  if (!ts) return undefined;
  let s = Math.max(0, Math.floor((Date.now() - Date.parse(ts)) / 1000));
  const parts: string[] = [];
  for (const [u, n] of [[getLang() === 'fr' ? 'j' : 'd', 86400], ['h', 3600], ['m', 60]] as const) {
    if (s >= n) parts.push(`${Math.floor(s / n)}${u}`), (s %= n);
    if (parts.length === 2) break;
  }
  return parts.length ? parts.join(' ') : `${s}s`;
}

// CPU quantity ("64", "2442m", "0.5") -> cores
export function cores(q?: string) {
  if (!q) return undefined;
  return q.endsWith('m') ? Number(q.slice(0, -1)) / 1000 : q.endsWith('n') ? Number(q.slice(0, -1)) / 1e9 : Number(q);
}
export const fmtCores = (c?: number) => (c === undefined ? undefined : t('{n} cores', { n: Number.isInteger(c) ? c : c < 10 ? c.toFixed(2) : c.toFixed(1) }));

const hasTopo = (c?: Topo) => !!c && (c.sockets !== undefined || c.cores !== undefined || c.threads !== undefined);

/** vCPUs and memory (bytes) a VM without an instancetype asks for: its CPU topology / guest memory, else its resources. */
export function wanted(d: any) {
  const r: Res = d?.resources ?? {};
  const cpu = hasTopo(d?.cpu) ? vcpus(d.cpu) : cores(r.requests?.cpu ?? r.limits?.cpu);
  const mem = bytes(d?.memory?.guest) ?? bytes(r.requests?.memory) ?? bytes(r.limits?.memory);
  return { cpu, mem };
}

/**
 * What waits for a restart on a running VM: its spec against the running instance (vCPUs, memory), and KubeVirt's
 * RestartRequired condition (instancetype, preference or any other change it can't apply live).
 * Undefined when nothing does, or the VM isn't running.
 */
/**
 * The VM's NICs: its interfaces and networks, or, when it declares none, the one KubeVirt adds by itself (the pod
 * network, masquerade, named "default") unless autoattachPodInterface is false. `implicit`: that added one.
 */
export function specNics(v: VM): { ifaces: any[]; nets: any[]; implicit: boolean } {
  const s = v.spec?.template?.spec ?? {};
  const ifaces: any[] = s.domain?.devices?.interfaces ?? [];
  if (ifaces.length || s.domain?.devices?.autoattachPodInterface === false) return { ifaces, nets: s.networks ?? [], implicit: false };
  return { ifaces: [{ name: 'default', masquerade: {} }], nets: [{ name: 'default', pod: {} }], implicit: true };
}

export function pendingRestart(v: VM, vmi?: VMI) {
  if (!vmi || vmi.status?.phase !== 'Running') return undefined;
  const items: string[] = [];
  if (!v.spec?.instancetype) {
    const want = wanted(v.spec?.template?.spec?.domain);
    const have = vcpus(vmi.status?.currentCPUTopology) ?? wanted(vmi.spec?.domain).cpu;
    if (want.cpu !== undefined && have !== undefined && want.cpu !== have) items.push(`vCPU ${have} → ${want.cpu}`);
    const hm = bytes(vmi.status?.memory?.guestCurrent) ?? wanted(vmi.spec?.domain).mem;
    if (want.mem !== undefined && hm !== undefined && want.mem !== hm) items.push(`${t('Memory')} ${fmtBytes(hm)} → ${fmtBytes(want.mem)}`);
  }
  // Disks added to (or taken out of) the VM since it started. Volumes hotplugged into the instance alone aren't changes.
  const names = (ds?: any[]) => new Set<string>((ds ?? []).map((d) => d.name));
  const vmDisks = names(v.spec?.template?.spec?.domain?.devices?.disks);
  const vmiDisks = names((vmi.spec as any)?.domain?.devices?.disks);
  const hot = new Set<string>(((vmi.spec as any)?.volumes ?? [])
    .filter((x: any) => x.persistentVolumeClaim?.hotpluggable || x.dataVolume?.hotpluggable).map((x: any) => x.name));
  vmDisks.forEach((d) => !vmiDisks.has(d) && items.push(t('Disk {name} added', { name: d })));
  vmiDisks.forEach((d) => !vmDisks.has(d) && !hot.has(d) && items.push(t('Disk {name} removed', { name: d })));
  // GPUs and host devices: KubeVirt passes them through at start only.
  const devNames = (d: any) => new Set<string>([...(d?.devices?.gpus ?? []), ...(d?.devices?.hostDevices ?? [])].map((g: any) => g.name));
  const wantDev = devNames(v.spec?.template?.spec?.domain), haveDev = devNames(vmi.spec?.domain);
  wantDev.forEach((n) => !haveDev.has(n) && items.push(t('{name} added', { name: n })));
  if (!v.spec?.instancetype) haveDev.forEach((n) => !wantDev.has(n) && items.push(t('{name} removed', { name: n })));
  // NICs: the spec's (but those being unplugged) against what the guest has, once the instance reports its devices.
  const st = vmi.status?.interfaces ?? [];
  if (st.some((i) => (i.infoSource ?? '').includes('domain'))) {
    const inGuest = new Set(st.filter((i) => i.name && (i.infoSource ?? '').includes('domain')).map((i) => i.name!));
    const wantNics = specNics(v).ifaces.filter((x) => x.state !== 'absent').map((x) => x.name as string);
    wantNics.forEach((n) => !inGuest.has(n) && items.push(t('NIC {name} added', { name: n })));
    inGuest.forEach((n) => !wantNics.includes(n) && items.push(t('NIC {name} removed', { name: n })));
  }
  const c = v.status?.conditions?.find((x) => x.type === 'RestartRequired' && x.status === 'True');
  // KubeVirt changed the running instance, but the pod needs a migration (or a restart) to follow: plugged NICs…
  const m = v.status?.conditions?.find((x) => x.type === 'MigrationRequired' && x.status === 'True');
  const message = c?.message || (m ? t('the pod follows at the next restart or live migration') : undefined);
  return items.length || c || m ? { items, message } : undefined;
}

/** "16Gi", "1536Mi" from GiB. */
export function memQuantity(gib: number) {
  const mib = Math.round(gib * 1024);
  return mib % 1024 === 0 ? `${mib / 1024}Gi` : `${mib}Mi`;
}

/**
 * The part of spec.template.spec.domain to merge-patch so a VM without an instancetype gets `n` vCPUs and `mem`
 * of memory. The CPU topology keeps its shape: cores change (sockets when the VM counts in sockets), threads stay.
 * Resource requests / limits equal to the old values follow; a memory limit below the new size is an error, as is
 * a count the topology can't make.
 */
export function resizeDomain(d: any, n: number, mem: string): { domain?: any; error?: string } {
  const old = wanted(d);
  const out: any = {};
  if (n !== old.cpu) {
    const c = d?.cpu ?? {};
    const s = c.sockets ?? 1, th = c.threads ?? 1;
    if (s > 1 && (c.cores ?? 1) === 1) {
      if (n % th) return { error: t('{n} vCPU does not fit {th} threads per core: pick a multiple of {th}.', { n, th }) };
      out.cpu = { sockets: n / th };
    } else {
      if (n % (s * th)) return { error: t('{n} vCPU does not fit {s} sockets × {th} threads: pick a multiple of {m}.', { n, s, th, m: s * th }) };
      out.cpu = { cores: n / (s * th) };
    }
    if (c.maxSockets && (out.cpu.sockets ?? s) > c.maxSockets) return { error: t('At most {n} sockets (maxSockets).', { n: c.maxSockets }) };
  }
  const nm = bytes(mem)!;
  if (nm !== old.mem) {
    if (d?.memory?.maxGuest && nm > bytes(d.memory.maxGuest)!) return { error: t('At most {m} (maxGuest).', { m: d.memory.maxGuest }) };
    if (d?.memory?.guest || !(d?.resources?.requests?.memory || d?.resources?.limits?.memory)) out.memory = { guest: mem };
  }
  const r: Res = d?.resources ?? {};
  const res: any = {};
  for (const kind of ['requests', 'limits'] as const) {
    const cur = r[kind];
    if (!cur) continue;
    const next: Record<string, string> = {};
    if (cur.cpu !== undefined && n !== old.cpu && cores(cur.cpu) === old.cpu) next.cpu = String(n);
    if (cur.memory !== undefined && nm !== old.mem) {
      if (bytes(cur.memory) === old.mem) next.memory = mem;
      else if (kind === 'limits' && bytes(cur.memory)! < nm) return { error: t('The memory limit ({l}) is below {m}: raise it in the YAML first.', { l: cur.memory, m: mem }) };
    }
    if (Object.keys(next).length) res[kind] = next;
  }
  if (Object.keys(res).length) out.resources = res;
  return { domain: out };
}
