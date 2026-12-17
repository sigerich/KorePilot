// Images page: disk images kept by KorePilot itself (backend -images-dir), for clusters without S3.
// Upload a cloud image (.img / .qcow2 / .iso, or .gz / .xz of one), then make a DataVolume from it:
// CDI's http importer downloads it from KorePilot's internal image port.
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { IconDisk, IconImage, IconPlus, IconSearch, IconTrash, IconUpload, IconX } from './Icons';
import { t } from './i18n';
import { deleteImage, fmtBytes, IMAGE_NAME_RE, imagesKey, imageUrl, safeImageName, StoredImage, Upload, uploadImage, useImages } from './images';
import { DV, NewDataVolume } from './Storage';
import { age, VM } from './vm';
import { CopyButton, Field, HelpLink } from './ui';

type Pending = { file: File; name: string; exists: boolean };

export function ImagesView({ ctx, ns, dvs, vms }: { ctx: string; ns: string; dvs: DV[]; vms: VM[] }) {
  const qc = useQueryClient();
  const store = useImages();
  const [filter, setFilter] = useState('');
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [pending, setPending] = useState<Pending>();
  const [del, setDel] = useState<StoredImage>();
  const [newDv, setNewDv] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [drag, setDrag] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const images = store.data?.images ?? [];
  const shown = images.filter((i) => i.name.toLowerCase().includes(filter.toLowerCase()));
  const refresh = () => qc.invalidateQueries({ queryKey: imagesKey });

  // DataVolumes (and VM disk templates) importing from a stored image.
  const usersOfImage = (name: string) => {
    const url = imageUrl(store.data, name);
    return [
      ...dvs.filter((d) => d.spec?.source?.http?.url === url).map((d) => d.metadata.name),
      ...vms.filter((v) => (v.spec?.dataVolumeTemplates ?? []).some((d: any) => d.spec?.source?.http?.url === url)).map((v) => v.metadata.name),
    ];
  };

  const pick = (file?: File) => {
    if (!file) return;
    const name = safeImageName(file.name);
    setPending({ file, name, exists: images.some((i) => i.name === name) });
  };

  const start = (p: Pending) => {
    setPending(undefined);
    setErr(undefined);
    const up = uploadImage(p.file, p.name, ns, p.exists, (sent) =>
      setUploads((all) => all.map((u) => (u === up ? Object.assign(u, { sent }) : u)).slice()),
    );
    setUploads((all) => [...all, up]);
    up.done
      .then(refresh)
      .catch((e) => e?.name !== 'AbortError' && setErr(`${t('Upload')} ${p.name}: ${e.message}`))
      .finally(() => setUploads((all) => all.filter((u) => u !== up)));
  };

  const remove = async (img: StoredImage) => {
    setBusy(true);
    try {
      await deleteImage(img.name, ns);
      setErr(undefined);
      refresh();
    } catch (e: any) {
      setErr(`${t('Delete')} ${img.name}: ${e.message}`);
    } finally {
      setBusy(false);
      setDel(undefined);
    }
  };

  const off = store.data && !store.data.enabled;
  // Local run: the importer pods (in the cluster) can't download from this workstation.
  const localOnly = /^https?:\/\/(localhost|127\.|\[::1\])/.test(store.data?.baseUrl ?? '');
  const nameOk = pending && IMAGE_NAME_RE.test(pending.name);
  const tooBig = pending && !!store.data?.maxSize && pending.file.size > store.data.maxSize;

  return (
    <div
      className={`browser ${drag ? 'dropping' : ''}`}
      onDragOver={(e) => { if (!off && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true); } }}
      onDragLeave={(e) => e.currentTarget === e.target && setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); if (!off) pick(e.dataTransfer.files[0]); }}
    >
      <div className="browser-head">
        <div className="page-title"><h1>{t('Images')}</h1><HelpLink topic="images" /></div>
        <div className="toolbar">
          <label className="search small">
            <IconSearch />
            <input placeholder={t('Filter images')} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
          <input ref={fileInput} type="file" hidden onChange={(e) => (pick(e.target.files?.[0]), (e.target.value = ''))} />
          <button className="btn btn-primary" disabled={!store.data?.enabled} onClick={() => fileInput.current?.click()}>
            <IconUpload /> {t('Upload image')}
          </button>
        </div>
      </div>

      {err && (
        <div className="errbar">
          <span>{err}</span>
          <button className="icon-btn" onClick={() => setErr(undefined)} aria-label={t('Dismiss')}><IconX /></button>
        </div>
      )}

      {localOnly && (
        <div className="notice">
          {t('Local run: images are stored on this machine ({url}), which the cluster’s importer pods can’t reach. Uploads work; DataVolume imports from them will fail until KorePilot runs in the cluster (or with -images-listen and -images-url set to an address the pods can reach).', { url: store.data!.baseUrl! })}
        </div>
      )}

      {uploads.length > 0 && (
        <div className="uploads">
          {uploads.map((u) => {
            const pct = u.size ? (100 * u.sent) / u.size : 0;
            const secs = (Date.now() - u.started) / 1000;
            const rate = secs > 1 ? u.sent / secs : 0;
            return (
              <div key={u.name + u.started} className="upload-row">
                <IconUpload />
                <span className="mono truncate">{u.name}</span>
                <div className="usage">
                  <div className="usage-bar"><div style={{ width: `${pct}%` }} /></div>
                  <span>
                    {u.sent >= u.size ? t('Writing to disk…') : `${fmtBytes(u.sent)} / ${fmtBytes(u.size)}`}
                    {rate > 0 && u.sent < u.size ? ` · ${fmtBytes(rate)}/s` : ''}
                  </span>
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
          <div className="state"><p>{t('Images')}: {(store.error as Error).message}</p></div>
        ) : !store.data ? (
          <div className="state"><p>{t('Loading…')}</p></div>
        ) : off ? (
          <div className="state">
            <IconImage width={28} height={28} />
            <p>{t('The image store is off.')}</p>
            <p className="muted">{t('Start KorePilot with -images-dir (the Helm chart does, with imageStore.enabled).')}</p>
          </div>
        ) : shown.length === 0 ? (
          <div className="state">
            <IconImage width={28} height={28} />
            <p>{filter ? t('No images matching “{q}”.', { q: filter }) : t('No images yet. Upload a cloud image (.img, .qcow2, .iso), or drop it here.')}</p>
          </div>
        ) : (
          <table className="objects">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                <th className="col-num">{t('Size')}</th>
                <th>{t('Used by')}</th>
                <th className="hide-sm">{t('Uploaded')}</th>
                <th className="col-actions" />
              </tr>
            </thead>
            <tbody>
              {shown.map((img) => {
                const users = usersOfImage(img.name);
                return (
                  <tr key={img.name}>
                    <td>
                      <span className="name"><IconImage /><span className="truncate mono">{img.name}</span></span>
                    </td>
                    <td className="col-num">{fmtBytes(img.size)}</td>
                    <td>{users.length ? users.join(', ') : <span className="muted">—</span>}</td>
                    <td className="hide-sm muted">{age(img.modified)}</td>
                    <td className="col-actions">
                      <CopyButton text={imageUrl(store.data, img.name)} />
                      <button className="icon-btn" title={t('New DataVolume from this image')} onClick={() => setNewDv(img.name)}>
                        <IconPlus />
                      </button>
                      <button className="icon-btn danger" title={t('Delete')} disabled={busy} onClick={() => setDel(img)}>
                        <IconTrash />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="browser-foot">
        {t(shown.length === 1 ? '{n} image' : '{n} images', { n: shown.length })}
        {shown.length > 0 && ` · ${fmtBytes(shown.reduce((a, i) => a + i.size, 0))}`}
        {store.data?.baseUrl && <span className="muted"> · {t('served to importers at')} <span className="mono">{store.data.baseUrl}</span></span>}
      </div>

      {pending && (
        <div className="modal-backdrop" onClick={() => setPending(undefined)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="dialog-head">
              <h2>{t('Upload image')}</h2>
              <button className="icon-btn" onClick={() => setPending(undefined)} aria-label={t('Close')}><IconX /></button>
            </div>
            <div className="dialog-body">
              <Field label={t('Name')} wide hint={fmtBytes(pending.file.size)}>
                <input
                  className="mono"
                  value={pending.name}
                  onChange={(e) => setPending({ ...pending, name: e.target.value, exists: images.some((i) => i.name === e.target.value) })}
                  autoFocus
                />
              </Field>
              {!nameOk && <p className="err">{t("Letters, digits, '.', '_' and '-', starting with a letter or digit")}</p>}
              {tooBig && <p className="err">{t('Larger than the {max} limit', { max: fmtBytes(store.data!.maxSize!) })}</p>}
              {pending.exists && nameOk && (
                <p className="warn-text">{t('{name} already exists: uploading replaces it. DataVolumes already imported keep their copy.', { name: pending.name })}</p>
              )}
            </div>
            <div className="dialog-foot">
              <span className="spacer" />
              <button className="btn" onClick={() => setPending(undefined)}>{t('Cancel')}</button>
              <button className="btn btn-primary" disabled={!nameOk || tooBig} onClick={() => start(pending)}>
                {pending.exists ? t('Replace') : t('Upload')}
              </button>
            </div>
          </div>
        </div>
      )}

      {del && (
        <div className="modal-backdrop" onClick={() => setDel(undefined)}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="dialog-head">
              <h2>{t('Delete image')}</h2>
              <button className="icon-btn" onClick={() => setDel(undefined)} aria-label={t('Close')}><IconX /></button>
            </div>
            <p className="dialog-body">
              {t('Delete {n}? DataVolumes already imported from it keep their data; imports still running or not started yet will fail.', { n: del.name })}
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

      {newDv && (
        <NewDataVolume
          ctx={ctx}
          ns={ns}
          dvs={dvs}
          vms={vms}
          initial={{ source: 'http', url: imageUrl(store.data, newDv), secret: '' }}
          onClose={() => setNewDv(undefined)}
          onCreated={() => (location.hash = '#/storage')}
        />
      )}
      {drag && <div className="drop-hint"><IconDisk width={28} height={28} /> {t('Drop the image to upload it')}</div>}
    </div>
  );
}
