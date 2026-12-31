// The Backups page: copies of VM disks in an encrypted restic repository on S3, made now or on a schedule, restored
// into a new VM. Everything runs as Jobs in the VM namespace (backups.ts, backup.sh). The repository can only be
// read by a pod, so the list is the log of a "list" Job, run again whenever something changed it.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
  Backup, BackupFile, backupJobs, Consistency, CRONS, cronJobs, deleteJob, Disk, disksOf, downloadJob, downloadPath, filesOf, IMAGE, jobEnd, JOBS, JobState, jobState, LABEL, listJob, newPassword,
  parseList, Pvc, PVCS, RESTORE_LABEL, restoreJob, s3Keys, Schedule, scheduleOf, SECRET, secretOf, SECRETS, snapOf, stale, Target, targetOf, VM_LABEL,
} from './backups';
import { t } from './i18n';
import { IconArchive, IconClock, IconDownload, IconPencil, IconPlus, IconRefresh, IconRestore, IconSearch, IconTrash, IconUpload, IconX } from './Icons';
import { base, k8s, KObj, resPath, useCan } from './k8s';
import { ConfirmDelete, Dialog } from './Snapshots';
import { RestoreFilesDialog, useFileRestores } from './RestoreFiles';
import { DVS, VMS } from './restoreFiles';
import { Card, CopyButton, Field, HelpLink, KV } from './ui';
import { age, fmtBytes, VM, VMI } from './vm';
import { nextIp, nextMac, nextName, staticAddrs } from './Wizard';
import { Logs } from './Workloads';

const NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const TONE: Record<JobState, string> = { pending: 'warn', running: 'warn', done: 'live', failed: 'down' };
const STATE: Record<JobState, string> = { pending: 'Starting', running: 'Running', done: 'Complete', failed: 'Failed' };
const msg = (e: unknown) => (e as Error).message;
const vmLink = (n: string) => <a className="link" href={`#/vm/${encodeURIComponent(n)}`}>{n}</a>;
const took = (s: number) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);
const when = (ts?: string) => (ts ? <span title={new Date(ts).toLocaleString()}>{t('{age} ago', { age: age(ts) })}</span> : <span className="muted">—</span>);

const create = (ctx: string, ns: string, res: typeof JOBS, o: object) => k8s(ctx, resPath(res, ns), { method: 'POST', body: JSON.stringify(o) });
const remove = (ctx: string, ns: string, res: typeof JOBS, name: string) => k8s(ctx, `${resPath(res, ns, name)}?propagationPolicy=Background`, { method: 'DELETE' });

/** Runs an action of a dialog: busy while it works, its error shown, closed when it worked. */
function useSubmit(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const submit = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setErr(undefined);
    try {
      await f();
      onDone();
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, submit };
}
const Problems = ({ list, err }: { list: (string | false | undefined)[]; err?: string }) => {
  const l = list.filter(Boolean) as string[];
  return <>{l.length > 0 && <ul className="problems">{l.map((p) => <li key={p}>{p}</li>)}</ul>}{err && <p className="err">{err}</p>}</>;
};

// ---------------------------------------------------------------- target

function TargetDialog({ ctx, ns, cur, secrets, onClose }: { ctx: string; ns: string; cur?: Target; secrets: (KObj & { data?: Record<string, string> })[]; onClose: () => void }) {
  const m = cur?.repository.match(/^s3:(https?:\/\/[^/]+)\/([^/]+)\/?(.*)$/);
  const usable = secrets.filter((s) => s3Keys(s.data));
  const [endpoint, setEndpoint] = useState(m?.[1] ?? '');
  const [bucket, setBucket] = useState(m?.[2] ?? 'korepilot-backups');
  const [region, setRegion] = useState(cur?.region ?? 'us-east-1');
  const [keySecret, setKeySecret] = useState(cur?.keySecret ?? usable[0]?.metadata.name ?? '');
  const [image, setImage] = useState(cur?.image ?? IMAGE);
  const [password, setPassword] = useState(() => cur?.password ?? newPassword());
  const [kept, setKept] = useState(!!cur);
  const { busy, err, submit } = useSubmit(onClose);
  const keys = s3Keys(secrets.find((s) => s.metadata.name === keySecret)?.data);
  const url = endpoint.trim().replace(/\/+$/, '');
  const problems = [
    !/^https?:\/\/[^/\s]+$/.test(url) && t('Endpoint: http(s)://host[:port]'),
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) && t('Bucket: 3 to 63 lowercase letters, digits, dots and dashes'),
    !keys && t('Pick a Secret of this namespace with the S3 access key and secret key'),
    password.length < 12 && t('Password: at least 12 characters'),
  ];
  const save = () => submit(async () => {
    // one folder per namespace, so that each has a repository of its own
    const o = secretOf(ns, { repository: `s3:${url}/${bucket}/${m?.[3] || ns}`, password, region, keySecret, idKey: keys![0], secretKey: keys![1], image });
    if (cur) await k8s(ctx, resPath(SECRETS, ns, SECRET), { method: 'PATCH', headers: { 'Content-Type': 'application/merge-patch+json' }, body: JSON.stringify({ data: o.data }) });
    else await create(ctx, ns, SECRETS, o);
  });
  return (
    <Dialog
      title={t('Backup target')}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>{t('Cancel')}</button>
          <span className="spacer" />
          <button className="btn btn-primary" disabled={busy || problems.some(Boolean) || !kept} onClick={save}>{busy ? t('Working…') : t('Save')}</button>
        </>
      }
    >
      <div className="form-grid">
        <Field label={t('S3 endpoint')} hint={t('Preferably on another server: a backup next to the VMs is lost with them')}>
          <input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://s3.example.com" />
        </Field>
        <Field label={t('Bucket')} hint={t('Created if missing. Not one that serves files publicly.')}>
          <input value={bucket} onChange={(e) => setBucket(e.target.value)} />
        </Field>
        <Field label={t('Secret with the S3 keys')}>
          <select value={keySecret} onChange={(e) => setKeySecret(e.target.value)}>
            {!keySecret && <option value="" />}
            {keySecret && !usable.some((s) => s.metadata.name === keySecret) && <option>{keySecret}</option>}
            {usable.map((s) => <option key={s.metadata.name}>{s.metadata.name}</option>)}
          </select>
        </Field>
        <Field label={t('Region')}><input value={region} onChange={(e) => setRegion(e.target.value)} /></Field>
        <Field label={t('Encryption password')} wide hint={cur ? t('A repository keeps the password it was made with: change it only together with the bucket.') : undefined}>
          <input className="mono" value={password} onChange={(e) => (setPassword(e.target.value), setKept(false))} />
        </Field>
        <Field label={t('restic image')} wide><input className="mono" value={image} onChange={(e) => setImage(e.target.value)} /></Field>
      </div>
      <div className="bk-pass">
        <label className="check">
          <input type="checkbox" checked={kept} onChange={(e) => setKept(e.target.checked)} />
          <span>{t('I keep this password outside the cluster')}<small>{t('Without it nobody can read the backups, and the copy in the cluster is lost with the cluster.')}</small></span>
        </label>
        <CopyButton text={password} />
      </div>
      <Problems list={problems} err={err} />
    </Dialog>
  );
}

