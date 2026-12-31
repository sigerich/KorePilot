// A VM made again from the files its backup was downloaded as (RestoreFiles.tsx), without React: which file is which
// disk, how big each disk is, and the VM's definition made new. No backup target is needed: the disks go through
// KorePilot's image store, and CDI imports them from there.
import { SIZES } from './backups';
import type { KObj, Res } from './k8s';
import { BIND_NOW } from './Storage';
import { bytes, VM } from './vm';
import { nextMac } from './Wizard';

export const DVS: Res = { group: 'cdi.kubevirt.io', version: 'v1beta1', plural: 'datavolumes', namespaced: true };
export const VMS: Res = { group: 'kubevirt.io', version: 'v1', plural: 'virtualmachines', namespaced: true };
/** On the DataVolumes until all are filled and their uploaded files are gone, and on the VM: which restore made them. */
export const FILES_LABEL = 'korepilot.io/restore-files';
export const NEW_VM = 'korepilot.io/new-vm';
const GiB = 2 ** 30;
const WRAP = 2 ** 32;

/** Uploaded names: only files named like this are deleted after the import. */
export const uploadName = (id: string, vm: string, disk: string, gz: boolean) => `restore-${id}-${vm}-${disk}.img${gz ? '.gz' : ''}`;
export const isUpload = (id: string, name?: string): name is string => !!name && name.startsWith(`restore-${id}-`);

// ---------------------------------------------------------------- what was picked

export type DefDisk = { name: string; size?: number; atLeast?: number };
export type Definition = { vm: VM; disks: DefDisk[] };
const isDisk = (v: any) => !!(v.dataVolume || v.persistentVolumeClaim || v.ephemeral || v.hostDisk);

