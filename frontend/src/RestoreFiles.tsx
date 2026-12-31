// "Restore from files" on the Backups page: the files a backup was downloaded as (or that another KorePilot saved)
// become a VM again. They are uploaded to the image store from here, so the dialog stays open until that is done;
// then CDI fills the disks (Activity shows it), and useFileRestores deletes the uploaded copies.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Pvc } from './backups';
import { t } from './i18n';
import { IconRestore, IconUpload } from './Icons';
import { deleteImage, imageUrl, storedName, Upload, uploadImage, useImages } from './images';
import { k8s, KObj, R, resPath } from './k8s';
import { canKeep, Definition, DVS, fileFor, FileInfo, FILES_LABEL, fits, guessGi, inspect, isImage, isUpload, macsOf, networksOf, NEW_VM, parseDefinition, Plan, restoredDisk, restoredVm, uploadName, VMS } from './restoreFiles';
import { Dialog } from './Snapshots';
import { DV } from './Storage';
import { Field } from './ui';
import { fmtBytes, VM } from './vm';
import { nextIp, nextMac, nextName, staticAddrs } from './Wizard';

const NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const post = (ctx: string, path: string, o: object) => k8s<KObj>(ctx, path, { method: 'POST', body: JSON.stringify(o) });
const drop = (ctx: string, path: string) => k8s(ctx, path, { method: 'DELETE' }).catch((e) => { if (e.status !== 404) throw e; });

type Picked = { file: File; info: FileInfo };

