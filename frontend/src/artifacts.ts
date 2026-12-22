// KorePilot's artifact store (backend/artifacts.go): files in folders, served publicly over HTTP.
import { useQuery } from '@tanstack/react-query';
import { unauthorized } from './k8s';

export type Artifact = { path: string; size: number; modified: string };
export type ArtifactStore = { enabled: boolean; baseUrl?: string; maxSize?: number; files: Artifact[] };

/** One part of a path; the backend allows up to 8 of them. */
export const PART_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
export const MAX_DEPTH = 8;
export const validPath = (p: string) => !!p && p.split('/').length <= MAX_DEPTH && p.split('/').every((s) => PART_RE.test(s));

/** A file name made acceptable: "ClamAV DB (1).cvd" -> "ClamAV-DB-1-.cvd" */
export const safePart = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 200);

export const join = (...parts: string[]) => parts.filter(Boolean).join('/');
const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
/** In the cluster: the KorePilot Service's address (the backend's baseUrl). */
export const artifactUrl = (store: ArtifactStore | undefined, p: string) => (store?.baseUrl ?? '') + enc(p);
/** Outside: the address this page is served from (through Envoy), same paths. */
export const externalUrl = (p: string) => `${location.origin}/artifacts/${enc(p)}`;
export const folderHref = (p: string) => `#/artifacts${p ? `/${enc(p)}` : ''}`;

async function fail(r: Response): Promise<never> {
  if (r.status === 401) unauthorized();
  let msg = `${r.status} ${r.statusText}`;
  try {
    msg = (await r.json()).message ?? msg;
  } catch { /* not JSON */ }
  throw new Error(msg);
}

export const artifactsKey = ['artifacts'] as const;

export function useArtifacts() {
  return useQuery({
    queryKey: artifactsKey,
    queryFn: async (): Promise<ArtifactStore> => {
      const r = await fetch('/api/artifacts');
      if (!r.ok) await fail(r);
      return r.json();
    },
    retry: false,
    refetchOnMount: 'always',
  });
}

export type Upload = { path: string; size: number; sent: number; started: number; abort: () => void; done: Promise<void> };

/** PUT the file as the raw body (XHR, for upload progress). */
export function uploadArtifact(file: File, p: string, overwrite: boolean, onProgress: (sent: number) => void): Upload {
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
  xhr.open('PUT', `/api/artifacts/${enc(p)}${overwrite ? '?overwrite=1' : ''}`);
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.send(file);
  return { path: p, size: file.size, sent: 0, started: Date.now(), abort: () => xhr.abort(), done };
}

export async function deleteArtifact(p: string, recursive: boolean) {
  const r = await fetch(`/api/artifacts/${enc(p)}${recursive ? '?recursive=1' : ''}`, { method: 'DELETE' });
  if (!r.ok) await fail(r);
}
