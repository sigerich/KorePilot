// Artifacts page (#/artifacts[/<folder>]): files KorePilot serves to anyone over HTTP (backend/artifacts.go):
// antivirus databases, CVE feeds, installers… Folders exist as long as they hold a file; "New folder" only
// opens an empty one in the page, which the first upload creates.
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import {
  Artifact, artifactsKey, artifactUrl, deleteArtifact, externalUrl, folderHref, join, MAX_DEPTH, PART_RE, safePart, Upload, uploadArtifact, useArtifacts, validPath,
} from './artifacts';
import { t } from './i18n';
import { IconChevron, IconFile, IconFolder, IconPlus, IconSearch, IconTrash, IconUpload, IconX } from './Icons';
import { fmtBytes } from './images';
import { Res, useCan } from './k8s';
import { CopyButton, Field, HelpLink } from './ui';
import { age } from './vm';

// Not a real API: RBAC grants verbs on it, and the backend asks the same question (artifacts.go).
const ARTIFACTS: Res = { group: 'korepilot.io', version: 'v1', plural: 'artifacts', namespaced: false };

type Entry = { name: string; path: string; folder: boolean; size: number; modified?: string; files: number };
type Pending = { files: { file: File; name: string; exists: boolean }[]; overwrite: boolean };
type Del = { path: string; folder: boolean; files: number };

/** What the folder at `dir` holds: its files, and its sub-folders with their totals. */
function entries(files: Artifact[], dir: string): Entry[] {
  const pre = dir ? `${dir}/` : '';
  const m = new Map<string, Entry>();
  for (const f of files) {
    if (!f.path.startsWith(pre)) continue;
    const rest = f.path.slice(pre.length).split('/');
    const folder = rest.length > 1;
    const e = m.get(rest[0]) ?? { name: rest[0], path: pre + rest[0], folder, size: 0, files: 0 };
    e.size += f.size;
    e.files++;
    if (!e.modified || f.modified > e.modified) e.modified = f.modified;
    m.set(rest[0], e);
  }
  return [...m.values()].sort((a, b) => (a.folder === b.folder ? a.name.localeCompare(b.name) : a.folder ? -1 : 1));
}