// ---------------------------------------------------------------- back up now, or on a schedule

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
type Every = 'day' | 'week' | 'custom';
function fromCron(c?: string): { every: Every; at: string; day: string } {
  const m = c?.match(/^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6])$/);
  if (!m) return { every: c ? 'custom' : 'day', at: '02:00', day: '0' };
  return { every: m[3] === '*' ? 'day' : 'week', at: `${m[2].padStart(2, '0')}:${m[1].padStart(2, '0')}`, day: m[3] === '*' ? '0' : m[3] };
}
/** "every day at 02:00", or the expression itself. */
function cronText(c: string) {
  const f = fromCron(c);
  return f.every === 'day' ? t('every day at {h}', { h: f.at }) : f.every === 'week' ? t('every {d} at {h}', { d: t(DAYS[Number(f.day)]), h: f.at }) : c;
}

function BackupDialog({ ctx, ns, target, snapV, vms, vmis, pvcs, schedule, crons, vm: fixed, onClose }: {
  ctx: string; ns: string; target: Target; snapV: string; vms: VM[]; vmis: VMI[]; pvcs: Pvc[]; schedule: boolean; crons: KObj[]; vm?: string; onClose: () => void;
}) {
  // a VM has one schedule: the dialog only offers those without
  const free = schedule && !fixed ? vms.filter((v) => !crons.some((c) => scheduleOf(c).vm === v.metadata.name)) : vms;
  const [name, setName] = useState(fixed ?? free[0]?.metadata.name ?? '');
  const cron = schedule ? crons.find((c) => scheduleOf(c).vm === name) : undefined;
  const cur = cron && scheduleOf(cron);
  const vm = vms.find((v) => v.metadata.name === name);
  const vmi = vmis.find((i) => i.metadata.name === name);
  const disks = vm ? disksOf(vm, pvcs) : [];
  const [off, setOff] = useState<string[]>(() => (cur ? disks.filter((d) => !cur.disks.includes(d.name)).map((d) => d.name) : []));
  const picked = disks.filter((d) => !d.why && !off.includes(d.name));
  const init = fromCron(cur?.cron);
  const [every, setEvery] = useState<Every>(init.every);
  const [at, setAt] = useState(init.at);
  const [day, setDay] = useState(init.day);
  const [custom, setCustom] = useState(cur?.cron ?? '0 */6 * * *');
  const [keep, setKeep] = useState(String(cur?.keep ?? 7));
  const { busy, err, submit } = useSubmit(onClose);
  const [h, m] = at.split(':').map(Number);
  const s: Schedule = { cron: every === 'custom' ? custom.trim().replace(/\s+/g, ' ') : `${m} ${h} * * ${every === 'day' ? '*' : day}`, timeZone: cur?.timeZone || zone, keep: Number(keep) };
  const why = (d: Disk) => (d.why === 'missing' ? t('its PVC is missing or not bound') : d.why === 'filesystem' ? t('filesystem volume: not supported yet') : d.why === 'nosnapshot' ? t('its storage takes no snapshots') : undefined);
  const problems = [
    !vm && t('Pick a VM'),
    vm && !picked.length && t('Pick at least one disk'),
    schedule && every !== 'custom' && !/^\d\d:\d\d$/.test(at) && t('Pick a time'),
    schedule && every === 'custom' && s.cron.split(' ').length !== 5 && !/^@\w+$/.test(s.cron) && t('Cron expression: five fields, e.g. 0 */6 * * *'),
    schedule && !(Number.isInteger(s.keep) && s.keep >= 1 && s.keep <= 1000) && t('Keep: a whole number from 1'),
  ];
  const save = () => submit(async () => {
    if (!schedule) {
      const run = backupJobs(target, ns, name, picked, snapV);
      const snap = await create(ctx, ns, JOBS, run.snap);
      try {
        await create(ctx, ns, JOBS, run.copy(snap));
      } catch (e) {
        await remove(ctx, ns, JOBS, snap.metadata.name).catch(() => {});
        throw e;
      }
      return;
    }
    const made: string[] = [];
    for (const o of cronJobs(target, ns, name, picked, s, snapV)) {
      const old = await k8s<KObj>(ctx, resPath(CRONS, ns, o.metadata.name)).catch((e) => { if (e.status === 404) return undefined; throw e; });
      if (old) {
        o.metadata.resourceVersion = old.metadata.resourceVersion;
        o.spec.suspend = cron?.spec?.suspend;
        await k8s(ctx, resPath(CRONS, ns, o.metadata.name), { method: 'PUT', body: JSON.stringify(o) });
        continue;
      }
      try {
        await create(ctx, ns, CRONS, o);
        made.push(o.metadata.name);
      } catch (e) {
        await Promise.allSettled(made.map((n) => remove(ctx, ns, CRONS, n)));
        throw e;
      }
    }
  });
  return (
    <Dialog
      title={schedule ? t('Backup schedule') : t('Back up now')}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>{t('Cancel')}</button>
          <span className="spacer" />
          <button className="btn btn-primary" disabled={busy || problems.some(Boolean)} onClick={save}>{busy ? t('Working…') : schedule ? t('Save schedule') : t('Back up now')}</button>
        </>
      }
    >
      <div className="form-grid">
        <Field label={t('Virtual machine')} wide={!schedule}>
          <select value={name} disabled={!!fixed} onChange={(e) => (setName(e.target.value), setOff([]))}>
            {free.map((v) => <option key={v.metadata.name}>{v.metadata.name}</option>)}
          </select>
        </Field>
        {schedule && (
          <>
            <Field label={t('Backups to keep')} hint={t('Older ones made by this schedule are deleted; those made by hand stay')}>
              <input type="number" min={1} max={1000} value={keep} onChange={(e) => setKeep(e.target.value)} />
            </Field>
            <Field label={t('When')}>
              <select value={every} onChange={(e) => setEvery(e.target.value as Every)}>
                <option value="day">{t('Every day')}</option>
                <option value="week">{t('Every week')}</option>
                <option value="custom">{t('Custom (cron)')}</option>
              </select>
            </Field>
            {every === 'custom' ? (
              <Field label={t('Cron expression')} hint={t('minute hour day month weekday, {z}', { z: s.timeZone })}>
                <input className="mono" value={custom} onChange={(e) => setCustom(e.target.value)} />
              </Field>
            ) : (
              <Field label={t('At')} hint={s.timeZone}>
                <span className="bk-at">
                  {every === 'week' && <select aria-label={t('Day')} value={day} onChange={(e) => setDay(e.target.value)}>{DAYS.map((d, i) => <option key={d} value={i}>{t(d)}</option>)}</select>}
                  <input type="time" value={at} onChange={(e) => setAt(e.target.value)} />
                </span>
              </Field>
            )}
          </>
        )}
      </div>
      <div className="bk-disks">
        {disks.map((d) => (
          <label className="check" key={d.name}>
            <input type="checkbox" checked={!d.why && !off.includes(d.name)} disabled={!!d.why} onChange={(e) => setOff(e.target.checked ? off.filter((x) => x !== d.name) : [...off, d.name])} />
            <span>{d.name}<small>{[d.claim, d.size, why(d)].filter(Boolean).join(' · ')}</small></span>
          </label>
        ))}
        {vm && !disks.length && <p className="muted">{t('This VM has no disk on a PVC.')}</p>}
      </div>
      <p className="muted sub">
        {!vmi ? t('A stopped VM gives a fully consistent copy.')
          : vmi.status?.conditions?.some((c) => c.type === 'AgentConnected' && c.status === 'True')
            ? t('A snapshot is copied, and the VM keeps running: the guest agent freezes its filesystems for a moment. Databases still recover as after a power cut.')
            : t('A snapshot is copied, and the VM keeps running. Without the guest agent it is as after a power cut.')}{' '}
        {t('The whole disk is read, only new data is stored.')}
      </p>
      <Problems list={problems} err={err} />
    </Dialog>
  );
}

