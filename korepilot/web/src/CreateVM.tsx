import { useEffect, useState } from 'react'
import { api, type VMForm } from './api'
import { go, usePoll } from './hooks'
import { toast } from './toast'

// Image presets (online). In airgap, point the URL at a local HTTP server or registry.
const PRESETS: { label: string; type: VMForm['sourceType']; url: string; user: string }[] = [
  { label: 'Ubuntu 24.04 (cloud image)', type: 'http', url: 'https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img', user: 'ubuntu' },
  { label: 'Debian 13 (cloud image)', type: 'http', url: 'https://cloud.debian.org/images/cloud/trixie/latest/debian-13-generic-amd64.qcow2', user: 'debian' },
  { label: 'Fedora (containerdisk)', type: 'registry', url: 'quay.io/containerdisks/fedora:latest', user: 'fedora' },
  { label: 'CentOS Stream 10 (containerdisk)', type: 'registry', url: 'quay.io/containerdisks/centos-stream:10', user: 'cloud-user' },
]

const emptyForm = (ns: string): VMForm => ({
  namespace: ns,
  name: '',
  cpu: 2,
  memoryGi: 4,
  diskGi: 20,
  sourceType: 'http',
  sourceURL: PRESETS[0].url,
  sourceNamespace: ns,
  sourcePVC: '',
  storageClass: '',
  network: 'pod',
  user: PRESETS[0].user,
  password: '',
  sshKey: '',
  start: true,
})

const SAMPLE_YAML = `apiVersion: kubevirt.io/v1
kind: VirtualMachine
metadata:
  name: my-vm
spec:
  runStrategy: Always
  template:
    spec:
      domain:
        cpu: { cores: 1 }
        memory: { guest: 1Gi }
        devices:
          disks:
            - { name: root, disk: { bus: virtio } }
      volumes:
        - name: root
          containerDisk: { image: quay.io/containerdisks/fedora:latest }
`

export function CreateVM({ defaultNs, namespaces }: { defaultNs: string; namespaces: string[] }) {
  const [mode, setMode] = useState<'form' | 'yaml'>('form')
  return (
    <section>
      <div className="toolbar">
        <a className="back" href="#/">
          ← VMs
        </a>
        <h1>Create a virtual machine</h1>
        <div className="spacer" />
        <div className="segmented">
          <button className={mode === 'form' ? 'active' : ''} onClick={() => setMode('form')}>
            Form
          </button>
          <button className={mode === 'yaml' ? 'active' : ''} onClick={() => setMode('yaml')}>
            YAML
          </button>
        </div>
      </div>
      {mode === 'form' ? <Form defaultNs={defaultNs} namespaces={namespaces} /> : <YamlCreate defaultNs={defaultNs} namespaces={namespaces} />}
    </section>
  )
}

