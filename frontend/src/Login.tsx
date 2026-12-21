// Token mode (KorePilot running in the cluster): ask for a Kubernetes bearer token, or for a username and
// password when the backend offers it (tenant accounts: it then gets a token of that account itself).
// The backend checks the token with a SelfSubjectReview and keeps it in an HttpOnly cookie; the page never stores it.
import { FormEvent, useState } from 'react';
import { IconMonitor } from './Icons';
import { LANGS, setLang, t, useLang } from './i18n';
import { ThemeSwitch } from './ui';

export type Identity = { username: string; groups?: string[] };
export type AuthInfo = {
  mode: 'kubeconfig' | 'token';
  authenticated: boolean;
  user?: Identity;
  hint?: string;
  passwordLogin?: boolean;
  /** the VM namespace comes from the signed-in account (a tenant user) */
  scoped?: boolean;
  /** the account's email, shown instead of system:serviceaccount:… */
  login?: string;
};

export function Login({ hint, passwordLogin, onDone }: { hint?: string; passwordLogin?: boolean; onDone: () => void }) {
  const lang = useLang();
  const [withToken, setWithToken] = useState(!passwordLogin);
  const [token, setToken] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(undefined);
    try {
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(withToken ? { token } : { username: username.trim(), password }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.message ?? `${r.status} ${r.statusText}`);
      setToken('');
      setPassword('');
      onDone();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form className="login-card" onSubmit={submit}>
        <div className="login-brand">
          <span className="brand-mark" aria-hidden><IconMonitor width={20} height={20} /></span>
          <div>
            <div className="login-name">KorePilot</div>
            <div className="muted sub">{t('KubeVirt console')}</div>
          </div>
          <span className="spacer" />
          <div className="login-switches">
          <ThemeSwitch light />
          <div className="lang-switch light" role="group" aria-label={t('Language')}>
            {LANGS.map((l) => (
              <button type="button" key={l} className={l === lang ? 'active' : ''} aria-pressed={l === lang} onClick={() => setLang(l)}>
                {l.toUpperCase()}
              </button>
            ))}
          </div>
          </div>
        </div>
        {withToken ? (
          <>
            <h1>{t('Sign in with a token')}</h1>
            <p className="muted">{t('Paste a Kubernetes bearer token. You get exactly the permissions of that token: KorePilot itself has none.')}</p>
            <label className="field">
              <span>{t('Token')}</span>
              <textarea
                className="mono login-token"
                rows={4}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="eyJhbGciOiJSUzI1NiIs…"
                spellCheck={false}
                autoComplete="off"
                autoFocus
              />
            </label>
            {err && <p className="err">{err}</p>}
            <button className="btn btn-primary login-go" disabled={busy || !token.trim()}>{busy ? t('Checking…') : t('Sign in')}</button>
            <div className="login-help">
              <div className="muted sub">{t('To get one:')}</div>
              <pre className="code inline">{hint || 'kubectl create token <service-account> -n <namespace> --duration=12h'}</pre>
              <div className="muted sub">{t('The token is kept in a secure cookie for this browser until it expires or you sign out.')}</div>
              {passwordLogin && (
                <button type="button" className="linkish" onClick={() => (setWithToken(false), setErr(undefined))}>
                  {t('Sign in with an email and password')}
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <h1>{t('Sign in')}</h1>
            <label className="field">
              <span>{t('Email or username')}</span>
              <input
                type="text"
                inputMode="email"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
              />
            </label>
            <label className="field">
              <span>{t('Password')}</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            </label>
            {err && <p className="err">{err}</p>}
            <button className="btn btn-primary login-go" disabled={busy || !username.trim() || !password}>{busy ? t('Checking…') : t('Sign in')}</button>
            <div className="login-help">
              <div className="muted sub">{t('Your administrator gives you your password.')}</div>
              <button type="button" className="linkish" onClick={() => (setWithToken(true), setErr(undefined))}>
                {t('Sign in with a token instead')}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