export function RestoreFilesDialog({ ctx, ns, vms, pvcs, onClose }: { ctx: string; ns: string; vms: VM[]; pvcs: Pvc[]; onClose: () => void }) {
  const store = useImages();
  const [def, setDef] = useState<Definition & { file: string }>();
  const [files, setFiles] = useState<Picked[]>([]);
  const [chosen, setChosen] = useState<Record<string, string>>({}); // disk -> file name, '' = left out
  const [gi, setGi] = useState<Record<string, number>>({});
  const [name, setName] = useState('');
  const [mac, setMac] = useState('');
  const [ip, setIp] = useState('');
  const [sc, setSc] = useState<string>();
  const [stage, setStage] = useState<'check' | 'upload' | 'create'>();
  const [up, setUp] = useState<Upload & { nth: number }>();
  const [err, setErr] = useState<string>();
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const busy = !!stage;

  const scs = useQuery({ queryKey: ['storageclasses', ctx], queryFn: () => k8s<{ items: KObj[] }>(ctx, '/apis/storage.k8s.io/v1/storageclasses'), retry: false, refetchOnMount: 'always' });
  const classes = scs.data?.items ?? [];
  const defaultSc = classes.find((s) => s.metadata.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true')?.metadata.name;
  const storageClass = sc ?? '';
  // Networks aren't in the files: after a clean install they may be gone, and the VM couldn't start.
  const nets = def ? networksOf(def.vm, ns) : [];
  const missing = useQuery({
    queryKey: ['restore-files', 'nets', ctx, JSON.stringify(nets)], enabled: nets.length > 0, retry: false, refetchOnMount: 'always',
    queryFn: async () => (await Promise.all(nets.map(([n, x]) => k8s(ctx, resPath(R.nads, n, x)).then(() => '', (e) => (e.status === 404 ? `${n}/${x}` : ''))))).filter(Boolean),
  });

  const pick = async (list: FileList | null) => {
    setErr(undefined);
    const all = [...(list ?? [])];
    const added: Picked[] = [];
    try {
      for (const file of all) {
        if (/\.json$/i.test(file.name)) {
          const d = file.size < 4 << 20 ? parseDefinition(await file.text()) : undefined;
          if (!d) throw new Error(t('{f} is not the definition of a VM', { f: file.name }));
          const taken = vms.some((v) => v.metadata.name === d.vm.metadata.name), keep = canKeep(d.vm, vms);
          setDef({ ...d, file: file.name });
          setChosen({});
          setGi({});
          setName(taken ? nextName(vms, `${d.vm.metadata.name}-restored`) : d.vm.metadata.name);
          setMac(keep ? macsOf(d.vm)[0] ?? '' : nextMac(vms));
          setIp(taken && staticAddrs(d.vm)[0] ? nextIp(vms) : '');
        } else if (isImage(file.name)) added.push({ file, info: await inspect(file) });
        else throw new Error(t('{f}: expected the .json and .img.gz files of a downloaded backup', { f: file.name }));
      }
    } catch (e) {
      setErr((e as Error).message);
    }
    if (added.length) setFiles((o) => [...o.filter((x) => !added.some((a) => a.file.name === x.file.name)), ...added]);
  };

  const oldMac = def && macsOf(def.vm)[0], oldIp = def && staticAddrs(def.vm)[0];
  const hasNic = !!def?.vm.spec?.template?.spec?.domain?.devices?.interfaces?.length;
  const keep = !!def && canKeep(def.vm, vms) && name === def.vm.metadata.name && mac.toLowerCase() === (oldMac ?? '');
  const disks = (def?.disks ?? []).map((d) => {
    const file = chosen[d.name] ?? fileFor(d.name, def!.vm.metadata.name, def!.file, files.map((f) => f.file.name));
    const p = files.find((f) => f.file.name === file);
    const size = d.size ?? (p && !p.info.gz ? p.info.tail : undefined);
    return { ...d, p, size, gi: size || !p ? undefined : gi[d.name] ?? guessGi(p.info, p.file.size, d.atLeast), out: chosen[d.name] === '' };
  });
  const used = disks.filter((d) => d.p);
  const twice = used.find((d, i) => used.some((x, j) => j < i && x.p === d.p));
  const taken = used.find((d) => pvcs.some((p) => p.metadata.name === `${name}-${d.name}`));
  const tooBig = used.find((d) => store.data?.maxSize && d.p!.file.size > store.data.maxSize);
  const problems = (def ? [
    !NAME_RE.test(name) && t('Name: lowercase letters, digits and dashes, starting and ending with a letter or digit'),
    vms.some((v) => v.metadata.name === name) && t('A VM named {name} already exists', { name }),
    taken && t('A PVC named {name} already exists', { name: `${name}-${taken.name}` }),
    hasNic && !MAC_RE.test(mac) && t('MAC address looks wrong (aa:bb:cc:dd:ee:ff)'),
    hasNic && vms.some((v) => macsOf(v).includes(mac.toLowerCase())) && t('MAC {mac} is already used by another VM', { mac }),
    ip && !/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(ip) && t('IP must be in CIDR form, e.g. 10.20.0.13/24'),
    ...disks.filter((d) => !d.p && !d.out).map((d) => t('Disk {d}: add its file, or leave it out', { d: d.name })),
    ...used.filter((d) => d.size && !fits(d.p!.info, d.size)).map((d) => t('{f} is not the whole disk {d}: download it again', { f: d.p!.file.name, d: d.name })),
    ...used.filter((d) => d.gi !== undefined && !(Number.isInteger(d.gi) && d.gi >= 1)).map((d) => t('Disk {d}: size must be at least 1 GiB', { d: d.name })),
    twice && t('{f} is picked for two disks', { f: twice.p!.file.name }),
    tooBig && t('{f} is larger than the image store accepts ({n})', { f: tooBig.p!.file.name, n: fmtBytes(store.data!.maxSize) ?? '' }),
    !used.length && t('Pick at least one disk'),
    scs.data && !storageClass && !defaultSc && t('Pick a storage class: this cluster has no default one'),
  ] : files.length ? [t('Add the .json file of the backup too')] : []).filter(Boolean) as string[];

  // Uploaded so far: kept for another try after an error, deleted when the dialog goes away without a VM.
  const id = useRef(Date.now().toString(36));
  const sent = useRef(new Map<File, string>());
  const now = useRef<{ gone: boolean; creating: boolean; made: boolean; up?: Upload }>({ gone: false, creating: false, made: false });
  const clean = () => { for (const n of sent.current.values()) deleteImage(n, ns).catch(() => {}); sent.current.clear(); };
  useEffect(() => {
    const s = now.current;
    s.gone = false;
    return () => {
      s.gone = true;
      s.up?.abort();
      if (!s.creating && !s.made) clean();
    };
  }, []);
  useEffect(() => {
    if (!busy) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [busy]);

  const go = async () => {
    const s = now.current, made: string[] = [];
    setErr(undefined);
    try {
      const plan: Plan = { id: id.current, name, mac, ip: ip.trim(), keep, disks: used.map((d) => d.name) };
      const vm = restoredVm(def!.vm, plan, vms);
      setStage('check'); // what the cluster would refuse, it refuses now and not after an hour of uploading
      await post(ctx, `${resPath(VMS, ns)}?dryRun=All`, vm);
      setStage('upload');
      for (const [i, d] of used.entries()) {
        const { file, info } = d.p!;
        const target = uploadName(plan.id, def!.vm.metadata.name, d.name, info.gz);
        if (sent.current.get(file) === target) continue;
        if (s.gone) return;
        const u = uploadImage(file, target, ns, true, (n) => setUp((o) => (o?.name === target ? { ...o, sent: n } : o)));
        s.up = u;
        setUp({ ...u, nth: i + 1 });
        await u.done;
        s.up = undefined;
        for (const [f, n] of sent.current) if (n === target) sent.current.delete(f); // replaced
        sent.current.set(file, target);
      }
      if (s.gone) return clean();
      s.creating = true;
      setStage('create');
      for (const d of used) {
        const o = restoredDisk(plan, ns, d.name, imageUrl(store.data, sent.current.get(d.p!.file)!), d.size ? String(d.size) : `${d.gi}Gi`, storageClass);
        await post(ctx, resPath(DVS, ns), o);
        made.push(o.metadata.name);
      }
      await post(ctx, resPath(VMS, ns), vm);
      s.made = true;
      if (!s.gone) onClose();
    } catch (e) {
      await Promise.allSettled(made.map((n) => drop(ctx, resPath(DVS, ns, n))));
      s.up = undefined;
      s.creating = false;
      if (s.gone) clean();
      else if ((e as Error).name !== 'AbortError') setErr((e as Error).message);
    } finally {
      setStage(undefined);
      setUp(undefined);
    }
  };

  const off = store.data && !store.data.enabled;
  const secs = up ? (Date.now() - up.started) / 1000 : 0;
  return (
    <Dialog
      title={t('Restore from files')}
      onClose={() => { if (!busy) onClose(); }}
      foot={
        <>
          <button className="btn" disabled={stage === 'create'} onClick={onClose}>{t('Cancel')}</button>
          <span className="spacer" />
          <button className="btn btn-primary" disabled={busy || !def || !store.data?.enabled || problems.length > 0} onClick={go}>
            <IconRestore /> {stage === 'check' ? t('Checking…') : stage === 'upload' ? t('Uploading…') : stage === 'create' ? t('Creating…') : def ? t('Create {name}', { name }) : t('Create')}
          </button>
        </>
      }
    >
      <div
        className={`rf-drop ${drag ? 'on' : ''}`}
        onDragOver={(e) => { if (!busy) { e.preventDefault(); setDrag(true); } }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); if (!busy) pick(e.dataTransfer.files); }}
      >
        <input ref={input} type="file" multiple hidden accept=".json,.gz,.img" onChange={(e) => { pick(e.target.files).finally(() => { if (input.current) input.current.value = ''; }); }} />
        <button className="btn" disabled={busy} onClick={() => input.current?.click()}><IconUpload /> {t('Choose files…')}</button>
        <span className="muted">{t('All files of one downloaded backup: its .json and an .img.gz per disk')}</span>
      </div>
      {off && <p className="warn-text">{t('KorePilot’s image store is off (imageStore in the Helm values): the disks can’t be uploaded.')}</p>}
      {def && (
        <>
          <div className="form-grid">
            <Field label={t('New VM name')}><input value={name} disabled={busy} onChange={(e) => setName(e.target.value)} /></Field>
            {hasNic && (
              <Field label={t('MAC address')} hint={oldMac && oldMac !== mac.toLowerCase() ? t('Was {v}', { v: oldMac }) : t("Fixed, so the guest's network config can match it")}>
                <input className="mono" value={mac} disabled={busy} onChange={(e) => setMac(e.target.value.trim())} />
              </Field>
            )}
            {oldIp && (
              <Field label={t('IP address / prefix')} hint={t('Was {v} (rewritten in the cloud-init network config)', { v: oldIp })}>
                <input className="mono" value={ip} placeholder={oldIp} disabled={busy} onChange={(e) => setIp(e.target.value)} />
              </Field>
            )}
            <Field label={t('Storage class')}>
              <select value={storageClass} disabled={busy} onChange={(e) => setSc(e.target.value)}>
                <option value="">{defaultSc ? t('Default ({n})', { n: defaultSc }) : t('Default')}</option>
                {classes.map((s) => <option key={s.metadata.name}>{s.metadata.name}</option>)}
              </select>
            </Field>
          </div>
          <table className="mini rf-disks">
            <thead><tr><th>{t('Disk')}</th><th>{t('File')}</th><th className="col-num">{t('Size')}</th></tr></thead>
            <tbody>
              {disks.map((d) => (
                <tr key={d.name}>
                  <td className="mono">{d.name}</td>
                  <td>
                    <select aria-label={t('File')} value={d.out ? '-' : d.p?.file.name ?? ''} disabled={busy} onChange={(e) => setChosen({ ...chosen, [d.name]: e.target.value === '-' ? '' : e.target.value })}>
                      {!d.p && !d.out && <option value="">{t('Choose…')}</option>}
                      {files.map((f) => <option key={f.file.name}>{f.file.name}</option>)}
                      <option value="-">{t('Leave this disk out')}</option>
                    </select>
                  </td>
                  <td className="col-num">
                    {d.size ? fmtBytes(d.size) : d.gi !== undefined && (
                      <span className="rf-size" title={t('The files don’t say it: at least the size the disk had')}>
                        <input type="number" min={1} aria-label={t('Size (GiB)')} value={d.gi} disabled={busy} onChange={(e) => setGi({ ...gi, [d.name]: Number(e.target.value) })} /> GiB
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {disks.some((d) => d.gi !== undefined) && <p className="warn-text">{t('These files don’t say how big the disks were. Check the sizes: a disk smaller than its image can’t be filled.')}</p>}
          {!!missing.data?.length && <p className="warn-text">{t('Missing here: network {n}. The VM is made, but starts only once that exists.', { n: missing.data.join(', ') })}</p>}
          <p className="muted sub">
            {keep ? t('Its name and MAC are free here: the VM comes back as the machine it was.') : t('The VM becomes a new machine: cloud-init sets it up again at its first start. Settings made inside the guest (a static address) come along.')}{' '}
            {t('It stays stopped until you start it.')}
          </p>
        </>
      )}
      {up && (
        <div className="upload-row rf-up">
          <IconUpload />
          <span className="truncate">{t('Disk {i} of {n}', { i: up.nth, n: used.length })}</span>
          <div className="usage">
            <div className="usage-bar"><div style={{ width: `${up.size ? (100 * up.sent) / up.size : 0}%` }} /></div>
            <span>{up.sent >= up.size ? t('Writing to disk…') : `${fmtBytes(up.sent)} / ${fmtBytes(up.size)}${secs > 1 ? ` · ${fmtBytes(up.sent / secs)}/s` : ''}`}</span>
          </div>
        </div>
      )}
      {busy && <p className="muted sub">{t('Keep this page open until the upload finishes.')}</p>}
      {problems.length > 0 && <ul className="problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {err && <p className="err">{err}</p>}
    </Dialog>
  );
}

// ---------------------------------------------------------------- after the upload

export type FileRestore = { id: string; vm: string; created?: string; done: boolean; text: string; note?: string; cancel: () => Promise<void> };

/** The restores whose disks are being filled. Once one is done, its uploaded files are deleted and it leaves the list. */
export function useFileRestores(ctx: string, ns: string, enabled: boolean, onError: (m: string) => void, onDone: (vm: string) => void) {
  const store = useImages();
  const q = useQuery({
    queryKey: ['backups', ctx, ns, 'file-restores'], retry: false, refetchOnMount: 'always', refetchInterval: 5_000,
    queryFn: () => k8s<{ items: DV[] }>(ctx, `${resPath(DVS, ns)}?labelSelector=${encodeURIComponent(FILES_LABEL)}`).then((l) => l.items ?? []),
  });
  const sets = new Map<string, DV[]>();
  for (const d of q.data ?? []) sets.set(d.metadata.labels![FILES_LABEL], [...(sets.get(d.metadata.labels![FILES_LABEL]) ?? []), d]);
  const dropFiles = async (id: string, dvs: DV[]) => {
    const there = (await store.refetch()).data;
    for (const d of dvs) {
      const n = storedName(there, d.spec?.source?.http?.url);
      if (isUpload(id, n) && there!.images.some((i) => i.name === n)) await deleteImage(n, ns);
    }
  };
  const list = [...sets].map(([id, dvs]): FileRestore => {
    const left = dvs.filter((d) => d.status?.phase !== 'Succeeded');
    const pct = left.map((d) => parseFloat(d.status?.progress ?? '')).filter((n) => !isNaN(n));
    const run = left.flatMap((d) => (d.status?.conditions ?? []).filter((c: any) => c.type === 'Running' && c.status !== 'True' && /err|fail|unable/i.test(`${c.reason} ${c.message}`)))[0] as any;
    const vm = dvs[0].metadata.annotations?.[NEW_VM] ?? '';
    return {
      id, vm, created: dvs.map((d) => d.metadata.creationTimestamp ?? '').sort()[0], done: !left.length, note: run?.message,
      text: left.length ? `${t('Filling the disks')}${pct.length === left.length && pct.length ? ` ${Math.floor(Math.min(...pct))} %` : ''}` : t('Complete'),
      // Only the VM this restore made: one of the same name made since is not touched.
      cancel: async () => {
        const cur = await k8s<KObj>(ctx, resPath(VMS, ns, vm)).catch((e) => { if (e.status === 404) return undefined; throw e; });
        if (cur?.metadata.annotations?.[FILES_LABEL] === id) await drop(ctx, resPath(VMS, ns, vm));
        for (const d of dvs) await drop(ctx, resPath(DVS, ns, d.metadata.name));
        await dropFiles(id, dvs);
        await q.refetch();
      },
    };
  });
  const tried = useRef(new Set<string>());
  useEffect(() => {
    if (!enabled) return;
    for (const r of list.filter((x) => x.done && !tried.current.has(x.id))) {
      tried.current.add(r.id);
      const dvs = sets.get(r.id)!;
      (async () => {
        await dropFiles(r.id, dvs);
        for (const d of dvs) await k8s(ctx, resPath(DVS, ns, d.metadata.name), { method: 'PATCH', headers: { 'Content-Type': 'application/merge-patch+json' }, body: JSON.stringify({ metadata: { labels: { [FILES_LABEL]: null } } }) });
        onDone(r.vm);
        await q.refetch();
      })().catch((e) => onError((e as Error).message));
    }
  });
  return { list, refetch: q.refetch };
}
