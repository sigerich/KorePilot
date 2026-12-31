// An object's YAML in a side drawer: read-only, then Edit for who may update it. Apply is a PUT with the
// resourceVersion that was read, so nobody's change is overwritten unseen. A 409 because only the status moved
// (a running VM's does all the time) is retried; when someone changed the object itself, both sets of changes are
// merged in the editor, and nothing is saved until Apply is pressed again.
import { useEffect, useMemo, useState } from 'react';
import { stringify } from 'yaml';
import { t } from './i18n';
import { IconPencil, IconX } from './Icons';
import { k8s, K8sError, KObj, Res, resPath, useCan } from './k8s';
import { CopyButton } from './ui';
import { diffPaths, editable, fromText, merge3, Overlap, putBody, toText } from './yamlEdit';

const MAX_PATHS = 8;
const short = (v: unknown) => {
  if (v === undefined) return t('(removed)');
  const s = JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
};

function Paths({ paths }: { paths: string[] }) {
  return (
    <span className="mono">
      {paths.slice(0, MAX_PATHS).join(' · ')}
      {paths.length > MAX_PATHS && ` · ${t('and {n} more', { n: paths.length - MAX_PATHS })}`}
    </span>
  );
}

export function YamlDrawer({ ctx, res, o, onClose, onSaved }: {
  ctx: string;
  res: Res;
  o: KObj;
  onClose: () => void;
  /** for pages that poll: reload now */
  onSaved?: () => void;
}) {
  const { name, namespace } = o.metadata;
  const path = resPath(res, namespace, name);
  const can = useCan(ctx, namespace ?? '', 'update', res, name);
  const [saved, setSaved] = useState<KObj>(); // the API server's answer, until the page has a newer object
  useEffect(() => setSaved(undefined), [o.metadata.resourceVersion]);
  const [applied, setApplied] = useState(false);
  const [base, setBase] = useState<KObj>(); // editing: the version the edit started from
  const [text, setText] = useState('');
  const [merged, setMerged] = useState<{ theirs: string[]; overlaps: Overlap[] }>();
  const [leaving, setLeaving] = useState<() => void>(); // asked to leave with unsaved changes
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  const shown = saved ?? o;
  const view = stringify({ ...shown, metadata: { ...shown.metadata, managedFields: undefined } });

  const draft = useMemo((): { obj?: KObj; changes: string[]; error?: string } => {
    if (!base) return { changes: [] };
    try {
      const obj = fromText(text);
      if (!obj) return { changes: [], error: t('Not a Kubernetes object: apiVersion, kind and metadata are needed.') };
      const changes = diffPaths(editable(base), obj);
      const fixed = ['apiVersion', 'kind', 'metadata.name', 'metadata.namespace'].find((p) => changes.includes(p));
      return fixed ? { changes, error: t('{p} can’t be changed on an existing object.', { p: fixed }) } : { obj, changes };
    } catch (e: any) {
      return { changes: [], error: e.message };
    }
  }, [base, text]);

  const edit = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const cur = await k8s<KObj>(ctx, path);
      setBase(cur);
      setText(toText(cur));
      setApplied(false);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  const stop = () => {
    setBase(undefined);
    setMerged(undefined);
    setLeaving(undefined);
    setErr(undefined);
  };
  const leave = (go: () => void) => (base && text !== toText(base) ? setLeaving(() => go) : go());

  const apply = async () => {
    if (!base || !draft.obj) return;
    setBusy(true);
    setErr(undefined);
    let from = base;
    try {
      for (let left = 5; ; left--) {
        try {
          // Strict: a mistyped field is an error, not dropped without a word
          setSaved(await k8s<KObj>(ctx, `${path}?fieldValidation=Strict`, { method: 'PUT', body: JSON.stringify(putBody(from, draft.obj)) }));
          setApplied(true);
          stop();
          onSaved?.();
          return;
        } catch (e) {
          if (!(e instanceof K8sError) || e.status !== 409 || !left) throw e;
        }
        const now = await k8s<KObj>(ctx, path);
        if (now.metadata.uid !== from.metadata.uid) throw new Error(t('{n} was deleted and created again meanwhile. Copy your changes, then open it again.', { n: name }));
        const theirs = diffPaths(editable(from), editable(now));
        if (theirs.length) {
          const m = merge3(editable(from), draft.obj, editable(now));
          setBase(now);
          setText(toText(m.value));
          setMerged({ theirs, overlaps: m.overlaps });
          return;
        }
        from = now; // only its status moved
      }
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    // while editing, a click beside the drawer (or a text selection ending there) doesn't close it
    <div className="drawer-backdrop" onClick={base ? undefined : onClose}>
      <div className={`drawer ${base ? 'editing' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div className="drawer-title">
            <h2>{name}</h2>
            <div className="key-line">{o.apiVersion} · {o.kind} · {namespace}</div>
          </div>
          {!base && (
            <button className="btn btn-sm" disabled={busy || can === false} title={can === false ? t('Your token does not allow this') : undefined} onClick={edit}>
              <IconPencil /> {t('Edit')}
            </button>
          )}
          <CopyButton text={base ? text : view} />
          <button className="icon-btn" onClick={() => leave(onClose)} aria-label={t('Close')}><IconX /></button>
        </div>
        {!base ? (
          <>
            {err && <p className="err drawer-note">{err}</p>}
            {applied && (
              <p className="ok drawer-note">
                {t('Applied.')}{o.kind === 'VirtualMachine' && ` ${t('A running VM takes most changes at its next restart: its page shows what waits for one.')}`}
              </p>
            )}
            <pre className="code">{view}</pre>
          </>
        ) : (
          <>
            {merged && (
              <div className="callout warn drawer-note" role="alert">
                <p><b>{t('Someone changed this object while you were editing: nothing is saved yet.')}</b></p>
                <p>{t('Changed meanwhile:')} <Paths paths={merged.theirs} /></p>
                {merged.overlaps.length > 0 ? (
                  <>
                    <p>{t('You both changed these. The text below has your value:')}</p>
                    <ul>
                      {merged.overlaps.map((c) => (
                        <li key={c.path}><b className="mono">{c.path}</b><br />{t('yours:')} <span className="mono">{short(c.mine)}</span> · {t('theirs:')} <span className="mono">{short(c.theirs)}</span></li>
                      ))}
                    </ul>
                  </>
                ) : <p>{t('The text below has their changes and yours. Check it, then apply again.')}</p>}
                <button className="btn btn-sm" disabled={busy} onClick={() => (setText(toText(base)), setMerged(undefined))}>{t('Drop my changes, keep theirs')}</button>
              </div>
            )}
            <textarea
              className="yaml-edit mono" aria-label="YAML" spellCheck={false} autoFocus readOnly={busy}
              value={text} onChange={(e) => (setText(e.target.value), setErr(undefined))}
            />
            {(draft.error || err) && <p className="err drawer-note yaml-err" role="alert">{draft.error ?? err}</p>}
            {leaving ? (
              <div className="dialog-foot">
                <span>{t('Drop your changes?')}</span>
                <span className="spacer" />
                <button className="btn" onClick={() => setLeaving(undefined)}>{t('Keep editing')}</button>
                <button className="btn btn-danger" disabled={busy} onClick={leaving}>{t('Drop them')}</button>
              </div>
            ) : (
              <div className="dialog-foot">
                <span className="muted sub yaml-changes">
                  {draft.changes.length ? <>{t('Changes:')} <Paths paths={draft.changes} /></> : !draft.error && t('No changes yet. The status and the fields the server sets are left out.')}
                </span>
                <span className="spacer" />
                <button className="btn" disabled={busy} onClick={() => leave(stop)}>{t('Cancel')}</button>
                <button className="btn btn-primary" disabled={busy || !draft.obj || !draft.changes.length} onClick={apply}>{busy ? t('Working…') : t('Apply')}</button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
