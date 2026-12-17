// KorePilot's own image store (backend/images.go): disk images uploaded through the UI and served to
// CDI's http importer, for clusters without S3.
import { useQuery } from '@tanstack/react-query';
import { unauthorized } from './k8s';
import { defaultImageUrl, DEFAULT_S3_SECRET, DvSourceKind } from './Storage';

export type StoredImage = { name: string; size: number; modified: string };
export type ImageStore = { enabled: boolean; baseUrl?: string; maxSize?: number; images: StoredImage[] };

export const IMAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

async function fail(r: Response): Promise<never> {
  if (r.status === 401) unauthorized();
  let msg = `${r.status} ${r.statusText}`;
  try {
    msg = (await r.json()).message ?? msg;
  } catch { /* not JSON */ }
  throw new Error(msg);
}

export const imagesKey = ['images'] as const;

export function useImages() {
  return useQuery({
    queryKey: imagesKey,
    queryFn: async (): Promise<ImageStore> => {
      const r = await fetch('/api/images');
      if (!r.ok) await fail(r);
      return r.json();
    },
    retry: false,
  });
}

export const imageUrl = (store: ImageStore | undefined, name: string) => (store?.baseUrl ?? '') + encodeURIComponent(name);

/** The store image a URL points at, if any. */
export const storedName = (store: ImageStore | undefined, url?: string) =>
  store?.baseUrl && url?.startsWith(store.baseUrl) ? decodeURIComponent(url.slice(store.baseUrl.length)) : undefined;

/** A file name made acceptable to the store: my image (1).qcow2 -> my-image-1-.qcow2 */
export const safeImageName = (name: string) =>
  name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 200);

/** URL and secret to start from when the source changes: http defaults to the KorePilot store. */
export function sourceDefaults(kind: DvSourceKind | 'dv', store: ImageStore | undefined, ns: string) {
  if (kind === 's3') return { url: defaultImageUrl(ns), secret: DEFAULT_S3_SECRET };
  if (kind === 'http') {
    const first = store?.enabled ? store.images[0] : undefined;
    return { url: store?.enabled ? (first ? imageUrl(store, first.name) : store.baseUrl ?? '') : '', secret: '' };
  }
  return {};
}

export type Upload = { name: string; size: number; sent: number; started: number; abort: () => void; done: Promise<void> };

/** PUT the file as the raw body (XHR, for upload progress). */
export function uploadImage(file: File, name: string, ns: string, overwrite: boolean, onProgress: (sent: number) => void): Upload {
  const xhr = new XMLHttpRequest();
  const done = new Promise<void>((resolve, reject) => {
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      if (xhr.status === 401) unauthorized();
      let msg = `${xhr.status} ${xhr.statusText}`;
      try {
        msg = JSON.parse(xhr.responseText).message ?? msg;
      } catch { /* not JSON */ }
      reject(new Error(msg));
    };
    xhr.onerror = () => reject(new Error('network error'));
    xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'));
  });
  const q = new URLSearchParams({ namespace: ns, ...(overwrite ? { overwrite: '1' } : {}) });
  xhr.open('PUT', `/api/images/${encodeURIComponent(name)}?${q}`);
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.send(file);
  return { name, size: file.size, sent: 0, started: Date.now(), abort: () => xhr.abort(), done };
}

export async function deleteImage(name: string, ns: string) {
  const r = await fetch(`/api/images/${encodeURIComponent(name)}?namespace=${encodeURIComponent(ns)}`, { method: 'DELETE' });
  if (!r.ok) await fail(r);
}

export function fmtBytes(n: number) {
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}
