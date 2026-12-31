// Storage page: CDI DataVolumes in the VM namespace, and a dialog to create one by importing an image
// from S3 / RustFS, over HTTP (by default from KorePilot's own image store, see Images.tsx), or by
// cloning an existing DataVolume (registry and blank sources are still supported by dvSource but not
// offered for now). A VM then uses it as its disk (wizard: "Existing DataVolume"). Clicking a row shows its
// events, with those of the PVC and of the helper objects CDI makes for it (importer / clone pods, prime PVCs).
// A second tab lists every PVC of the namespace: those of DataVolumes, and those with none (the wizard's data
// disks, restored disks, VM state, volumes of other apps). PVCs no VM or pod uses are flagged and can be deleted.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useMemo, useState } from 'react';
import { stringify } from 'yaml';
import { IconDisk, IconPlus, IconSearch, IconTrash, IconX } from './Icons';
import { k8s, KObj } from './k8s';
import { t } from './i18n';
import { Condition, age, bytes, VM } from './vm';
import { AgeTh, Card, Field, HelpLink, useAgeSort } from './ui';
import { GrowButton, GrowDisk } from './DiskResize';
import { ImageStore, imageUrl, sourceDefaults, storedName, useImages } from './images';

/** Requested size of a DataVolume, in whole GiB (0 when unknown). */
export const dvGi = (d?: DV) => Math.ceil((bytes((d?.spec?.storage ?? d?.spec?.pvc)?.resources?.requests?.storage) ?? 0) / 2 ** 30);

export type DvSourceKind = 's3' | 'http' | 'registry' | 'pvc' | 'blank';

/** Suggested root image: an Ubuntu cloud image in an S3 service (s3-svc) next to the VMs. */
export const defaultImageUrl = (ns: string) => `http://s3-svc.${ns}.svc:9000/vms/noble-server-cloudimg-amd64.img`;
export const DEFAULT_S3_SECRET = 's3-credentials';

/** spec.source of a DataVolume. */
export function dvSource(kind: DvSourceKind, f: { url: string; secret: string; pvc: string }, ns: string) {
  const secretRef = f.secret ? { secretRef: f.secret } : {};
  return kind === 's3' ? { s3: { url: f.url, ...secretRef } }
    : kind === 'http' ? { http: { url: f.url, ...secretRef } }
    : kind === 'registry' ? { registry: { url: f.url.startsWith('docker://') ? f.url : `docker://${f.url}` } }
    : kind === 'pvc' ? { pvc: { namespace: ns, name: f.pvc } }
    : { blank: {} };
}

type Requests = { resources?: { requests?: { storage?: string } }; storageClassName?: string; volumeMode?: string; accessModes?: string[] };
export type DV = KObj<
  { source?: Record<string, any>; storage?: Requests; pvc?: Requests },
  { phase?: string; progress?: string; restartCount?: number; claimName?: string; conditions?: Condition[] }
>;

const NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
export const BIND_NOW = 'cdi.kubevirt.io/storage.bind.immediate.requested';
const ACCESS_SHORT: Record<string, string> = { ReadWriteOnce: 'RWO', ReadWriteMany: 'RWX', ReadOnlyMany: 'ROX', ReadWriteOncePod: 'RWOP' };

const phaseTone = (p?: string) =>
  p === 'Succeeded' ? 'live' : p === 'Failed' ? 'down' : !p || p === 'Pending' || p === 'WaitForFirstConsumer' ? 'idle' : 'warn';

/** "s3", "http"… and the URL / PVC behind it. */
function srcOf(dv: DV): [string, string] {
  const s = dv.spec?.source ?? {};
  const kind = Object.keys(s)[0] ?? '—';
  const v = s[kind] ?? {};
  return [kind, v.url ?? (v.name ? `${v.namespace ? `${v.namespace}/` : ''}${v.name}` : '')];
}

/** VMs whose volumes point at this DataVolume (or the PVC it made). */
export const usersOf = (dv: DV, vms: VM[]) =>
  vms.filter((vm) =>
    (vm.spec?.template?.spec?.volumes ?? []).some(
      (v: any) => v.dataVolume?.name === dv.metadata.name || v.persistentVolumeClaim?.claimName === dv.metadata.name,
    ),
  );

/** Image URLs already in use, offered as suggestions. */
function knownUrls(dvs: DV[], vms: VM[], ns: string) {
  const urls = new Set<string>([defaultImageUrl(ns)]);
  const add = (src?: Record<string, any>) => src && (src.s3?.url || src.http?.url) && urls.add(src.s3?.url ?? src.http?.url);
  dvs.forEach((d) => add(d.spec?.source));
  vms.forEach((v) => (v.spec?.dataVolumeTemplates ?? []).forEach((d: any) => add(d.spec?.source)));
  return [...urls].sort();
}