function Form({ defaultNs, namespaces }: { defaultNs: string; namespaces: string[] }) {
  const [f, setF] = useState<VMForm>(() => emptyForm(defaultNs))
  const [preview, setPreview] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const scs = usePoll(() => api.storageClasses(), [], 0)
  const nets = usePoll(() => api.networks(f.namespace), [f.namespace], 0)
  const set = <K extends keyof VMForm>(k: K, v: VMForm[K]) => setF((x) => ({ ...x, [k]: v }))
  const [touchedNs, setTouchedNs] = useState(false)
  useEffect(() => {
    // page opened directly: the default namespace arrives with /api/info
    if (!touchedNs) setF((x) => ({ ...x, namespace: defaultNs, sourceNamespace: defaultNs }))
  }, [defaultNs, touchedNs])

  useEffect(() => {
    // default storage class once known
    const d = scs.data?.find((s) => s.default)
    if (d && !f.storageClass) set('storageClass', d.name)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scs.data])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      const r = await api.create(f)
      toast.ok(`VM ${r.name} created${f.start ? ', starting (disk import first)' : ''}`)
      go('vm', r.namespace, r.name)
    } catch (err) {
      toast.err(`Create: ${err instanceof Error ? err.message : err}`)
    } finally {
      setBusy(false)
    }
  }
  const showYaml = async () => {
    try {
      setPreview((await api.preview(f)).yaml)
    } catch (err) {
      toast.err(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <form className="card form" onSubmit={submit}>
      <fieldset>
        <legend>General</legend>
        <label>
          Namespace
          <select
            value={f.namespace}
            onChange={(e) => {
              setTouchedNs(true)
              set('namespace', e.target.value)
            }}
          >
            {[...new Set([f.namespace, ...namespaces])].filter(Boolean).map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <label>
          Name
          <input required pattern="[a-z0-9]([-a-z0-9]*[a-z0-9])?" maxLength={50} placeholder="web-01" value={f.name}
            onChange={(e) => set('name', e.target.value.toLowerCase())} />
        </label>
        <label>
          vCPU
          <input type="number" min={1} max={128} value={f.cpu} onChange={(e) => set('cpu', +e.target.value)} />
        </label>
        <label>
          Memory (GiB)
          <input type="number" min={1} max={1024} value={f.memoryGi} onChange={(e) => set('memoryGi', +e.target.value)} />
        </label>
      </fieldset>

      <fieldset>
        <legend>Boot disk</legend>
        <label className="wide">
          Preset
          <select
            value=""
            onChange={(e) => {
              const p = PRESETS[+e.target.value]
              if (p) setF((x) => ({ ...x, sourceType: p.type, sourceURL: p.url, user: p.user }))
            }}
          >
            <option value="">Choose an image…</option>
            {PRESETS.map((p, i) => (
              <option key={p.label} value={i}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Source
          <select value={f.sourceType} onChange={(e) => set('sourceType', e.target.value as VMForm['sourceType'])}>
            <option value="http">HTTP(S) image (qcow2 / raw / iso)</option>
            <option value="registry">Container disk (registry)</option>
            <option value="pvc">Clone a PVC</option>
            <option value="blank">Blank disk</option>
          </select>
        </label>
        {(f.sourceType === 'http' || f.sourceType === 'registry') && (
          <label className="wide">
            {f.sourceType === 'http' ? 'Image URL' : 'Image (registry/repo:tag)'}
            <input required value={f.sourceURL} onChange={(e) => set('sourceURL', e.target.value)} />
          </label>
        )}
        {f.sourceType === 'pvc' && (
          <>
            <label>
              PVC namespace
              <input required value={f.sourceNamespace} onChange={(e) => set('sourceNamespace', e.target.value)} />
            </label>
            <label>
              PVC name
              <input required value={f.sourcePVC} onChange={(e) => set('sourcePVC', e.target.value)} />
            </label>
          </>
        )}
        <label>
          Size (GiB)
          <input type="number" min={1} value={f.diskGi} onChange={(e) => set('diskGi', +e.target.value)} />
        </label>
        <label>
          Storage class
          <select value={f.storageClass} onChange={(e) => set('storageClass', e.target.value)}>
            <option value="">(cluster default)</option>
            {scs.data?.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
                {s.default ? ' (default)' : ''}
              </option>
            ))}
          </select>
        </label>
      </fieldset>

      <fieldset>
        <legend>Network</legend>
        <label className="wide">
          Interface
          <select value={f.network} onChange={(e) => set('network', e.target.value)}>
            <option value="pod">Pod network (NAT, masquerade)</option>
            {nets.data?.map((n) => (
              <option key={n.namespace + '/' + n.name} value={n.namespace === f.namespace ? n.name : `${n.namespace}/${n.name}`}>
                Bridge: {n.namespace}/{n.name}
              </option>
            ))}
          </select>
        </label>
      </fieldset>

      <fieldset>
        <legend>Cloud-init</legend>
        <label>
          User
          <input value={f.user} placeholder="ubuntu" onChange={(e) => set('user', e.target.value)} />
        </label>
        <label>
          Password
          <input type="password" autoComplete="new-password" value={f.password} onChange={(e) => set('password', e.target.value)} />
        </label>
        <label className="wide">
          SSH public key(s)
          <textarea rows={2} placeholder="ssh-ed25519 AAAA…" value={f.sshKey} onChange={(e) => set('sshKey', e.target.value)} />
        </label>
        <p className="muted small wide">The password is stored in the VM spec (cloud-init userData): prefer an SSH key.</p>
      </fieldset>

      <div className="toolbar">
        <label className="check">
          <input type="checkbox" checked={f.start} onChange={(e) => set('start', e.target.checked)} /> Start after creation
        </label>
        <div className="spacer" />
        <button type="button" className="btn" onClick={showYaml}>
          Show YAML
        </button>
        <button className="btn btn-primary" disabled={busy}>
          {busy ? 'Creating…' : 'Create'}
        </button>
      </div>
      {preview && <pre className="code">{preview}</pre>}
    </form>
  )
}

function YamlCreate({ defaultNs, namespaces }: { defaultNs: string; namespaces: string[] }) {
  const [ns, setNs] = useState(defaultNs)
  const [text, setText] = useState(SAMPLE_YAML)
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    try {
      const r = await api.createManifest(text, ns)
      toast.ok(`${r.kind} ${r.name} created`)
      if (r.kind === 'VirtualMachine') go('vm', r.namespace, r.name)
    } catch (e) {
      toast.err(`Create: ${e instanceof Error ? e.message : e}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="card">
      <div className="toolbar">
        <span className="muted small">VirtualMachine or DataVolume. Namespace used if metadata.namespace is empty:</span>
        <select value={ns} onChange={(e) => setNs(e.target.value)}>
          {[...new Set([ns, ...namespaces])].filter(Boolean).map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
        <div className="spacer" />
        <button className="btn btn-primary" disabled={busy} onClick={submit}>
          {busy ? 'Creating…' : 'Create'}
        </button>
      </div>
      <textarea className="code" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
    </div>
  )
}