// ---------------------------------------------------------------- restore

function RestoreDialog({ ctx, ns, target, b, vms, pvcs, onClose }: { ctx: string; ns: string; target: Target; b: Backup; vms: VM[]; pvcs: Pvc[]; onClose: () => void }) {
  const src = vms.find((v) => v.metadata.name === b.vm);
  const oldIp = src && staticAddrs(src)[0];
  const oldMac: string | undefined = src?.spec?.template?.spec?.domain?.devices?.interfaces?.find((i: any) => i.macAddress)?.macAddress;
  const [name, setName] = useState(() => (src ? nextName(vms, `${b.vm}-restored`) : b.vm));
  const [mac, setMac] = useState(() => nextMac(vms));
  const [ip, setIp] = useState(() => (oldIp ? nextIp(vms) : ''));
  const [off, setOff] = useState<string[]>([]);
  const { busy, err, submit } = useSubmit(onClose);
  const picked = b.disks.filter((d) => !off.includes(d.name));
  const taken = picked.find((d) => pvcs.some((p) => p.metadata.name === `${name}-${d.name}`));
  const problems = [
    !NAME_RE.test(name) && t('Name: lowercase letters, digits and dashes, starting and ending with a letter or digit'),
    vms.some((v) => v.metadata.name === name) && t('A VM named {name} already exists', { name }),
    taken && t('A PVC named {name} already exists', { name: `${name}-${taken.name}` }),
    !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac) && t('MAC address looks wrong (aa:bb:cc:dd:ee:ff)'),
    (oldIp || ip) && !/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(ip) && t('IP must be in CIDR form, e.g. 10.20.0.13/24'),
    !picked.length && t('Pick at least one disk'),
  ];
  const go = () => submit(async () => {
    const sc = src && disksOf(src, pvcs).find((d) => d.storageClass)?.storageClass;
    const r = restoreJob(target, ns, b, name, mac, ip, picked, sc);
    const made: string[] = [];
    try {
      for (const c of r.claims) {
        await create(ctx, ns, PVCS, c);
        made.push(c.metadata.name);
      }
      await create(ctx, ns, JOBS, r.job);
    } catch (e) {
      await Promise.allSettled(made.map((n) => remove(ctx, ns, PVCS, n))); // blank disks nothing will fill
      throw e;
    }
  });
  return (
    <Dialog
      title={t('Restore into a new VM')}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>{t('Cancel')}</button>
          <span className="spacer" />
          <button className="btn btn-primary" disabled={busy || problems.some(Boolean)} onClick={go}><IconRestore /> {busy ? t('Working…') : t('Create {name}', { name })}</button>
        </>
      }
    >
      <p className="snap-lead">{t('Backup of {vm}, {date}', { vm: b.vm, date: new Date(b.time).toLocaleString() })}</p>
      <div className="form-grid">
        <Field label={t('New VM name')}><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label={t('MAC address')} hint={oldMac ? t('Was {v}', { v: oldMac }) : t("Fixed, so the guest's network config can match it")}><input className="mono" value={mac} onChange={(e) => setMac(e.target.value)} /></Field>
        <Field label={t('IP address / prefix')} wide hint={oldIp ? t('Was {v} (rewritten in the cloud-init network config)', { v: oldIp }) : t('Empty: the one it had')}>
          <input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} />
        </Field>
      </div>
      <div className="bk-disks">
        {b.disks.map((d) => (
          <label className="check" key={d.name}>
            <input type="checkbox" checked={!off.includes(d.name)} onChange={(e) => setOff(e.target.checked ? off.filter((x) => x !== d.name) : [...off, d.name])} />
            <span>{d.name}<small>{fmtBytes(d.size)}</small></span>
          </label>
        ))}
      </div>
      <p className="muted sub">{t('The original is not touched. The new VM appears once its disks are filled, and stays stopped until you start it. It is a copy: settings made inside the guest (hostname, a static address) come along, so check them before both run.')}</p>
      <Problems list={problems} err={err} />
    </Dialog>
  );
}