// noble-server-cloudimg-amd64.img -> noble-server-cloudimg-amd64
const nameFromUrl = (url: string) =>
  (url.split(/[/:]/).pop() ?? '')
    .replace(/\.(img|qcow2|raw|iso|xz|gz|tar)$/gi, '')
    .replace(/\.(img|qcow2|raw|iso)$/gi, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);

export type PVC = KObj<Requests, { phase?: string; capacity?: { storage?: string } }>;
export type Pod = KObj<{ volumes?: { persistentVolumeClaim?: { claimName?: string } }[] }>;

// "s3-bb984fb9b-qdrc4" -> "s3": a Deployment's pod by its app's name (StatefulSet pods "db-0" stay as they are).
const podApp = (n: string) => n.replace(/-[a-z0-9]{8,10}-[a-z0-9]{5}$/, '').replace(/-[a-z0-9]{5}$/, '');

const pvcTone = (p?: string) => (p === 'Bound' ? 'live' : p === 'Lost' ? 'down' : 'idle');

/** The DataVolume a PVC belongs to (CDI names the PVC after it). */
const dvOf = (p: PVC, dvs: DV[]) => dvs.find((d) => (d.status?.claimName ?? d.metadata.name) === p.metadata.name);

/** CDI's helpers, there only while an import or clone runs: prime PVCs (owned by the target PVC), scratch PVCs. */
export const isCdiHelper = (p: PVC) =>
  (p.metadata.ownerReferences ?? []).some((o) => o.kind === 'PersistentVolumeClaim' || o.kind === 'Pod')
  || (p.metadata.labels?.app === 'containerized-data-importer' && p.metadata.name.endsWith('-scratch'));

/** Who holds a PVC: VMs whose volumes name it, the VM whose state it keeps, and other pods mounting it. */
export function pvcUsers(pvc: PVC, vms: VM[], pods: Pod[]) {
  const name = pvc.metadata.name;
  const stateOf = pvc.metadata.labels?.['persistent-state-for'];
  const vmUsers = vms.filter((vm) =>
    vm.metadata.name === stateOf
    || (vm.spec?.template?.spec?.volumes ?? []).some((v: any) => v.persistentVolumeClaim?.claimName === name || v.dataVolume?.name === name));
  // virt-launcher pods are the VMs above; anything else (a database, an S3 server…) is listed by pod name.
  const podUsers = pods.filter((p) =>
    p.metadata.labels?.['kubevirt.io'] !== 'virt-launcher'
    && (p.spec?.volumes ?? []).some((v) => v.persistentVolumeClaim?.claimName === name));
  return { vms: vmUsers, pods: podUsers };
}

/** What a PVC with no DataVolume is, as far as its labels and annotations tell. */
function pvcOrigin(pvc: PVC): string {
  const m = pvc.metadata;
  if (m.labels?.['persistent-state-for']) return t('VM state (TPM / EFI)');
  if (m.annotations?.['restore.kubevirt.io/name']) return t('restored from a snapshot');
  return m.labels?.['app.kubernetes.io/managed-by'] ?? '';
}

type Doomed = { kind: 'dv'; o: DV } | { kind: 'pvc'; o: PVC };
type Tab = 'dvs' | 'pvcs';

