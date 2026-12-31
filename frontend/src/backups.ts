// VM backups: the objects behind the Backups page (Backups.tsx), without React. A backup is two Jobs in the VM's
// namespace, a schedule two CronJobs: one takes a snapshot of the VM, makes PVCs from it and releases the other, made
// suspended, which copies them with restic (backup.sh says why and how). Their ServiceAccount can make snapshots and
// PVCs but no pods: anyone who can create VMs here can use it. The repository is encrypted; the
// Secret korepilot-backup says where it is.
import script from './backup.sh?raw';
import type { KObj, Res } from './k8s';
import type { VM } from './vm';

export const SECRET = 'korepilot-backup'; // the target, and the ServiceAccount the pods run as
export const LABEL = 'korepilot.io/backup'; // run (the copy) | snap | schedule | schedule-snap | restore | list | delete | download; temp: PVCs, snapshots
const SET_LABEL = 'korepilot.io/backup-set';
export const VM_LABEL = 'korepilot.io/backup-vm';
export const SIZES = 'korepilot.io/disk-sizes'; // in a downloaded definition: bytes per disk, for "Restore from files"
export const RESTORE_LABEL = 'korepilot.io/restore-job';
export const IMAGE = 'docker.io/restic/restic:0.20.0';
const KUBECTL = 'registry.k8s.io/kubectl:v1.36.6';
export const JOBS: Res = { group: 'batch', version: 'v1', plural: 'jobs', namespaced: true };
export const CRONS: Res = { group: 'batch', version: 'v1', plural: 'cronjobs', namespaced: true };
export const PVCS: Res = { version: 'v1', plural: 'persistentvolumeclaims', namespaced: true };
export const SECRETS: Res = { version: 'v1', plural: 'secrets', namespaced: true };

/** The Secret's content. Keys of the S3 server stay in their own Secret, named here. */
export type Target = { repository: string; password: string; region: string; keySecret: string; idKey: string; secretKey: string; image: string };
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const unb64 = (s?: string) => (s ? new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0))) : '');

export const secretOf = (ns: string, g: Target): KObj & { type: string; data: Record<string, string> } => ({
  apiVersion: 'v1', kind: 'Secret', metadata: { name: SECRET, namespace: ns, labels: { [LABEL]: 'target' } }, type: 'Opaque',
  data: Object.fromEntries(Object.entries(g).map(([k, v]) => [k, b64(v)])),
});
export function targetOf(s?: KObj & { data?: Record<string, string> }): Target | undefined {
  const d = s?.data;
  if (!d?.repository || !d.password) return undefined;
  return { repository: unb64(d.repository), password: unb64(d.password), region: unb64(d.region), keySecret: unb64(d.keySecret), idKey: unb64(d.idKey), secretKey: unb64(d.secretKey), image: unb64(d.image) || IMAGE };
}
/** Usual names of the two keys in an S3 credentials Secret (CDI, AWS, RustFS, MinIO). */
const KEY_PAIRS = [['accessKeyId', 'secretKey'], ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'], ['RUSTFS_ACCESS_KEY', 'RUSTFS_SECRET_KEY'], ['MINIO_ROOT_USER', 'MINIO_ROOT_PASSWORD'], ['rootUser', 'rootPassword'], ['accesskey', 'secretkey']];
export const s3Keys = (data?: Record<string, string>) => KEY_PAIRS.find(([a, b]) => data?.[a] && data?.[b]);

/** 256 random bits. */
export const newPassword = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');

// ---------------------------------------------------------------- disks

export type Pvc = KObj<{ storageClassName?: string; volumeMode?: string; resources?: { requests?: { storage?: string } } }, { phase?: string; capacity?: { storage?: string } }>;
export type Disk = { name: string; claim: string; size?: string; storageClass?: string; why?: 'missing' | 'filesystem' | 'nosnapshot' };

/** A VM's disks on PVCs. Only block volumes are backed up for now: `why` says what keeps one out. */
export function disksOf(vm: VM, pvcs: Pvc[]): Disk[] {
  const vols: any[] = vm.spec?.template?.spec?.volumes ?? [];
  return vols.flatMap((v) => {
    const claim: string | undefined = v.dataVolume?.name ?? v.persistentVolumeClaim?.claimName;
    if (!claim) return [];
    const p = pvcs.find((x) => x.metadata.name === claim);
    return [{
      name: v.name, claim, size: p?.status?.capacity?.storage ?? p?.spec?.resources?.requests?.storage, storageClass: p?.spec?.storageClassName,
      why: !p || p.status?.phase !== 'Bound' ? 'missing' as const : p.spec?.volumeMode !== 'Block' ? 'filesystem' as const
        : vm.status?.volumeSnapshotStatuses?.some((x) => x.name === v.name && !x.enabled) ? 'nosnapshot' as const : undefined,
    }];
  });
}

// ---------------------------------------------------------------- Jobs

type Env = Record<string, string>;
const HOUR = 3600;
/** <prefix>-<name>-<time>, 63 characters at most. */
export const jobName = (prefix: string, name = '') => {
  const end = `-${Date.now().toString(36)}`;
  return `${prefix}${name ? `-${name}` : ''}`.slice(0, 63 - end.length).replace(/[-.]+$/, '') + end;
};

type Vol = { name: string; claim: string };
type Opts = { ttl: number; api?: boolean; labels?: Record<string, string>; deadline?: number; suspend?: boolean };
const root = { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } };

/** A container running one command of backup.sh. */
function restic(g: Target, ns: string, name: string, cmd: string, env: Env, vols: Vol[] = []) {
  const s3 = (n: string, key: string) => ({ name: n, valueFrom: { secretKeyRef: { name: g.keySecret, key } } });
  return {
    name,
    image: g.image,
    command: ['/bin/sh', '-c', script, 'backup.sh'],
    args: [cmd],
    env: [
      { name: 'NS', value: ns },
      { name: 'RUN', valueFrom: { fieldRef: { fieldPath: "metadata.labels['batch.kubernetes.io/job-name']" } } },
      { name: 'RESTIC_REPOSITORY', valueFrom: { secretKeyRef: { name: SECRET, key: 'repository' } } },
      { name: 'RESTIC_PASSWORD', valueFrom: { secretKeyRef: { name: SECRET, key: 'password' } } },
      { name: 'RESTIC_CACHE_DIR', value: '/cache' },
      { name: 'RESTIC_PROGRESS_FPS', value: '0.05' },
      s3('AWS_ACCESS_KEY_ID', g.idKey),
      s3('AWS_SECRET_ACCESS_KEY', g.secretKey),
      { name: 'AWS_DEFAULT_REGION', value: g.region },
      ...Object.entries(env).map(([n, value]) => ({ name: n, value })),
    ],
    securityContext: root,
    resources: { requests: { cpu: '100m', memory: '256Mi' }, limits: { memory: '2Gi' } },
    volumeMounts: [{ name: 'cache', mountPath: '/cache' }, { name: 'run', mountPath: '/run/kp' }],
    volumeDevices: vols.map((v, i) => ({ name: `disk${i}`, devicePath: `/dev/kp/${v.name}` })),
  };
}

const kubectl = (name: string, ...args: string[]) => ({
  name,
  image: KUBECTL,
  args,
  env: [{ name: 'HOME', value: '/tmp' }, { name: 'RUN', valueFrom: { fieldRef: { fieldPath: "metadata.labels['batch.kubernetes.io/job-name']" } } }],
  securityContext: root,
  resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { memory: '256Mi' } },
  volumeMounts: [{ name: 'run', mountPath: '/run/kp' }],
});

/** The containers run one after the other. `restic` is the one whose log matters. */
function jobSpec(containers: object[], vols: Vol[], o: Opts) {
  return {
    ...(o.suspend ? { suspend: true } : {}),
    backoffLimit: 0, // a run that failed is shown, not repeated
    activeDeadlineSeconds: o.deadline ?? 22 * HOUR, // less than a day: a daily run never finds yesterday's
    ttlSecondsAfterFinished: o.ttl,
    template: {
      metadata: { labels: o.labels, annotations: { 'kubectl.kubernetes.io/default-container': 'restic' } },
      spec: {
        restartPolicy: 'Never',
        serviceAccountName: SECRET,
        automountServiceAccountToken: !!o.api,
        enableServiceLinks: false,
        securityContext: { runAsUser: 0, seccompProfile: { type: 'RuntimeDefault' } }, // root: owns the disk devices
        initContainers: containers.slice(0, -1),
        containers: containers.slice(-1),
        volumes: [
          { name: 'cache', emptyDir: { sizeLimit: '10Gi' } },
          { name: 'run', emptyDir: { sizeLimit: '16Mi' } },
          ...vols.map((v, i) => ({ name: `disk${i}`, persistentVolumeClaim: { claimName: v.claim } })),
        ],
      },
    },
  };
}