// ---------------------------------------------------------------- page

const CONS: Record<Consistency, string> = { offline: 'Offline (VM stopped)', frozen: 'Online · filesystems frozen', crash: 'Online · crash-consistent' };

/** The files of a backup, each downloaded by a Job of its own (`jobs`: this backup's). Closing it stops nothing. */
function DownloadDialog({ b, stateOf, start, onClose }: { b: Backup; stateOf: (file: string) => string | undefined; start: (f: BackupFile) => Promise<unknown>; onClose: () => void }) {
  const { busy, err, submit } = useSubmit(() => {});
  return (
    <Dialog title={t('Download a backup')} onClose={onClose} foot={<><span className="spacer" /><button className="btn" onClick={onClose}>{t('Close')}</button></>}>
      <p className="snap-lead">{t('Backup of {vm}, {date}', { vm: b.vm, date: new Date(b.time).toLocaleString() })}</p>
      <table className="mini">
        <tbody>
          {filesOf(b).map((f) => {
            const state = stateOf(f.name);
            return (
              <tr key={f.name}>
                <td className="wrap"><span className="mono">{f.name}</span><div className="muted sub">{f.size ? t('disk, {n} before compression', { n: fmtBytes(f.size) ?? '' }) : t('the VM’s definition')}</div></td>
                <td className="col-actions">{state ? <span className="muted">{t(state)}</span>
                  : <button className="btn btn-sm" disabled={busy} onClick={() => submit(() => start(f))}><IconDownload /> {t('Download')}</button>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted sub">{t('The browser starts the download after a few seconds; keep KorePilot open until then. A disk is compressed on the way, at about 100 to 250 MB/s, and the browser can’t tell how much is left.')}</p>
      <p className="muted sub">{t('The files are not encrypted. To get the VM back, here or in another KorePilot, give them all to Restore from files on this page.')}</p>
      <Problems list={[]} err={err} />
    </Dialog>
  );
}

export function BackupsView({ ctx, ns, snapV, noSnap, vms, vmis }: { ctx: string; ns: string; snapV?: string; noSnap: boolean; vms: VM[]; vmis: VMI[] }) {
  const poll = <T,>(key: string, path: string, every = 5_000) =>
    useQuery({ queryKey: ['backups', ctx, ns, key], retry: false, refetchOnMount: 'always', refetchInterval: every, queryFn: () => k8s<{ items: T[] }>(ctx, path).then((l) => l.items ?? []) });
  const sel = `?labelSelector=${encodeURIComponent(LABEL)}`;
  const jobsQ = poll<KObj>('jobs', resPath(JOBS, ns) + sel);
  const cronsQ = poll<KObj>('crons', resPath(CRONS, ns) + sel);
  const podsQ = poll<KObj>('pods', resPath({ version: 'v1', plural: 'pods', namespaced: true }, ns) + sel);
  const pvcsQ = poll<Pvc>('pvcs', resPath(PVCS, ns), 15_000);
  const secretsQ = poll<KObj & { data?: Record<string, string> }>('secrets', resPath(SECRETS, ns), 30_000);
  const reload = () => [jobsQ, cronsQ, podsQ, pvcsQ, secretsQ, fileRestores].forEach((q) => q.refetch());
  const can = useCan(ctx, ns, 'create', JOBS, '');
  // The pods' ServiceAccount, from the chart (backups.enabled). An account that may not look gets no warning.
  const account = useQuery({
    queryKey: ['backups', ctx, ns, 'sa'], retry: false, refetchOnMount: 'always',
    queryFn: () => k8s(ctx, resPath({ version: 'v1', plural: 'serviceaccounts', namespaced: true }, ns, SECRET)).then(() => true, (e) => e.status !== 404),
  });

  const [filter, setFilter] = useState('');
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<{ kind: 'target' } | { kind: 'now' } | { kind: 'files' } | { kind: 'schedule'; vm?: string } | { kind: 'restore' | 'download'; b: Backup }>();
  const [deleting, setDeleting] = useState<{ name: string; go: () => Promise<unknown> }>();
  const [logsOf, setLogsOf] = useState<KObj>();
  const [restored, setRestored] = useState<string>();
  // From files: needs no target and no ServiceAccount, only the right to make VMs and their disks.
  const canVm = useCan(ctx, ns, 'create', VMS, ''), canDv = useCan(ctx, ns, 'create', DVS, '');
  const canFiles = canVm === true && canDv === true;
  const fileRestores = useFileRestores(ctx, ns, canFiles, setErr, setRestored);

  const target = targetOf(secretsQ.data?.find((s) => s.metadata.name === SECRET));
  const pvcs = pvcsQ.data ?? [];
  const crons = (cronsQ.data ?? []).filter((c) => c.metadata.labels?.[LABEL] === 'schedule'); // the copy's; each has a -snap twin
  const twins = (c: KObj) => [c.metadata.name, c.metadata.name.replace(/-copy$/, '-snap')];
  const jobs = [...(jobsQ.data ?? [])].sort((a, b) => (b.metadata.creationTimestamp ?? '').localeCompare(a.metadata.creationTimestamp ?? ''));
  const of = (...kinds: string[]) => jobs.filter((j) => kinds.includes(j.metadata.labels?.[LABEL] ?? ''));
  const podOf = (j: KObj) => podsQ.data?.filter((p) => p.metadata.ownerReferences?.some((r) => r.uid === j.metadata.uid))
    .sort((a, b) => (b.metadata.creationTimestamp ?? '').localeCompare(a.metadata.creationTimestamp ?? ''))[0];
  const ready = can === true && account.data === true && !!snapV;
  const canFetch = useCan(ctx, ns, 'get', { version: 'v1', plural: 'pods', namespaced: true }, '', 'proxy');

  // Downloads asked for on this page: the browser fetches each once, as soon as its pod is ready.
  const wanted = useRef(new Set<string>()), begun = useRef(new Set<string>());
  const fileUrl = (j: KObj) => { const p = downloadPath(j, podOf(j)); return p && base(ctx) + p; };
  useEffect(() => {
    for (const j of of('download')) {
      const url = wanted.current.has(j.metadata.name) && fileUrl(j);
      if (!url) continue;
      wanted.current.delete(j.metadata.name);
      begun.current.add(j.metadata.name);
      const a = document.createElement('a');
      a.href = url;
      a.download = '';
      document.body.append(a);
      a.click();
      a.remove();
    }
  });
  const download = async (b: Backup, f: BackupFile) => {
    const j = await create(ctx, ns, JOBS, downloadJob(target!, ns, b, f));
    wanted.current.add(j.metadata.name);
    await jobsQ.refetch();
  };

  // The newest list Job that worked, and its log. Older results stay on screen while a newer one runs.
  const lists = of('list');
  const listed = lists.find((j) => jobState(j) === 'done');
  const listPod = listed && podOf(listed);
  const log = useQuery({
    queryKey: ['backups', ctx, ns, 'log', listPod?.metadata.uid],
    enabled: !!listPod,
    retry: 1,
    queryFn: async () => {
      const r = await fetch(`${base(ctx)}${resPath({ version: 'v1', plural: 'pods', namespaced: true }, ns, listPod!.metadata.name)}/log`);
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      const l = parseList(await r.text());
      if (!l) throw new Error(t('The list is missing from the log of {n}', { n: listPod!.metadata.name }));
      return l;
    },
  });
  const last = useRef<Backup[]>(undefined);
  if (log.data) last.current = log.data;
  const backups = last.current;

  // List again when a backup or a deletion finished after the last list started. Once per change: a list that
  // fails is not repeated by itself. An old list is not trusted: a finished backup's Job is gone in minutes.
  const changed = [...of('run', 'delete').map(jobEnd), ...crons.map((c) => c.status?.lastSuccessfulTime as string | undefined)].filter(Boolean).sort().at(-1) ?? '';
  const listing = lists.some((j) => ['pending', 'running'].includes(jobState(j)));
  const due = !!target && ready && !!jobsQ.data && !!cronsQ.data && !listing && (!lists[0] || changed > (lists[0].metadata.creationTimestamp ?? '') || Date.now() - Date.parse(lists[0].metadata.creationTimestamp ?? '') > 3_600_000);
  const asked = useRef<string>(undefined);
  const list = async () => {
    try {
      await create(ctx, ns, JOBS, listJob(target!, ns));
      await jobsQ.refetch();
    } catch (e) {
      setErr(msg(e));
    }
  };
  useEffect(() => {
    if (!due || asked.current === changed) return;
    asked.current = changed;
    list();
  });

  const act = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
      setErr(undefined);
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
      setDeleting(undefined);
      reload();
    }
  };
  const close = () => (setDialog(undefined), reload());

  const q = filter.trim().toLowerCase();
  // What a copy has stored so far is not a backup yet.
  const copying = new Set(of('run').filter((j) => !jobEnd(j)).map((j) => j.metadata.name));
  const shown = (backups ?? []).filter((b) => b.vm.toLowerCase().includes(q) && !copying.has(b.run));
  const goingAway = new Set(of('delete').filter((j) => jobState(j) !== 'failed').map((j) => j.metadata.annotations?.['korepilot.io/run']));
  // What works, and what failed; finished backups are in the list below. A backup is a copy Job and its snapshot
  // Job: one row, with the state and the log of the one that matters. A snapshot Job without a copy was skipped
  // (the previous copy still runs). A scheduled run's snapshot Job goes as soon as it worked.
  type Row = { j: KObj; kind: string; s: JobState; text: string; pod?: KObj; names: string[] };
  const row = (j: KObj): Row => {
    const kind = j.metadata.labels?.[LABEL] ?? '', pod = podOf(j), s = jobState(j, pod);
    const snap = kind === 'run' ? jobs.find((x) => x.metadata.name === snapOf(j.metadata.name)) : undefined;
    const names = [j.metadata.name, ...(snap ? [snap.metadata.name] : [])];
    if (snap && s !== 'done' && jobState(snap) !== 'done') {
      const failed = jobState(snap) === 'failed';
      return { j, kind, s: failed ? 'failed' : 'running', text: failed ? 'Failed' : 'Taking the snapshot', pod: podOf(snap), names };
    }
    return { j, kind, s, text: kind === 'run' && s === 'running' ? 'Copying' : kind === 'download' && s === 'running' ? 'Downloading' : STATE[s], pod, names };
  };
  const activity = [
    ...of('run', 'delete', 'restore', 'download').map(row).filter((r) => r.kind === 'restore' || r.s !== 'done'),
    ...of('snap').filter((j) => !jobs.some((x) => snapOf(x.metadata.name) === j.metadata.name && x !== j) && jobState(j) === 'failed').map(row),
    ...lists.slice(0, 1).map(row).filter((r) => r.s === 'failed'),
  ].sort((a, b) => (b.j.metadata.creationTimestamp ?? '').localeCompare(a.j.metadata.creationTimestamp ?? ''));
  const KIND: Record<string, string> = { run: 'Backup', snap: 'Backup', delete: 'Deletion', restore: 'Restore', download: 'Download', list: 'List' };
  /** Why a pod isn't running yet: its image, its volumes, the scheduler. */
  const waiting = (p?: KObj): string | undefined => {
    const why = p?.status?.initContainerStatuses?.[0]?.state?.waiting?.reason ?? p?.status?.containerStatuses?.[0]?.state?.waiting?.reason
      ?? p?.status?.conditions?.find((c: any) => c.type === 'PodScheduled' && c.status === 'False')?.message;
    return why === 'PodInitializing' || /persistentvolumeclaim .* not found/.test(why ?? '') ? undefined : why; // on its way
  };

  const activityCard = (activity.length > 0 || fileRestores.list.length > 0) && (
      <Card title={t('Activity')} full>
        <table className="mini">
          <thead><tr><th>{t('Task')}</th><th>VM</th><th>{t('Status')}</th><th>{t('Started')}</th><th className="col-actions" /></tr></thead>
          <tbody>
            {fileRestores.list.map((r) => (
              <tr key={r.id}>
                <td>{t('Restore from files')}</td>
                <td>{vms.some((v) => v.metadata.name === r.vm) ? vmLink(r.vm) : r.vm}</td>
                <td className="wrap"><span className={`pill ${r.done ? 'live' : 'warn'}`}>{r.text}</span>{r.note && <div className="muted sub">{r.note}</div>}</td>
                <td className="muted">{when(r.created)}</td>
                <td className="col-actions">
                  {!r.done && <button className="icon-btn danger" disabled={busy || !canFiles} title={t('Cancel')} onClick={() => setDeleting({ name: t('{vm}, not restored yet, with its disks', { vm: r.vm }), go: r.cancel })}><IconTrash /></button>}
                </td>
              </tr>
            ))}
            {activity.map(({ j, kind, s, text, pod, names }) => {
              const vm = j.metadata.annotations?.['korepilot.io/new-vm'] ?? j.metadata.labels?.[VM_LABEL];
              const drop = async () => {
                for (const n of names) await remove(ctx, ns, JOBS, n);
                // a restore that didn't finish: its half-filled disks go too
                if (kind === 'restore' && s !== 'done') await k8s(ctx, `${resPath(PVCS, ns)}?labelSelector=${encodeURIComponent(`${RESTORE_LABEL}=${j.metadata.name}`)}`).then((l: { items: KObj[] }) => Promise.all(l.items.map((p) => remove(ctx, ns, PVCS, p.metadata.name))));
              };
              return (
                <tr key={j.metadata.uid}>
                  <td>{t(KIND[kind])}</td>
                  <td>{vm ? (vms.some((v) => v.metadata.name === vm) ? vmLink(vm) : vm) : '—'}</td>
                  <td><span className={`pill ${TONE[s]}`}>{t(text)}</span>{s === 'pending' && waiting(pod) && <span className="muted sub"> {waiting(pod)}</span>}</td>
                  <td className="muted">{when(j.metadata.creationTimestamp)}</td>
                  <td className="col-actions">
                    {kind === 'download' && s === 'running' && !begun.current.has(j.metadata.name) && fileUrl(j) && <a className="btn btn-sm" href={fileUrl(j)} download title={t('If the page that asked for it was closed: {f}', { f: j.metadata.annotations?.['korepilot.io/file'] ?? '' })}><IconDownload /> {t('Save')}</a>}{' '}
                    <button className="btn btn-sm" disabled={!pod} onClick={() => setLogsOf(pod)}>{t('Logs')}</button>
                    <button className="icon-btn danger" disabled={busy || !ready} title={s === 'done' || s === 'failed' ? t('Remove from the list') : t('Cancel')} onClick={() => (s === 'done' ? act(drop) : setDeleting({ name: j.metadata.name, go: drop }))}><IconTrash /></button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
    );

  const inside = target && /\/\/[^/]*\.svc(\.|:|\/|$)/.test(target.repository);
  const error = jobsQ.error ?? secretsQ.error;
  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title"><h1>{t('Backups')}</h1><HelpLink topic="backups" /></div>
        <div className="toolbar">
          <label className="search small"><IconSearch /><input placeholder={t('Filter by VM')} value={filter} onChange={(e) => setFilter(e.target.value)} /></label>
          <button className="btn" disabled={!canFiles} title={canVm === false || canDv === false ? t('Your token does not allow this') : t('Make a VM again from the files of a downloaded backup')} onClick={() => setDialog({ kind: 'files' })}><IconUpload /> {t('Restore from files')}</button>
          <button className="btn" disabled={!target || !ready || !vms.length} onClick={() => setDialog({ kind: 'schedule' })}><IconClock /> {t('Schedule')}</button>
          <button className="btn btn-primary" disabled={!target || !ready || !vms.length} onClick={() => setDialog({ kind: 'now' })}><IconPlus /> {t('Back up now')}</button>
        </div>
      </div>
      {err && <div className="errbar"><span>{err}</span><button className="icon-btn" onClick={() => setErr(undefined)} aria-label={t('Dismiss')}><IconX /></button></div>}
      {restored && <div className="notice"><p>{vmLink(restored)} {t('is restored, and stopped: start it when you like.')} <button className="icon-btn" onClick={() => setRestored(undefined)} aria-label={t('Dismiss')}><IconX /></button></p></div>}
      {can === false && <div className="notice"><p>{t('Your account can look at backups here, but not make or restore them.')}</p></div>}
      {noSnap && <div className="notice"><p>{t('The KubeVirt snapshot API (snapshot.kubevirt.io) is not available on this cluster.')}</p></div>}
      {account.data === false && <div className="notice"><p>{t('Backups are not set up in {ns}: the ServiceAccount {sa} is missing. Set backups.enabled in the Helm values.', { ns, sa: SECRET })}</p></div>}

      {error ? <div className="state"><p>{msg(error)}</p></div> : !jobsQ.data || !secretsQ.data ? <div className="state"><p>{t('Loading…')}</p></div> : !target ? (
        <>
        {activityCard && <div className="detail rf-activity">{activityCard}</div>}
        <div className="state">
          <IconArchive width={28} height={28} />
          <p>{t('Choose where backups go: an S3 bucket, encrypted with a password of yours.')}</p>
          <button className="btn btn-primary" disabled={can === false} onClick={() => setDialog({ kind: 'target' })}>{t('Set the target')}</button>
        </div>
        </>
      ) : (
        <div className="detail">
          {activityCard}

          <Card title={t('Backups')} full extra={
            <span className="muted sub">
              {listing ? t('Reading the repository…') : backups && t('{n} total', { n: shown.length })}{' '}
              <button className="icon-btn" title={t('Read the repository again')} disabled={!ready || listing} onClick={list}><IconRefresh /></button>
            </span>
          }>
            {log.error && <p className="err">{msg(log.error)}</p>}
            <table className="mini">
              <thead><tr><th>VM</th><th>{t('Taken')}</th><th>{t('Disks')}</th><th className="col-num">{t('Size')}</th><th className="col-num" title={t('What this backup added to the repository, compressed')}>{t('Stored')}</th><th className="col-num">{t('Duration')}</th><th>{t('Consistency')}</th><th>{t('Made by')}</th><th className="col-actions" /></tr></thead>
              <tbody>
                {shown.map((b) => (
                  <tr key={b.run} className={goingAway.has(b.run) ? 'muted' : ''}>
                    <td>{vms.some((v) => v.metadata.name === b.vm) ? vmLink(b.vm) : b.vm}</td>
                    <td className="muted">{when(b.time)}</td>
                    <td>{b.disks.map((d) => d.name).join(', ')}{!b.vmId && <> <span className="pill warn" title={t('The run stopped before its end: it can’t be restored')}>{t('incomplete')}</span></>}</td>
                    <td className="col-num">{fmtBytes(b.size)}</td>
                    <td className="col-num">{fmtBytes(b.added)}</td>
                    <td className="col-num">{took(b.seconds)}</td>
                    <td className="muted">{t(CONS[b.cons])}</td>
                    <td className="muted">{b.sched ? t('schedule') : t('hand')}</td>
                    <td className="col-actions">
                      <button className="btn btn-sm" disabled={!ready || !b.vmId || goingAway.has(b.run)} onClick={() => setDialog({ kind: 'restore', b })}><IconRestore /> {t('Restore')}</button>
                      <button className="icon-btn" title={canFetch === false ? t('Your token does not allow this') : t('Download')} disabled={!ready || canFetch === false || goingAway.has(b.run)} onClick={() => setDialog({ kind: 'download', b })}><IconDownload /></button>
                      <button className="icon-btn danger" title={t('Delete')} disabled={!ready || busy || goingAway.has(b.run)} onClick={() => setDeleting({ name: `${b.vm} · ${new Date(b.time).toLocaleString()}`, go: () => create(ctx, ns, JOBS, deleteJob(target, ns, b)) })}><IconTrash /></button>
                    </td>
                  </tr>
                ))}
                {!shown.length && <tr><td colSpan={9} className="muted">{backups ? t('No backups yet.') : listing || due || log.isFetching ? t('Reading the repository…') : t('Not read yet.')}</td></tr>}
              </tbody>
            </table>
          </Card>

          <Card title={t('Schedules')} full>
            <table className="mini">
              <thead><tr><th>VM</th><th>{t('When')}</th><th>{t('Disks')}</th><th className="col-num">{t('Keep')}</th><th>{t('Last run')}</th><th>{t('Last success')}</th><th className="col-actions" /></tr></thead>
              <tbody>
                {crons.map((c) => {
                  const s = scheduleOf(c), vm = vms.find((v) => v.metadata.name === s.vm), bad = pvcsQ.data ? stale(c, vm ? disksOf(vm, pvcs) : []) : [];
                  const failed = jobs.find((j) => twins(c).includes(j.metadata.ownerReferences?.[0]?.name ?? '') && jobState(j) === 'failed');
                  const isLast = failed && (failed.metadata.creationTimestamp ?? '') >= (c.status?.lastSuccessfulTime ?? '');
                  return (
                    <tr key={c.metadata.uid}>
                      <td>{vm ? vmLink(s.vm) : s.vm}</td>
                      <td title={`${s.cron} · ${s.timeZone}`}>{cronText(s.cron)}{c.spec?.suspend && <> <span className="pill idle">{t('Suspended')}</span></>}</td>
                      <td className="wrap">{s.disks.join(', ')}{bad.length > 0 && <div className="warn-text sub">{t('{d} changed since: open the schedule and save it, or its runs will fail.', { d: bad.join(', ') })}</div>}</td>
                      <td className="col-num">{s.keep}</td>
                      <td className="muted">{when(c.status?.lastScheduleTime)}{isLast && <> <span className="pill down">{t('Failed')}</span></>}</td>
                      <td className="muted">{when(c.status?.lastSuccessfulTime)}</td>
                      <td className="col-actions">
                        <button className="btn btn-sm" disabled={!ready || busy} onClick={() => act(() => Promise.all(twins(c).map((n) => k8s(ctx, resPath(CRONS, ns, n), { method: 'PATCH', headers: { 'Content-Type': 'application/merge-patch+json' }, body: JSON.stringify({ spec: { suspend: !c.spec?.suspend } }) }))))}>{c.spec?.suspend ? t('Resume') : t('Suspend')}</button>
                        <button className="icon-btn" title={t('Edit')} disabled={!ready || !vm} onClick={() => setDialog({ kind: 'schedule', vm: s.vm })}><IconPencil /></button>
                        <button className="icon-btn danger" title={t('Delete')} disabled={!ready || busy} onClick={() => setDeleting({ name: t('the schedule of {vm} (its backups stay)', { vm: s.vm }), go: () => Promise.all(twins(c).map((n) => remove(ctx, ns, CRONS, n))) })}><IconTrash /></button>
                      </td>
                    </tr>
                  );
                })}
                {!crons.length && <tr><td colSpan={7} className="muted">{t('No schedules yet.')}</td></tr>}
              </tbody>
            </table>
          </Card>

          <Card title={t('Target')} full extra={<button className="btn btn-sm" disabled={!ready} onClick={() => setDialog({ kind: 'target' })}><IconPencil /> {t('Change')}</button>}>
            {inside && <div className="callout warn bk-inside">{t('This storage runs in the cluster: whatever destroys the VMs’ disks can destroy these backups too. Fine for a test; use storage on another server for real ones.')}</div>}
            <KV rows={[[t('Repository'), <span className="mono">{target.repository.replace(/^s3:/, '')}</span>], [t('Encryption'), t('on, password in the Secret {s}', { s: SECRET })]]} />
          </Card>
        </div>
      )}

      {dialog?.kind === 'files' && <RestoreFilesDialog ctx={ctx} ns={ns} vms={vms} pvcs={pvcs} onClose={close} />}
      {dialog?.kind === 'target' && <TargetDialog ctx={ctx} ns={ns} cur={target} secrets={secretsQ.data ?? []} onClose={close} />}
      {(dialog?.kind === 'now' || dialog?.kind === 'schedule') && target && snapV && (
        <BackupDialog ctx={ctx} ns={ns} target={target} snapV={snapV} vms={vms} vmis={vmis} pvcs={pvcs} crons={crons} schedule={dialog.kind === 'schedule'} vm={dialog.kind === 'schedule' ? dialog.vm : undefined} onClose={close} />
      )}
      {dialog?.kind === 'download' && target && (
        <DownloadDialog b={dialog.b} onClose={close} start={(f) => download(dialog.b, f)}
          stateOf={(file) => activity.find((r) => r.kind === 'download' && r.s !== 'failed' && r.j.metadata.annotations?.['korepilot.io/file'] === file)?.text} />
      )}
      {dialog?.kind === 'restore' && target && <RestoreDialog ctx={ctx} ns={ns} target={target} b={dialog.b} vms={vms} pvcs={pvcs} onClose={close} />}
      {deleting && <ConfirmDelete what={t('Delete')} name={deleting.name} busy={busy} onOk={() => act(deleting.go)} onCancel={() => setDeleting(undefined)} />}
      {logsOf && <Logs ctx={ctx} pod={logsOf} onClose={() => setLogsOf(undefined)} />}
    </div>
  );
}