export function StorageView({ ctx, ns, dvs, error, vms }: { ctx: string; ns: string; dvs?: DV[]; error?: Error | null; vms: VM[] }) {
  const [tab, setTab] = useState<Tab>(() => (location.hash.endsWith('/pvcs') ? 'pvcs' : 'dvs'));
  const [filter, setFilter] = useState('');
  const [creating, setCreating] = useState(false);
  const [del, setDel] = useState<Doomed>();
  const [grow, setGrow] = useState<{ claim: string }>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [open, setOpen] = useState<string>();
  const pick = (k: Tab) => {
    setTab(k);
    setOpen(undefined);
    history.replaceState(null, '', k === 'pvcs' ? '#/storage/pvcs' : '#/storage');
  };

  // PVCs and the pods mounting them: polled, not watched. Over HTTP/1.1 a browser keeps at most 6 connections
  // to a host, and each watch holds one for good: with the page's 4 watches, 2 more would stall every other request.
  // Polled on both tabs: the PVCs tab's label counts the unused ones.
  const qc = useQueryClient();
  const pvcQ = useQuery({
    queryKey: ['storage-pvcs', ctx, ns],
    queryFn: () => k8s<{ items: PVC[] }>(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims`).then((l) => l.items ?? []),
    refetchInterval: 10_000,
    refetchOnMount: 'always',
    retry: false,
  });
  const podQ = useQuery({
    queryKey: ['storage-pods', ctx, ns],
    queryFn: () => k8s<{ items: Pod[] }>(ctx, `/api/v1/namespaces/${ns}/pods`).then((l) => l.items ?? []),
    refetchInterval: 10_000,
    refetchOnMount: 'always',
    retry: false,
  });
  const pods = podQ.data ?? [];

  const match = (o: KObj) => o.metadata.name.toLowerCase().includes(filter.toLowerCase());
  const dvAge = useAgeSort('datavolumes'), pvcAge = useAgeSort('pvcs');
  const shown = dvAge.sort((dvs ?? []).filter(match));
  // Every PVC but CDI's short-lived helpers, each with its DataVolume (if any) and users.
  const pvcRows = useMemo(() => (pvcQ.data ?? []).filter((p) => !isCdiHelper(p)).map((p) => {
    const u = pvcUsers(p, vms, pods);
    const dv = dvOf(p, dvs ?? []);
    // Only a PVC with no DataVolume is "unused": a free DataVolume is a disk kept on purpose (a clone source…).
    return { p, dv, u, unused: !dv && !u.vms.length && !u.pods.length };
  }), [pvcQ.data, dvs, vms, pods]);
  const shownPvcs = pvcAge.sort(pvcRows.filter((r) => match(r.p)).map((r) => ({ ...r, metadata: r.p.metadata })));
  const unused = pvcRows.filter((r) => r.unused).length;

  const remove = async (d: Doomed) => {
    setBusy(true);
    const name = encodeURIComponent(d.o.metadata.name);
    try {
      await k8s(ctx, d.kind === 'dv'
        ? `/apis/cdi.kubevirt.io/v1beta1/namespaces/${ns}/datavolumes/${name}`
        : `/api/v1/namespaces/${ns}/persistentvolumeclaims/${name}`, { method: 'DELETE' });
      setErr(undefined);
      qc.invalidateQueries({ queryKey: ['storage-pvcs', ctx, ns] });
    } catch (e: any) {
      setErr(`${t('Delete')} ${d.o.metadata.name}: ${e.message}`);
    } finally {
      setBusy(false);
      setDel(undefined);
    }
  };

  const usedBy = (vmUsers: VM[], podUsers: Pod[] = [], flagUnused = false) => (
    <td onClick={(e) => e.stopPropagation()}>
      {vmUsers.map((v) => <a key={v.metadata.name} className="link" href={`#/vm/${encodeURIComponent(v.metadata.name)}`}>{v.metadata.name} </a>)}
      {podUsers.map((p) => <span key={p.metadata.name} className="muted" title={`${t('Pod')} ${p.metadata.name}`}>{t('pod')} {podApp(p.metadata.name)} </span>)}
      {!vmUsers.length && !podUsers.length && (flagUnused
        ? <span className="pill warn" title={t('No VM or pod uses it: maybe left over from a deleted VM')}>{t('unused')}</span>
        : <span className="muted">{t('free')}</span>)}
    </td>
  );
  const modeOf = (req: Requests) => (
    <td className="hide-sm muted" title={req.accessModes?.join(', ')}>{[req.volumeMode ?? 'Filesystem', req.accessModes?.map((m) => ACCESS_SHORT[m] ?? m).join(',')].filter(Boolean).join(' · ')}</td>
  );
  const head = (third: string, by: ReturnType<typeof useAgeSort>) => (
    <thead>
      <tr>
        <th>{t('Name')}</th>
        <th>{t('Status')}</th>
        <th>{third}</th>
        <th className="col-num">{t('Size')}</th>
        <th className="hide-sm">{t('Storage class')}</th>
        <th className="hide-sm">{t('Mode')}</th>
        <th>{t('Used by')}</th>
        <AgeTh by={by} className="hide-sm" />
        <th className="col-actions" />
      </tr>
    </thead>
  );
  const empty = (msg: string) => (
    <div className="state">
      <IconDisk width={28} height={28} />
      <p>{msg}</p>
    </div>
  );

  const dvTable = error ? (
    <div className="state"><p>DataVolumes: {error.message}</p><p>{t('Is CDI (Containerized Data Importer) installed on this cluster?')}</p></div>
  ) : !dvs ? (
    <div className="state"><p>{t('Loading…')}</p></div>
  ) : shown.length === 0 ? (
    empty(filter ? t('No DataVolumes matching “{q}”.', { q: filter }) : t('No DataVolumes in {ns}.', { ns }))
  ) : (
    <table className="objects">
      {head(t('Source'), dvAge)}
      <tbody>
        {shown.map((dv) => {
          const st = dv.status ?? {};
          const req = dv.spec?.storage ?? dv.spec?.pvc ?? {};
          const [kind, from] = srcOf(dv);
          const users = usersOf(dv, vms);
          const pct = parseFloat(st.progress ?? '');
          const running = st.phase !== 'Succeeded' && st.phase !== 'Failed' && pct > 0;
          // The "Running" condition carries the importer's complaint (bad credentials, 404…) while it retries.
          const why = st.phase !== 'Succeeded' ? st.conditions?.find((c) => c.type === 'Running' && c.message)?.message : undefined;
          const isOpen = open === dv.metadata.uid;
          return (
            <Fragment key={dv.metadata.uid}>
            <tr className="clickable" onClick={() => setOpen(isOpen ? undefined : dv.metadata.uid)} aria-expanded={isOpen}>
              <td>
                <span className="name"><IconDisk /><span className="truncate dv-name" title={dv.metadata.name}>{dv.metadata.name}</span></span>
              </td>
              <td>
                <span className={`pill ${phaseTone(st.phase)}`}>{st.phase ?? '—'}</span>
                {running && (
                  <div className="usage dv-progress" title={st.progress}>
                    <div className="usage-bar"><div style={{ width: `${Math.min(100, pct)}%` }} /></div>
                    <span>{st.progress}</span>
                  </div>
                )}
                {(why || !!st.restartCount) && (
                  <div className="muted sub wrap dv-why">
                    {why}{st.restartCount ? ` (${t('{n} restarts', { n: st.restartCount })})` : ''}
                  </div>
                )}
              </td>
              <td>
                <span className="muted">{kind}</span>{' '}
                <span className="mono truncate dv-src" title={from}>{from.split('/').pop()}</span>
              </td>
              <td className="col-num">{req.resources?.requests?.storage}</td>
              <td className="hide-sm muted">{req.storageClassName ?? t('default')}</td>
              {modeOf(req)}
              {usedBy(users)}
              <td className="hide-sm muted">{age(dv.metadata.creationTimestamp)}</td>
              <td className="col-actions" onClick={(e) => e.stopPropagation()}>
                {st.phase === 'Succeeded' && (
                  <a className="icon-btn" title={t('New VM from this DataVolume')} href={`#/new/${encodeURIComponent(dv.metadata.name)}`}>
                    <IconPlus />
                  </a>
                )}
                <button
                  className="icon-btn danger"
                  title={users.length ? t('In use by a VM') : t('Delete')}
                  disabled={busy || users.length > 0}
                  onClick={() => setDel({ kind: 'dv', o: dv })}
                >
                  <IconTrash />
                </button>
              </td>
            </tr>
            {isOpen && (
              <tr className="expand">
                <td colSpan={9}><div className="expand-fit"><DvEvents ctx={ctx} ns={ns} dv={dv} /></div></td>
              </tr>
            )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );

  const pvcTable = pvcQ.error ? (
    <div className="state"><p>PVCs: {(pvcQ.error as Error).message}</p></div>
  ) : !pvcQ.data ? (
    <div className="state"><p>{t('Loading…')}</p></div>
  ) : shownPvcs.length === 0 ? (
    empty(filter ? t('No PVCs matching “{q}”.', { q: filter }) : t('No PVCs in {ns}.', { ns }))
  ) : (
    <table className="objects">
      {head(t('Origin'), pvcAge)}
      <tbody>
        {shownPvcs.map(({ p: pvc, dv, u, unused: free }) => {
          const req = pvc.spec ?? {};
          const held = u.vms.length + u.pods.length > 0;
          const origin = pvcOrigin(pvc);
          const isOpen = open === pvc.metadata.uid;
          return (
            <Fragment key={pvc.metadata.uid}>
            <tr className="clickable" onClick={() => setOpen(isOpen ? undefined : pvc.metadata.uid)} aria-expanded={isOpen}>
              <td>
                <span className="name"><IconDisk /><span className="truncate dv-name" title={pvc.metadata.name}>{pvc.metadata.name}</span></span>
              </td>
              <td><span className={`pill ${pvcTone(pvc.status?.phase)}`}>{pvc.status?.phase ?? '—'}</span></td>
              <td>
                {dv
                  ? <span className="muted">DataVolume</span>
                  : origin ? <span className="truncate dv-src" title={origin}>{origin}</span> : <span className="muted">—</span>}
              </td>
              <td className="col-num">{pvc.status?.capacity?.storage ?? req.resources?.requests?.storage}</td>
              <td className="hide-sm muted">{req.storageClassName ?? t('default')}</td>
              {modeOf(req)}
              {usedBy(u.vms, u.pods, !dv)}
              <td className="hide-sm muted">{age(pvc.metadata.creationTimestamp)}</td>
              <td className="col-actions" onClick={(e) => e.stopPropagation()}>
                {pvc.status?.phase === 'Bound' && (
                  <GrowButton ctx={ctx} ns={ns} claim={pvc.metadata.name} onClick={() => setGrow({ claim: pvc.metadata.name })} />
                )}
                <button
                  className="icon-btn danger"
                  title={dv ? t('Part of DataVolume {n}: delete the DataVolume instead', { n: dv.metadata.name }) : held ? t('In use') : t('Delete')}
                  disabled={busy || !!dv || held || !free}
                  onClick={() => setDel({ kind: 'pvc', o: pvc })}
                >
                  <IconTrash />
                </button>
              </td>
            </tr>
            {isOpen && (
              <tr className="expand">
                <td colSpan={9}><div className="expand-fit">
                  {dv
                    ? <DvEvents ctx={ctx} ns={ns} dv={dv} />
                    : <EventsCard ctx={ctx} ns={ns} name={pvc.metadata.name} keys={[pvc.metadata.name, pvc.metadata.uid ?? '']} note={t('PVC · last hour or so, kept by the cluster')} />}
                </div></td>
              </tr>
            )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );

  return (
    <div className="browser">
      <div className="browser-head">
        <div className="page-title"><h1>{t('Storage')}</h1><HelpLink topic="storage" /></div>
        <div className="toolbar">
          <div className="seg" role="group">
            <button className={tab === 'dvs' ? 'active' : ''} onClick={() => pick('dvs')}>
              DataVolumes {dvs && <span className="muted">{dvs.length}</span>}
            </button>
            <button className={tab === 'pvcs' ? 'active' : ''} onClick={() => pick('pvcs')}>
              PVCs {pvcQ.data && <span className="muted">{pvcRows.length}</span>}
              {unused > 0 && <span className="warn-text" title={t('{n} unused', { n: unused })}> · {t('{n} unused', { n: unused })}</span>}
            </button>
          </div>
          <label className="search small">
            <IconSearch />
            <input placeholder={tab === 'pvcs' ? t('Filter PVCs') : t('Filter DataVolumes')} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
          <button className="btn btn-primary" onClick={() => setCreating(true)}><IconPlus /> {t('New DataVolume')}</button>
        </div>
      </div>

      {err && (
        <div className="errbar">
          <span>{err}</span>
          <button className="icon-btn" onClick={() => setErr(undefined)} aria-label={t('Dismiss')}><IconX /></button>
        </div>
      )}

      <div className="table-wrap">{tab === 'pvcs' ? pvcTable : dvTable}</div>

      <div className="browser-foot">
        {tab === 'pvcs' ? <>
          {t(shownPvcs.length === 1 ? '{n} PVC' : '{n} PVCs', { n: shownPvcs.length })}
          {' · '}
          {t('{n} with a DataVolume', { n: shownPvcs.filter((r) => r.dv).length })}
          {unused > 0 && <>{' · '}<span className="warn-text">{t('{n} unused', { n: unused })}</span></>}
        </> : <>
          {t(shown.length === 1 ? '{n} DataVolume' : '{n} DataVolumes', { n: shown.length })}
          {' · '}
          {t('{n} ready', { n: shown.filter((d) => d.status?.phase === 'Succeeded').length })}
        </>}
      </div>

      {creating && <NewDataVolume ctx={ctx} ns={ns} dvs={dvs ?? []} vms={vms} onClose={() => setCreating(false)} />}
      {grow && <GrowDisk ctx={ctx} ns={ns} claim={grow.claim} onClose={() => setGrow(undefined)} />}
      {del && (
        <div className="modal-backdrop" onClick={() => setDel(undefined)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="dialog-head">
              <h2>{del.kind === 'dv' ? t('Delete DataVolume') : t('Delete PVC')}</h2>
              <button className="icon-btn" onClick={() => setDel(undefined)} aria-label={t('Close')}><IconX /></button>
            </div>
            <p className="dialog-body">{del.kind === 'dv'
              ? t('Delete {n}? Its PVC and the data on it are removed. This cannot be undone.', { n: del.o.metadata.name })
              : t('Delete {n}? The data on it is removed. This cannot be undone.', { n: del.o.metadata.name })}</p>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn" onClick={() => setDel(undefined)}>{t('Cancel')}</button>
              <button className="btn btn-danger solid" disabled={busy} onClick={() => remove(del)} autoFocus>
                {busy ? t('Working…') : t('Delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

type KEvent = {
  metadata: { uid: string };
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  involvedObject?: { kind?: string; name?: string };
  lastTimestamp?: string;
  eventTime?: string;
  firstTimestamp?: string;
};

/**
 * Events of a DataVolume and everything CDI creates for it. Those helper objects are named after the
 * DataVolume ("importer-<dv>") or after the UID of the DV or of its PVC ("prime-<pvc uid>",
 * "importer-prime-<pvc uid>", "<uid>-source-pod", "tmp-pvc-<uid>"…), so a name match on any of the three
 * catches them, with no need to know CDI's exact naming per version.
 */
function DvEvents({ ctx, ns, dv }: { ctx: string; ns: string; dv: DV }) {
  const name = dv.metadata.name;
  const claim = dv.status?.claimName ?? name;
  const pvc = useQuery({
    queryKey: ['pvc', ctx, ns, claim],
    queryFn: () => k8s<KObj>(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims/${encodeURIComponent(claim)}`),
    retry: false,
  });
  const keys = [name, claim, dv.metadata.uid, pvc.data?.metadata.uid].filter(Boolean) as string[];
  return <EventsCard ctx={ctx} ns={ns} name={name} keys={keys} note={t('DataVolume, PVC, importer and clone pods · last hour or so, kept by the cluster')} />;
}

/** Recent events of the namespace whose object name is, or contains, one of the keys. */
function EventsCard({ ctx, ns, name, keys, note }: { ctx: string; ns: string; name: string; keys: string[]; note: string }) {
  keys = keys.filter(Boolean);
  const events = useQuery({
    queryKey: ['ns-events', ctx, ns],
    refetchInterval: 5_000,
    queryFn: () => k8s<{ items: KEvent[] }>(ctx, `/api/v1/namespaces/${ns}/events`),
  });
  // "importer-prime-3cd00e41-1607-…" -> "importer-prime-3cd00e41…" (full name in the tooltip)
  const short = (n = '') => n.replace(/([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '$1…');
  const evs = (events.data?.items ?? [])
    .filter((e) => {
      const n = e.involvedObject?.name ?? '';
      return keys.some((k) => n === k || n.includes(k));
    })
    .sort((a, b) => (b.lastTimestamp ?? b.eventTime ?? '').localeCompare(a.lastTimestamp ?? a.eventTime ?? ''));
  return (
    <Card title={t('Events')} full extra={<span className="muted sub">{note}</span>}>
      <table className="mini">
        <thead><tr><th>{t('Type')}</th><th>{t('Reason')}</th><th>{t('Object')}</th><th>{t('Message')}</th><th className="col-num">{t('Count')}</th><th>{t('Last seen')}</th></tr></thead>
        <tbody>
          {evs.map((e) => (
            <tr key={e.metadata.uid}>
              <td><span className={`pill ${e.type === 'Warning' ? 'warn' : 'idle'}`}>{e.type}</span></td>
              <td>{e.reason}</td>
              <td className="muted" title={`${e.involvedObject?.kind} ${e.involvedObject?.name}`}>
                <span className="truncate ev-obj">{e.involvedObject?.kind}{e.involvedObject?.name !== name ? ` ${short(e.involvedObject?.name)}` : ''}</span>
              </td>
              <td className="wrap">{e.message}</td>
              <td className="col-num">{e.count}</td>
              <td className="muted">{age(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp)}</td>
            </tr>
          ))}
          {events.data && !evs.length && <tr><td colSpan={6} className="muted">{t('No recent events.')}</td></tr>}
          {events.error && <tr><td colSpan={6} className="err">{(events.error as Error).message}</td></tr>}
          {!events.data && !events.error && <tr><td colSpan={6} className="muted">{t('Loading…')}</td></tr>}
        </tbody>
      </table>
    </Card>
  );
}

type DvForm = {
  name: string;
  source: DvSourceKind;
  url: string;
  secret: string;
  pvc: string;
  sizeGi: number;
  storageClass: string;
  volumeMode: 'Block' | 'Filesystem';
  accessMode: 'ReadWriteOnce' | 'ReadWriteMany';
  bindNow: boolean;
};

export function dvManifest(f: DvForm, ns: string) {
  return {
    apiVersion: 'cdi.kubevirt.io/v1beta1',
    kind: 'DataVolume',
    metadata: { name: f.name, namespace: ns, ...(f.bindNow ? { annotations: { [BIND_NOW]: 'true' } } : {}) },
    spec: {
      source: dvSource(f.source, f, ns),
      storage: {
        volumeMode: f.volumeMode,
        accessModes: [f.accessMode],
        ...(f.storageClass ? { storageClassName: f.storageClass } : {}),
        resources: { requests: { storage: `${f.sizeGi}Gi` } },
      },
    },
  };
}

export function NewDataVolume({ ctx, ns, dvs, vms, onClose, onCreated, initial }: {
  ctx: string;
  ns: string;
  dvs: DV[];
  vms: VM[];
  onClose: () => void;
  onCreated?: () => void;
  initial?: Partial<DvForm>;
}) {
  const [f, setF] = useState<DvForm>(() => ({
    name: nameFromUrl(initial?.url ?? defaultImageUrl(ns)),
    source: 's3',
    url: defaultImageUrl(ns),
    secret: DEFAULT_S3_SECRET,
    pvc: '',
    sizeGi: 64,
    storageClass: '',
    volumeMode: 'Block',
    accessMode: 'ReadWriteOnce',
    bindNow: true,
    ...initial,
  }));
  const [nameTouched, setNameTouched] = useState(false);
  const [showYaml, setShowYaml] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const set = <K extends keyof DvForm>(k: K, v: DvForm[K]) => setF((o) => ({ ...o, [k]: v }));

  const scs = useQuery({ queryKey: ['storageclasses', ctx], queryFn: () => k8s<{ items: KObj[] }>(ctx, '/apis/storage.k8s.io/v1/storageclasses'), retry: false, refetchOnMount: 'always' });
  const secrets = useQuery({ queryKey: ['secrets', ctx, ns], queryFn: () => k8s<{ items: KObj[] }>(ctx, `/api/v1/namespaces/${ns}/secrets`), retry: false, refetchOnMount: 'always' });
  const pvcs = useQuery({ queryKey: ['pvcs', ctx, ns], queryFn: () => k8s<{ items: KObj[] }>(ctx, `/api/v1/namespaces/${ns}/persistentvolumeclaims`), retry: false, refetchOnMount: 'always' });
  const defaultSc = scs.data?.items.find((s) => s.metadata.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true')?.metadata.name;
  const store = useImages();
  const urls = useMemo(() => knownUrls(dvs, vms, ns), [dvs, vms, ns]);
  const fromStore = storedName(store.data, f.url);
  // http starts on KorePilot's image store; s3 on the RustFS default.
  const setSource = (source: DvSourceKind) => {
    const d = sourceDefaults(source, store.data, ns);
    setF((o) => ({ ...o, source, ...d, ...(nameTouched || !d.url ? {} : { name: nameFromUrl(d.url) || o.name }) }));
  };
  const imported = ['s3', 'http', 'registry'].includes(f.source);

  // The name follows the image file until the user types one.
  const setUrl = (url: string) => setF((o) => ({ ...o, url, ...(nameTouched ? {} : { name: nameFromUrl(url) || o.name }) }));
  // Cloning a DataVolume: its PVC has the same name; the copy is at least as big as the source.
  const srcDv = dvs.find((d) => d.metadata.name === f.pvc);
  const setPvc = (pvc: string) => setF((o) => ({
    ...o,
    pvc,
    sizeGi: Math.max(o.sizeGi, dvGi(dvs.find((d) => d.metadata.name === pvc))),
    ...(nameTouched || !pvc ? {} : { name: `${pvc}-clone`.slice(0, 63) }),
  }));

  const taken = new Set([...dvs.map((d) => d.metadata.name), ...(pvcs.data?.items ?? []).map((p) => p.metadata.name)]);
  const problems = [
    !NAME_RE.test(f.name) && t('Name: lowercase letters, digits and dashes, starting and ending with a letter or digit'),
    taken.has(f.name) && t('A DataVolume or PVC named {name} already exists', { name: f.name }),
    imported && !f.url.trim() && t('Image URL is required'),
    f.source === 'pvc' && !f.pvc && t('Pick a DataVolume'),
    f.source === 'pvc' && srcDv && f.sizeGi < dvGi(srcDv) && t('Size must be at least that of the DataVolume ({n} GiB)', { n: dvGi(srcDv) }),
    !(f.sizeGi >= 1) && t('Size must be at least 1 GiB'),
  ].filter(Boolean) as string[];

  const manifest = dvManifest(f, ns);
  const create = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      await k8s(ctx, `/apis/cdi.kubevirt.io/v1beta1/namespaces/${ns}/datavolumes`, { method: 'POST', body: JSON.stringify(manifest) });
      onClose();
      onCreated?.();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="wizard dv-dialog" role="dialog" aria-label={t('New DataVolume')}>
        <div className="dialog-head">
          <h2>{t('New DataVolume')}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div className="wizard-body">
          <div className="form-grid">
            <Field label={t('Source')} hint={t('CDI imports it into a new PVC of the same name')}>
              <select value={f.source} onChange={(e) => setSource(e.target.value as DvSourceKind)}>
                <option value="s3">{t('S3 object (cloud image)')}</option>
                <option value="http">{t('HTTP(S) URL (KorePilot images)')}</option>
                {/* "pvc": clone a DataVolume through its PVC (same name). Registry and blank are off for now. */}
                <option value="pvc">{t('Existing DataVolume')}</option>
              </select>
            </Field>
            <Field label={t('Name')}>
              <input value={f.name} onChange={(e) => (setNameTouched(true), set('name', e.target.value))} />
            </Field>
            {imported && (
              <Field
                label={f.source === 'registry' ? t('Image') : t('Image URL')}
                wide
                hint={f.source === 's3' ? t('Path-style: <endpoint>/<bucket>/<key>') : f.source === 'http' ? <HttpHint store={store.data} fromStore={fromStore} /> : undefined}
              >
                <ImageUrlInput id="dv-urls" source={f.source} url={f.url} setUrl={setUrl} store={store.data} suggestions={urls} />
              </Field>
            )}
            {(f.source === 's3' || (f.source === 'http' && !fromStore)) && (
              <Field label={t('Credentials secret')} hint={f.source === 's3' ? t('Secret with accessKeyId / secretKey') : t('Optional: accessKeyId / secretKey for basic auth')}>
                <input value={f.secret} onChange={(e) => set('secret', e.target.value)} list="dv-secrets" />
                <datalist id="dv-secrets">{secrets.data?.items.map((s) => <option key={s.metadata.name} value={s.metadata.name} />)}</datalist>
              </Field>
            )}
            {f.source === 'pvc' && (
              <Field
                label={t('DataVolume')}
                hint={srcDv && srcDv.status?.phase !== 'Succeeded' ? t('Not imported yet ({phase}): the clone waits for it', { phase: srcDv.status?.phase ?? '?' }) : undefined}
              >
                <select value={f.pvc} onChange={(e) => setPvc(e.target.value)}>
                  <option value="">{t('Choose…')}</option>
                  {dvs.map((d) => (
                    <option key={d.metadata.name} value={d.metadata.name}>
                      {d.metadata.name} · {dvGi(d)} GiB · {d.status?.phase ?? '?'}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field label={t('Size (GiB)')} hint={t('At least the image’s virtual size')}>
              <input type="number" min={1} value={f.sizeGi} onChange={(e) => set('sizeGi', Number(e.target.value))} />
            </Field>
            <Field label={t('Storage class')} hint={defaultSc ? t('Empty = cluster default ({sc})', { sc: defaultSc }) : t('Empty = cluster default')}>
              <select value={f.storageClass} onChange={(e) => set('storageClass', e.target.value)}>
                <option value="">{t('Cluster default')}{defaultSc ? ` (${defaultSc})` : ''}</option>
                {scs.data?.items.map((s) => <option key={s.metadata.name}>{s.metadata.name}</option>)}
              </select>
            </Field>
            <Field label={t('Volume mode')} hint={t('Block: raw device, what KorePilot VMs use')}>
              <select value={f.volumeMode} onChange={(e) => set('volumeMode', e.target.value as DvForm['volumeMode'])}>
                <option>Block</option><option>Filesystem</option>
              </select>
            </Field>
            <Field label={t('Access mode')} hint={t('ReadWriteMany is needed for live migration (if the storage supports it)')}>
              <select value={f.accessMode} onChange={(e) => set('accessMode', e.target.value as DvForm['accessMode'])}>
                <option>ReadWriteOnce</option><option>ReadWriteMany</option>
              </select>
            </Field>
            <label className="check wide">
              <input type="checkbox" checked={f.bindNow} onChange={(e) => set('bindNow', e.target.checked)} />
              <span>
                {t('Import right away')}
                <small>{t('Otherwise, with a WaitForFirstConsumer storage class, nothing happens until a VM uses the disk')}</small>
              </span>
            </label>
          </div>

          <p className="dv-yaml-toggle">
            <button className="linkish" onClick={() => setShowYaml(!showYaml)}>{showYaml ? t('Hide YAML') : t('Show YAML')}</button>
          </p>
          {showYaml && <pre className="code inline">{stringify(manifest)}</pre>}

          {problems.length > 0 && <ul className="problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
          {err && <p className="err">{err}</p>}
        </div>
        <div className="dialog-foot">
          <button className="btn" onClick={onClose}>{t('Cancel')}</button>
          <span className="spacer" />
          <button className="btn btn-primary" disabled={busy || problems.length > 0} onClick={create}>
            {busy ? t('Creating…') : t('Create DataVolume')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Under the HTTP URL: where it comes from, or how to fill the store. */
export function HttpHint({ store, fromStore }: { store?: { enabled: boolean; images: unknown[] }; fromStore?: string }) {
  if (fromStore) return <>{t('Served by KorePilot to the importer, inside the cluster')}</>;
  if (store?.enabled && !store.images.length)
    return <>{t('No image in KorePilot yet:')} <a className="link" href="#/images">{t('upload one')}</a></>;
  return <>{t('Any HTTP(S) URL the importer pod can reach')}</>;
}

/** Image URL: for http, a pick list of KorePilot's stored images (plus "Other URL…"); else a text field with suggestions. */
export function ImageUrlInput({ id, source, url, setUrl, store, suggestions }: {
  id: string;
  source: string;
  url: string;
  setUrl: (u: string) => void;
  store?: ImageStore;
  suggestions: string[];
}) {
  const fromStore = storedName(store, url);
  const storeUrls = (store?.images ?? []).map((i) => imageUrl(store, i.name));
  return (
    <>
      {source === 'http' && !!store?.images.length && (
        <select value={fromStore ?? ''} onChange={(e) => setUrl(e.target.value ? imageUrl(store, e.target.value) : '')}>
          {store.images.map((i) => <option key={i.name} value={i.name}>{i.name}</option>)}
          <option value="">{t('Other URL…')}</option>
        </select>
      )}
      {(source !== 'http' || !fromStore) && (
        <>
          <input value={url} onChange={(e) => setUrl(e.target.value)} className="mono" list={id} placeholder={source === 'http' ? 'https://…' : undefined} />
          <datalist id={id}>{(source === 'http' ? storeUrls : suggestions).map((u) => <option key={u} value={u} />)}</datalist>
        </>
      )}
    </>
  );
}