export function ArtifactsView({ ctx, dir: asked }: { ctx: string; dir?: string }) {
  const qc = useQueryClient();
  const store = useArtifacts();
  const dir = asked && validPath(asked) ? asked : '';
  const [filter, setFilter] = useState('');
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [pending, setPending] = useState<Pending>();
  const [del, setDel] = useState<Del>();
  const [mkdir, setMkdir] = useState<string>();
  const [empty, setEmpty] = useState<string[]>([]); // folders opened with "New folder", nothing uploaded yet
  const [script, setScript] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [drag, setDrag] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const canCreate = useCan(ctx, '', 'create', ARTIFACTS, '');
  const canDelete = useCan(ctx, '', 'delete', ARTIFACTS, '');

  const files = store.data?.files ?? [];
  const here = entries(files, dir);
  for (const p of empty) {
    const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    const name = p.slice(parent ? parent.length + 1 : 0);
    if (parent === dir && !here.some((e) => e.name === name)) here.unshift({ name, path: p, folder: true, size: 0, files: 0 });
  }
  const shown = here.filter((e) => e.name.toLowerCase().includes(filter.toLowerCase()));
  const exists = (p: string) => files.some((f) => f.path === p);
  const inDir = dir ? files.filter((f) => f.path.startsWith(`${dir}/`)) : files; // this folder, sub-folders included
  const refresh = () => qc.invalidateQueries({ queryKey: artifactsKey });

  const off = store.data && !store.data.enabled;
  const denied = t('Your token does not allow this');
  const deep = dir.split('/').length >= MAX_DEPTH;
  const crumbs = dir ? dir.split('/') : [];

  const pick = (list?: FileList | null) => {
    if (!list?.length || off || canCreate === false) return;
    const fs = [...list].map((file) => {
      const name = safePart(file.name);
      return { file, name, exists: exists(join(dir, name)) };
    });
    setPending({ files: fs, overwrite: false });
  };

  const start = (p: Pending) => {
    setPending(undefined);
    setErr(undefined);
    for (const { file, name, exists: ex } of p.files) {
      if (ex && !p.overwrite) continue;
      const up = uploadArtifact(file, join(dir, name), ex, (sent) =>
        setUploads((all) => all.map((u) => (u === up ? Object.assign(u, { sent }) : u)).slice()),
      );
      setUploads((all) => [...all, up]);
      up.done
        .then(refresh)
        .catch((e) => e?.name !== 'AbortError' && setErr(`${t('Upload')} ${up.path}: ${e.message}`))
        .finally(() => setUploads((all) => all.filter((u) => u !== up)));
    }
  };

  const remove = async (d: Del) => {
    setBusy(true);
    try {
      if (d.files) await deleteArtifact(d.path, d.folder);
      setEmpty((all) => all.filter((p) => p !== d.path && !p.startsWith(`${d.path}/`)));
      setErr(undefined);
      refresh();
    } catch (e: any) {
      setErr(`${t('Delete')} ${d.path}: ${e.message}`);
    } finally {
      setBusy(false);
      setDel(undefined);
    }
  };

  // Two addresses for the same files: the KorePilot Service inside the cluster, this page's host outside.
  const base = store.data?.baseUrl ?? '';
  const twoUrls = !!base && !base.startsWith(`${location.origin}/`);
  const slash = (folder: boolean) => (folder ? '/' : '');
  const uiBase = `${location.origin}/api/artifacts/`;
  const curl = `curl -fT daily.cvd -H "Authorization: Bearer $TOKEN" "${uiBase}${join(dir, 'daily.cvd')}?overwrite=1"`;
  const pendingOk = pending?.files.every((f) => PART_RE.test(f.name));
  const tooBig = pending?.files.some((f) => !!store.data?.maxSize && f.file.size > store.data.maxSize);
  const clashes = pending?.files.filter((f) => f.exists).length ?? 0;

  return (
    <div
      className={`browser ${drag ? 'dropping' : ''}`}
      onDragOver={(e) => { if (!off && canCreate !== false && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true); } }}
      onDragLeave={(e) => e.currentTarget === e.target && setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); pick(e.dataTransfer.files); }}
    >
      <div className="browser-head">
        <div className="page-title">
          {crumbs.length ? <a className="crumb" href={folderHref('')}>{t('Artifacts')}</a> : <h1>{t('Artifacts')}</h1>}
          {crumbs.map((c, i) => (
            <span key={i} className="crumbs-part">
              <IconChevron className="crumb-sep" />
              {i === crumbs.length - 1 ? <h1>{c}</h1> : <a className="crumb" href={folderHref(crumbs.slice(0, i + 1).join('/'))}>{c}</a>}
            </span>
          ))}
          <HelpLink topic="artifacts" />
        </div>
        <div className="toolbar">
          <label className="search small">
            <IconSearch />
            <input placeholder={t('Filter by name')} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
          <button className="btn" onClick={() => setScript(!script)} disabled={!store.data?.enabled}>{t('From a script')}</button>
          <button
            className="btn"
            disabled={!store.data?.enabled || canCreate === false || deep}
            title={canCreate === false ? denied : deep ? t('Folders go {n} deep at most', { n: MAX_DEPTH }) : undefined}
            onClick={() => setMkdir('')}
          >
            <IconPlus /> {t('New folder')}
          </button>
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => (pick(e.target.files), (e.target.value = ''))} />
          <button className="btn btn-primary" disabled={!store.data?.enabled || canCreate === false} title={canCreate === false ? denied : undefined} onClick={() => fileInput.current?.click()}>
            <IconUpload /> {t('Upload files')}
          </button>
        </div>
      </div>

      {err && (
        <div className="errbar">
          <span>{err}</span>
          <button className="icon-btn" onClick={() => setErr(undefined)} aria-label={t('Dismiss')}><IconX /></button>
        </div>
      )}
      {script && (
        <div className="notice">
          <p>{t('Upload or replace a file with any Kubernetes token whose account may create artifacts (delete: -X DELETE, a folder with ?recursive=1):')}</p>
          <div className="script-line"><code className="mono">{curl}</code><CopyButton text={curl} /></div>
        </div>
      )}

      {uploads.length > 0 && (
        <div className="uploads">
          {uploads.map((u) => {
            const pct = u.size ? (100 * u.sent) / u.size : 0;
            return (
              <div key={u.path + u.started} className="upload-row">
                <IconUpload />
                <span className="mono truncate">{u.path}</span>
                <div className="usage">
                  <div className="usage-bar"><div style={{ width: `${pct}%` }} /></div>
                  <span>{u.sent >= u.size ? t('Writing to disk…') : `${fmtBytes(u.sent)} / ${fmtBytes(u.size)}`}</span>
                </div>
                <button className="btn btn-sm" onClick={u.abort}>{t('Cancel')}</button>
              </div>
            );
          })}
          <div className="muted sub">{t('Keep this page open until the upload finishes.')}</div>
        </div>
      )}

      <div className="table-wrap">
        {store.error ? (
          <div className="state"><p>{t('Artifacts')}: {(store.error as Error).message}</p></div>
        ) : !store.data ? (
          <div className="state"><p>{t('Loading…')}</p></div>
        ) : off ? (
          <div className="state">
            <IconFolder width={28} height={28} />
            <p>{t('The artifact store is off.')}</p>
            <p className="muted">{t('Start KorePilot with -artifacts-dir (the Helm chart does, with artifactStore.enabled).')}</p>
          </div>
        ) : !shown.length ? (
          <div className="state">
            <IconFolder width={28} height={28} />
            <p>{filter ? t('Nothing to show here.') : dir ? t('Empty folder: upload a file to create it.') : t('No artifacts yet. Upload files (antivirus databases, CVE feeds, installers…), or drop them here.')}</p>
          </div>
        ) : (
          <table className="objects">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                <th className="col-num">{t('Size')}</th>
                <th className="hide-sm">{t('Modified')}</th>
                <th className="col-actions" />
              </tr>
            </thead>
            <tbody>
              {shown.map((e) => (
                <tr key={e.path}>
                  <td>
                    {e.folder ? (
                      <a className="name" href={folderHref(e.path)}>
                        <IconFolder /><span className="truncate mono">{e.name}/</span>
                        <span className="muted sub">{t(e.files === 1 ? '{n} file' : '{n} files', { n: e.files })}</span>
                      </a>
                    ) : (
                      <span className="name"><IconFile /><span className="truncate mono">{e.name}</span></span>
                    )}
                  </td>
                  <td className="col-num">{e.files ? fmtBytes(e.size) : <span className="muted">—</span>}</td>
                  <td className="hide-sm muted">{e.modified ? age(e.modified) : '—'}</td>
                  <td className="col-actions">
                    {twoUrls && <CopyButton label={t('In cluster')} title={artifactUrl(store.data, e.path) + slash(e.folder)} text={artifactUrl(store.data, e.path) + slash(e.folder)} />}
                    <CopyButton label={twoUrls ? t('External') : undefined} title={externalUrl(e.path) + slash(e.folder)} text={externalUrl(e.path) + slash(e.folder)} />
                    <button
                      className="icon-btn danger"
                      title={canDelete === false ? denied : t('Delete')}
                      disabled={busy || canDelete === false}
                      onClick={() => setDel({ path: e.path, folder: e.folder, files: e.files })}
                    >
                      <IconTrash />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="browser-foot">
        {t(inDir.length === 1 ? '{n} file' : '{n} files', { n: inDir.length })}
        {inDir.length > 0 && ` · ${fmtBytes(inDir.reduce((a, f) => a + f.size, 0))}`}
        {store.data?.enabled && (
          <span className="muted">
            {' · '}{t('served to anyone at')} <span className="mono">{externalUrl(dir) + slash(!!dir)}</span>
            {twoUrls && <>{' · '}{t('in the cluster')} <span className="mono">{artifactUrl(store.data, dir) + slash(!!dir)}</span></>}
          </span>
        )}
      </div>

      {pending && (
        <div className="modal-backdrop" onClick={() => setPending(undefined)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="dialog-head">
              <h2>{t('Upload to {dir}', { dir: `/${dir}` })}</h2>
              <button className="icon-btn" onClick={() => setPending(undefined)} aria-label={t('Close')}><IconX /></button>
            </div>
            <div className="dialog-body">
              {pending.files.map((f, i) => (
                <Field key={i} label={pending.files.length > 1 ? `${t('Name')} ${i + 1}` : t('Name')} wide hint={`${fmtBytes(f.file.size)}${f.exists ? ` · ${t('exists')}` : ''}`}>
                  <input
                    className="mono"
                    value={f.name}
                    autoFocus={i === 0}
                    onChange={(e) => setPending({ ...pending, files: pending.files.map((x, j) => (j === i ? { ...x, name: e.target.value, exists: exists(join(dir, e.target.value)) } : x)) })}
                  />
                </Field>
              ))}
              {!pendingOk && <p className="err">{t("Letters, digits, '.', '_' and '-', starting with a letter or digit")}</p>}
              {tooBig && <p className="err">{t('Larger than the {max} limit', { max: fmtBytes(store.data!.maxSize!) })}</p>}
              {clashes > 0 && (
                <label className="ns-check">
                  <input type="checkbox" checked={pending.overwrite} onChange={(e) => setPending({ ...pending, overwrite: e.target.checked })} />
                  {t('Replace the {n} that already exist (otherwise they are skipped)', { n: clashes })}
                </label>
              )}
              <p className="muted sub">{t('Anyone who can reach the artifacts address can download these files.')}</p>
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn" onClick={() => setPending(undefined)}>{t('Cancel')}</button>
              <button className="btn btn-primary" disabled={!pendingOk || tooBig || pending.files.every((f) => f.exists && !pending.overwrite)} onClick={() => start(pending)}>
                {t('Upload')}
              </button>
            </div>
          </div>
        </div>
      )}

      {mkdir !== undefined && (
        <div className="modal-backdrop" onClick={() => setMkdir(undefined)}>
          <form
            className="dialog"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              if (!PART_RE.test(mkdir)) return;
              const p = join(dir, mkdir);
              setEmpty((all) => [...new Set([...all, p])]);
              setMkdir(undefined);
              location.hash = folderHref(p);
            }}
          >
            <div className="dialog-head">
              <h2>{t('New folder')}</h2>
              <button type="button" className="icon-btn" onClick={() => setMkdir(undefined)} aria-label={t('Close')}><IconX /></button>
            </div>
            <div className="dialog-body">
              <Field label={t('Name')} wide hint={`/${join(dir, mkdir || '…')}/`}>
                <input className="mono" value={mkdir} onChange={(e) => setMkdir(e.target.value)} placeholder="clamav" autoFocus />
              </Field>
              {mkdir && !PART_RE.test(mkdir) && <p className="err">{t("Letters, digits, '.', '_' and '-', starting with a letter or digit")}</p>}
              <p className="muted sub">{t('The folder is created with the first file you upload into it.')}</p>
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button type="button" className="btn" onClick={() => setMkdir(undefined)}>{t('Cancel')}</button>
              <button type="submit" className="btn btn-primary" disabled={!PART_RE.test(mkdir)}>{t('Open')}</button>
            </div>
          </form>
        </div>
      )}

      {del && (
        <div className="modal-backdrop" onClick={() => setDel(undefined)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="dialog-head">
              <h2>{del.folder ? t('Delete folder') : t('Delete file')}</h2>
              <button className="icon-btn" onClick={() => setDel(undefined)} aria-label={t('Close')}><IconX /></button>
            </div>
            <p className="dialog-body">
              {del.folder
                ? t('Delete {p} and the {n} files in it? Clients that download them get 404 from now on.', { p: `/${del.path}/`, n: del.files })
                : t('Delete {p}? Clients that download it get 404 from now on.', { p: `/${del.path}` })}
            </p>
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
      {drag && <div className="drop-hint"><IconUpload width={28} height={28} /> {t('Drop the files to upload them to {dir}', { dir: `/${dir}` })}</div>}
    </div>
  );
}