/** The .json of a downloaded backup. undefined when it isn't a VM. */
export function parseDefinition(text: string): Definition | undefined {
  let vm: VM;
  try {
    vm = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (vm?.kind !== 'VirtualMachine' || !vm.metadata?.name || !vm.spec?.template?.spec) return undefined;
  let sizes: Record<string, number> = {};
  try {
    sizes = JSON.parse(vm.metadata.annotations?.[SIZES] ?? '{}');
  } catch { /* not ours */ }
  const vols: any[] = vm.spec.template.spec.volumes ?? [];
  return {
    vm,
    disks: vols.filter(isDisk).map((v) => {
      const s = (vm.spec!.dataVolumeTemplates ?? []).find((d: any) => d.metadata?.name === v.dataVolume?.name)?.spec;
      return { name: v.name, size: sizes[v.name] > 0 ? sizes[v.name] : undefined, atLeast: bytes((s?.storage ?? s?.pvc)?.resources?.requests?.storage) ?? undefined };
    }),
  };
}

const AT = /-(\d{8}-\d{4})/;
/** The file of a disk, by the name Download gave it: <vm>-<disk>-<date>.img.gz, of the same date as the definition. */
export function fileFor(disk: string, vm: string, defFile: string, names: string[]): string | undefined {
  const start = `${vm}-${disk}`;
  const mine = names.filter((n) => n.startsWith(start) && AT.exec(n.slice(start.length))?.index === 0);
  const at = defFile.startsWith(vm) ? AT.exec(defFile.slice(vm.length))?.[1] : undefined;
  return at ? mine.find((n) => n.startsWith(`${start}-${at}`)) : mine.length === 1 ? mine[0] : undefined;
}

export const isImage = (name: string) => /\.img( ?\(\d+\))?(\.gz)?$|\.img.*\.gz$/i.test(name);
export type FileInfo = { gz: boolean; tail: number };
/** gzip ends with the size of what it holds, modulo 4 GiB. For a plain image: its size. */
export async function inspect(f: File): Promise<FileInfo> {
  const head = new Uint8Array(await f.slice(0, 2).arrayBuffer());
  if (head[0] !== 0x1f || head[1] !== 0x8b) return { gz: false, tail: f.size };
  return { gz: true, tail: new DataView(await f.slice(-4).arrayBuffer()).getUint32(0, true) };
}
/** Whether a file can be the whole image of a disk of that size. */
export const fits = (i: FileInfo, size: number) => (i.gz ? size % WRAP === i.tail : size === i.tail);
/** The size of a disk whose definition doesn't say it: the smallest the file allows, in GiB. To be checked by the user. */
export function guessGi(i: FileInfo, fileSize: number, atLeast = 0) {
  if (!i.gz) return Math.ceil(i.tail / GiB);
  const min = Math.max(atLeast, fileSize * 0.98); // data that doesn't compress grows a little
  return Math.max(1, Math.ceil((i.tail + Math.max(0, Math.ceil((min - i.tail) / WRAP)) * WRAP) / GiB));
}

// ---------------------------------------------------------------- what is made

const ifacesOf = (vm: VM): any[] => vm.spec?.template?.spec?.domain?.devices?.interfaces ?? [];
export const macsOf = (vm: VM): string[] => ifacesOf(vm).map((i) => i.macAddress?.toLowerCase()).filter(Boolean);
/** The VM can come back as itself: every network card had a fixed MAC, and no VM here uses them now. */
export function canKeep(def: VM, vms: VM[]) {
  const old = macsOf(def), used = new Set(vms.flatMap(macsOf));
  return old.length === ifacesOf(def).length && !old.some((m) => used.has(m)) && !vms.some((v) => v.metadata.name === def.metadata.name);
}

export type Plan = { id: string; name: string; mac: string; ip: string; keep: boolean; disks: string[] };
/**
 * The definition as a new, stopped VM on the DataVolumes <name>-<disk>. Kept as itself, the guest finds the machine
 * it knows. Otherwise it is a new one: new MACs, all fixed (a guest's network config is often bound to the MAC of
 * its first boot), and no firmware ids, so that cloud-init sets it up again.
 */
export function restoredVm(def: VM, p: Plan, vms: VM[]): KObj {
  const o: any = structuredClone({ apiVersion: def.apiVersion, kind: def.kind, spec: def.spec });
  o.metadata = { name: p.name, labels: def.metadata.labels ?? {}, annotations: { 'korepilot.io/restored-from': def.metadata.name, [FILES_LABEL]: p.id } };
  delete o.spec.running;
  delete o.spec.dataVolumeTemplates;
  delete o.spec.instancetype?.revisionName;
  delete o.spec.preference?.revisionName;
  o.spec.runStrategy = 'Halted';
  const s = o.spec.template.spec, dom = (s.domain ??= {}), dev = (dom.devices ??= {});
  const changed = new Map<string, string>();
  if (!p.keep) {
    delete dom.firmware?.uuid;
    delete dom.firmware?.serial;
    const given: string[] = [];
    for (const i of dev.interfaces ?? []) {
      const mac = given.length ? nextMac([...vms, { metadata: { name: '' }, spec: { template: { spec: { domain: { devices: { interfaces: given.map((macAddress) => ({ macAddress })) } } } } } } as unknown as VM]) : p.mac.toLowerCase();
      if (i.macAddress) changed.set(i.macAddress.toLowerCase(), mac);
      i.macAddress = mac;
      given.push(mac);
    }
  }
  const net = (text: string) => {
    const x = text.replace(/([0-9a-f]{2}:){5}[0-9a-f]{2}/gi, (m) => changed.get(m.toLowerCase()) ?? m);
    return p.ip ? x.replace(/\d+\.\d+\.\d+\.\d+\/\d+/, p.ip) : x;
  };
  const gone = new Set((s.volumes ?? []).filter((v: any) => isDisk(v) && !p.disks.includes(v.name)).map((v: any) => v.name));
  s.volumes = (s.volumes ?? []).filter((v: any) => !gone.has(v.name)).map((v: any) => {
    if (isDisk(v)) return { name: v.name, dataVolume: { name: `${p.name}-${v.name}` } };
    for (const c of [v.cloudInitNoCloud, v.cloudInitConfigDrive]) if (c?.networkData) c.networkData = net(c.networkData);
    return v;
  });
  if (dev.disks) dev.disks = dev.disks.filter((d: any) => !gone.has(d.name));
  return o;
}

/** A disk filled from an uploaded file. `size`: bytes, or a quantity. */
export const restoredDisk = (p: Plan, ns: string, disk: string, url: string, size: string, storageClass: string): KObj => ({
  apiVersion: 'cdi.kubevirt.io/v1beta1', kind: 'DataVolume',
  metadata: { name: `${p.name}-${disk}`, namespace: ns, labels: { [FILES_LABEL]: p.id }, annotations: { [BIND_NOW]: 'true', [NEW_VM]: p.name } },
  spec: {
    source: { http: { url } },
    storage: { volumeMode: 'Block', accessModes: ['ReadWriteOnce'], ...(storageClass ? { storageClassName: storageClass } : {}), resources: { requests: { storage: size } } },
  },
});

/** NetworkAttachmentDefinitions a VM names, as [namespace, name]. */
export const networksOf = (vm: VM, ns: string): [string, string][] =>
  (vm.spec?.template?.spec?.networks ?? []).flatMap((n: any) => {
    const p: string[] | undefined = n.multus?.networkName?.split('/');
    return p ? [(p.length > 1 ? [p[0], p[1]] : [ns, p[0]]) as [string, string]] : [];
  });