const labels = (kind: string, vm?: string, set?: string) => ({ [LABEL]: kind, ...(set ? { [SET_LABEL]: set } : {}), ...(vm && vm.length <= 63 ? { [VM_LABEL]: vm } : {}) });
const job = (ns: string, name: string, l: Record<string, string>, spec: object, annotations?: Record<string, string>): KObj =>
  ({ apiVersion: 'batch/v1', kind: 'Job', metadata: { name, namespace: ns, labels: l, annotations }, spec });

/** The two Jobs of a run; set names them, and what they make. */
function pair(g: Target, ns: string, set: string, vm: string, disks: Disk[], snapV: string, ttl: number, more: Env = {}) {
  const env = { VM: vm, DISKS: disks.map((d) => d.name).join(' ') };
  const vols = disks.map((d) => ({ name: d.name, claim: `${set}-${d.name}` }));
  return {
    // The Job (so its PVCs and its snapshot) goes minutes after a copy that worked; one that failed stays for its log.
    copy: jobSpec([restic(g, ns, 'restic', 'backup', { ...env, ...more }, vols), kubectl('clean', 'patch', 'job', '$(RUN)', '-n', ns, '--type=merge', '-p', '{"spec":{"ttlSecondsAfterFinished":600}}')], vols,
      { ttl, api: true, suspend: true, labels: labels('run', vm, set) }),
    snap: jobSpec([
      restic(g, ns, 'old', 'old', { SNAPV: snapV }),
      kubectl('clean', 'delete', '-f', '/run/kp/old.json', '--ignore-not-found', '--cascade=foreground', '--wait=true', '--timeout=10m'),
      restic(g, ns, 'restic', 'snapshot', { ...env, SNAPV: snapV, SC: disks[0]?.storageClass ?? '' }),
      kubectl('release', 'patch', '-f', '/run/kp/copy.json', '--type=merge', '-p', '{"spec":{"suspend":false}}'),
    ], [], { ttl, api: true, labels: labels('snap', vm, set), deadline: HOUR / 2 }),
  };
}

/** A backup now: create the snapshot Job, then the copy, owned by it: a copy that is never released goes with it. */
export function backupJobs(g: Target, ns: string, vm: string, disks: Disk[], snapV: string) {
  const set = `${cronName(vm)}-${Date.now().toString(36)}`;
  const p = pair(g, ns, set, vm, disks, snapV, 24 * HOUR); // more than a copy may take: its owner must outlive it
  const n = Math.floor(Date.now() / 60_000);
  return {
    snap: job(ns, `${set}-snap-${n}`, labels('snap', vm, set), p.snap),
    copy: (snap: KObj) => {
      const j = job(ns, `${set}-copy-${n}`, labels('run', vm, set), p.copy);
      j.metadata.ownerReferences = [{ apiVersion: 'batch/v1', kind: 'Job', name: snap.metadata.name, uid: snap.metadata.uid! }];
      return j;
    },
  };
}
/** The name of the snapshot Job of a copy Job. */
export const snapOf = (copy: string) => copy.replace(/-copy-(\d+)$/, '-snap-$1');

export const listJob = (g: Target, ns: string) => job(ns, jobName('backup-list'), labels('list'), jobSpec([restic(g, ns, 'restic', 'list', {})], [], { ttl: 24 * HOUR, labels: labels('list') }));
export const deleteJob = (g: Target, ns: string, b: Backup) =>
  job(ns, jobName('backup-delete', b.vm), labels('delete', b.vm), jobSpec([restic(g, ns, 'restic', 'delete', { IDS: b.ids.join(' ') })], [], { ttl: HOUR, labels: labels('delete', b.vm) }), { 'korepilot.io/run': b.run });

