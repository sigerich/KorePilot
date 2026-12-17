// About dialog: this KorePilot build (from /api/about), the cluster's Kubernetes / KubeVirt / CDI versions,
// and the license.
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { IconMonitor, IconX } from './Icons';
import { k8s } from './k8s';
import { t } from './i18n';
import { KV } from './ui';

export type About = {
  version: string;
  commit?: string;
  dirty?: boolean;
  buildDate?: string;
  goVersion: string;
  platform: string;
  mode: 'kubeconfig' | 'token';
  license: string;
};

export const useAbout = () =>
  useQuery({
    queryKey: ['about'],
    queryFn: async () => {
      const r = await fetch('/api/about');
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      return (await r.json()) as About;
    },
    staleTime: Infinity,
    retry: false,
  });

const fmtDate = (s?: string) => {
  if (!s) return undefined;
  const d = new Date(s);
  return isNaN(+d) ? s : d.toLocaleString();
};

export function AboutDialog({ ctx, onClose }: { ctx?: string; onClose: () => void }) {
  const about = useAbout();
  const a = about.data;
  // Cluster versions: each optional (no access, or not installed -> left out).
  const k8sV = useQuery({
    queryKey: ['about-k8s', ctx],
    enabled: !!ctx,
    retry: false,
    queryFn: () => k8s<{ gitVersion?: string }>(ctx!, '/version').then((v) => v.gitVersion),
  });
  const kvV = useQuery({
    queryKey: ['kvversion', ctx],
    enabled: !!ctx,
    retry: false,
    queryFn: () => k8s<{ gitVersion?: string }>(ctx!, '/apis/subresources.kubevirt.io/v1/version').then((v) => v.gitVersion),
  });
  const cdiV = useQuery({
    queryKey: ['about-cdi', ctx],
    enabled: !!ctx,
    retry: false,
    queryFn: () =>
      k8s<{ items?: { status?: { observedVersion?: string } }[] }>(ctx!, '/apis/cdi.kubevirt.io/v1beta1/cdis').then((l) => l.items?.[0]?.status?.observedVersion),
  });

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="dialog about" role="dialog" aria-label={t('About KorePilot')} onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          <h2 className="about-title">
            <span className="brand-mark" aria-hidden><IconMonitor width={18} height={18} /></span>
            KorePilot
            {a && <span className="chip mono">{a.version}</span>}
          </h2>
          <button className="icon-btn" onClick={onClose} aria-label={t('Close')}><IconX /></button>
        </div>
        <div className="dialog-body about-body">
          <p className="muted">{t('A KubeVirt console: virtual machines, consoles, snapshots, disks and images on Kubernetes.')}</p>

          <h3>{t('Build')}</h3>
          {about.error ? (
            <p className="err">{t('Build info unavailable: {e}', { e: (about.error as Error).message })}</p>
          ) : !a ? (
            <p className="muted">{t('Loading…')}</p>
          ) : (
            <KV rows={[
              [t('Version'), <span className="mono">{a.version}</span>],
              [t('Commit'), a.commit && <span><span className="mono">{a.commit}</span>{a.dirty && <span className="muted"> · {t('with uncommitted changes')}</span>}</span>],
              [t('Built'), fmtDate(a.buildDate)],
              ['Go', <span className="mono">{a.goVersion}</span>],
              [t('Platform'), <span className="mono">{a.platform}</span>],
              [t('Mode'), a.mode === 'token' ? t('token (each user signs in with their own Kubernetes token)') : t('kubeconfig (local)')],
            ]} />
          )}

          <h3>{t('Cluster')}</h3>
          <KV rows={[
            ['Kubernetes', k8sV.data && <span className="mono">{k8sV.data}</span>],
            ['KubeVirt', kvV.data && <span className="mono">{kvV.data}</span>],
            ['CDI', cdiV.data && <span className="mono">{cdiV.data}</span>],
            ...(!ctx || (k8sV.isFetched && !k8sV.data && !kvV.data && !cdiV.data) ? [[t('Versions'), <span className="muted">{t('not available')}</span>] as [string, ReactNode]] : []),
          ]} />

          <h3>{t('License')}</h3>
          <p>
            {t('Licensed under the')}{' '}
            <a className="link" href="https://www.apache.org/licenses/LICENSE-2.0" target="_blank" rel="noreferrer">Apache License 2.0</a>.
            <br />
            <span className="muted">Copyright 2026 <a className="link" href="https://github.com/sigerich" target="_blank" rel="noreferrer">sigerich</a></span>
            <br />
            <a className="link" href="THIRD_PARTY_NOTICES.txt" target="_blank" rel="noreferrer">{t('Third-party licenses')}</a>
            <span className="muted"> · {t('Go, React, noVNC, xterm.js and the other components included')}</span>
          </p>
        </div>
      </div>
    </div>
  );
}