/** One file of a backup, for the browser: a disk (compressed) or the VM's definition. */
export type BackupFile = { name: string; id: string; src: string; size?: number };
export function filesOf(b: Backup): BackupFile[] {
  const d = new Date(b.time), two = (n: number) => String(n).padStart(2, '0');
  const at = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
  return [
    ...b.disks.map((x) => ({ name: `${b.vm}-${x.name}-${at}.img.gz`, id: x.id, src: `/${x.name}.img`, size: x.size })),
    ...(b.vmId ? [{ name: `${b.vm}-${at}.json`, id: b.vmId, src: '/vm.json' }] : []),
  ];
}
const PORT = 8080;
/** Serves the file at a path only this Job's readers know: the pod's port is open to the whole cluster. */
export function downloadJob(g: Target, ns: string, b: Backup, f: BackupFile) {
  const env = { ID: f.id, SRC: f.src, FILE: f.name, GZ: f.name.endsWith('.gz') ? '1' : '', SIZES: f.id === b.vmId ? JSON.stringify(Object.fromEntries(b.disks.map((d) => [d.name, d.size]))) : '', KEY: newPassword() };
  const c = { ...restic(g, ns, 'restic', 'download', env), ports: [{ containerPort: PORT }], readinessProbe: { exec: { command: ['test', '-f', '/run/kp/ready'] }, periodSeconds: 1 } };
  return job(ns, jobName('backup-download', b.vm), labels('download', b.vm), jobSpec([c], [], { ttl: HOUR / 6, labels: labels('download', b.vm) }), { 'korepilot.io/run': b.run, 'korepilot.io/file': f.name });
}
/** Where to fetch it, below the API server's address, once its pod is ready. */
export function downloadPath(j: KObj, pod?: KObj): string | undefined {
  const key = j.spec?.template?.spec?.containers?.[0]?.env?.find((e: any) => e.name === 'KEY')?.value;
  const ready = pod?.status?.conditions?.some((c: any) => c.type === 'Ready' && c.status === 'True');
  return key && ready ? `/api/v1/namespaces/${j.metadata.namespace}/pods/${pod!.metadata.name}:${PORT}/proxy/${key}` : undefined;
}

export type Schedule = { cron: string; timeZone: string; keep: number };
export const cronName = (vm: string) => `backup-${vm}`.slice(0, 40).replace(/[-.]+$/, '');
/**
 * One schedule per VM: the copy's CronJob, then the snapshot's. A run that succeeded goes at once; the last failed
 * one stays until the next run, 3 days at most, for its log. No second copy while one runs: that run's snapshot Job stops.
 */
export function cronJobs(g: Target, ns: string, vm: string, disks: Disk[], s: Schedule, snapV: string): KObj[] {
  const set = cronName(vm);
  const p = pair(g, ns, set, vm, disks, snapV, 72 * HOUR, { SCHED: set, KEEP: String(s.keep) });
  const cron = (suffix: 'copy' | 'snap', kind: string, l: Record<string, string>, spec: object): KObj => ({
    apiVersion: 'batch/v1', kind: 'CronJob', metadata: { name: `${set}-${suffix}`, namespace: ns, labels: labels(kind, vm) },
    spec: {
      schedule: s.cron, timeZone: s.timeZone, concurrencyPolicy: 'Forbid', startingDeadlineSeconds: HOUR,
      successfulJobsHistoryLimit: 0, failedJobsHistoryLimit: 1,
      jobTemplate: { metadata: { labels: l }, spec },
    },
  });
  return [cron('copy', 'schedule', labels('run', vm, set), p.copy), cron('snap', 'schedule-snap', labels('snap', vm, set), p.snap)];
}
const tplSpec = (c: KObj) => c.spec?.jobTemplate?.spec?.template?.spec;
const envOf = (c: KObj, name: string): string => tplSpec(c)?.initContainers?.[0]?.env?.find((e: any) => e.name === name)?.value ?? '';
export const scheduleOf = (c: KObj) => ({ vm: envOf(c, 'VM'), disks: envOf(c, 'DISKS').split(' ').filter(Boolean), keep: Number(envOf(c, 'KEEP')) || 1, cron: c.spec?.schedule as string, timeZone: (c.spec?.timeZone ?? '') as string });
/** Disks of a schedule the VM no longer has, or that can't be backed up any more: its runs would fail. */
export const stale = (c: KObj, now: Disk[]) => scheduleOf(c).disks.filter((name) => !now.some((d) => d.name === name && !d.why));

/** Blank PVCs and the Job that fills them, then creates the VM, stopped. */
export function restoreJob(g: Target, ns: string, b: Backup, name: string, mac: string, ip: string, disks: BackupDisk[], storageClass?: string) {
  const jn = jobName('restore', name);
  const l = { ...labels('restore', name), [RESTORE_LABEL]: jn };
  const claims = disks.map((d) => ({
    apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: `${name}-${d.name}`, namespace: ns, labels: { [RESTORE_LABEL]: jn } },
    spec: { accessModes: ['ReadWriteOnce'], volumeMode: 'Block', ...(storageClass ? { storageClassName: storageClass } : {}), resources: { requests: { storage: String(d.size) } } },
  }));
  const env = { IDS: disks.map((d) => `${d.name}=${d.id}`).join(' '), VMID: b.vmId!, NAME: name, MAC: mac, IP: ip };
  const vols = disks.map((d) => ({ name: d.name, claim: `${name}-${d.name}` }));
  return { claims, job: job(ns, jn, l, jobSpec([restic(g, ns, 'restic', 'restore', env, vols)], vols, { ttl: 24 * HOUR, api: true, labels: l }), { 'korepilot.io/run': b.run, 'korepilot.io/new-vm': name }) };
}

export type JobState = 'pending' | 'running' | 'done' | 'failed';
/** Its pod says whether it runs: the work of a backup is done in an init container, which the Job doesn't count as ready. */
export function jobState(j: KObj, pod?: KObj): JobState {
  const on = (type: string) => j.status?.conditions?.some((c: any) => c.type === type && c.status === 'True');
  return on('Failed') ? 'failed' : on('Complete') ? 'done'
    : [...(pod?.status?.initContainerStatuses ?? []), ...(pod?.status?.containerStatuses ?? [])].some((c: any) => c.state?.running) ? 'running' : 'pending';
}
export const jobEnd = (j: KObj): string | undefined => j.status?.completionTime ?? j.status?.conditions?.find((c: any) => c.type === 'Failed')?.lastTransitionTime;

// ---------------------------------------------------------------- what the repository holds

type Snap = { id: string; time: string; tags?: string[]; paths?: string[]; summary?: { backup_start?: string; backup_end?: string; total_bytes_processed?: number; data_added_packed?: number } };
export type BackupDisk = { name: string; id: string; size: number };
export type Consistency = 'offline' | 'frozen' | 'crash';
export type Backup = { run: string; vm: string; sched?: string; cons: Consistency; time: string; seconds: number; size: number; added: number; disks: BackupDisk[]; vmId?: string; ids: string[] };

/** The list Job's log: its KP-LIST line. undefined when there is none. */
export function parseList(log: string): Backup[] | undefined {
  const line = log.split('\n').find((l) => l.startsWith('KP-LIST '));
  if (!line) return undefined;
  const runs = new Map<string, Snap[]>();
  const tag = (s: Snap, k: string) => s.tags?.find((x) => x.startsWith(`${k}=`))?.slice(k.length + 1);
  for (const s of JSON.parse(line.slice(8)) as Snap[]) {
    const run = tag(s, 'run');
    if (run) runs.set(run, [...(runs.get(run) ?? []), s]);
  }
  return [...runs].map(([run, ss]) => {
    const starts = ss.map((s) => Date.parse(s.summary?.backup_start ?? s.time)), ends = ss.map((s) => Date.parse(s.summary?.backup_end ?? s.time));
    const disks = ss.flatMap((s) => { const n = tag(s, 'disk'); return n ? [{ name: n, id: s.id, size: s.summary?.total_bytes_processed ?? 0 }] : []; });
    return {
      run, vm: tag(ss[0], 'vm') ?? '?', sched: tag(ss[0], 'sched'), cons: (tag(ss[0], 'cons') as Consistency) ?? 'crash', time: new Date(Math.min(...starts)).toISOString(), seconds: Math.round((Math.max(...ends) - Math.min(...starts)) / 1000),
      size: disks.reduce((n, d) => n + d.size, 0), added: ss.reduce((n, s) => n + (s.summary?.data_added_packed ?? 0), 0),
      disks, vmId: ss.find((s) => s.paths?.[0] === '/vm.json')?.id, ids: ss.map((s) => s.id),
    };
  }).sort((a, b) => b.time.localeCompare(a.time));
}
