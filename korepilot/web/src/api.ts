// Client for the KorePilot Go backend (never the Kubernetes API directly).

export interface Info {
  server: string
  context: string
  user: string
  namespace: string
  kubernetes?: string
  kubevirt?: string
  kubevirtPhase?: string
  cdi?: string
  error?: string
}

export interface VMSummary {
  namespace: string
  name: string
  status: string
  ready: boolean
  runStrategy: string
  node?: string
  ips: string[]
  cpu: string
  memory: string
  os?: string
  created: string
}

export interface VMDetail {
  summary: VMSummary
  vm: any // eslint-disable-line @typescript-eslint/no-explicit-any
  vmi: any | null // eslint-disable-line @typescript-eslint/no-explicit-any
  yaml: string
}

export interface StorageClass {
  name: string
  provisioner: string
  default: boolean
}

export interface Network {
  namespace: string
  name: string
  type: string
  device: string
  vlan?: number
}

export interface DataVolume {
  namespace: string
  name: string
  phase: string
  progress: string
  size: string
  storageClass: string
  source: string
  vm?: string
  created: string
}

export interface Node {
  name: string
  ready: boolean
  unschedulable: boolean
  roles: string[]
  vmSchedulable: boolean
  ip: string
  cpu: string
  memory: string
  kubelet: string
  os: string
  kernel: string
  arch: string
  created: string
}

export interface VMEvent {
  type: string
  reason: string
  message: string
  count: number
  time: string
  object: string
}

export interface VMForm {
  namespace: string
  name: string
  cpu: number
  memoryGi: number
  diskGi: number
  sourceType: 'http' | 'registry' | 'pvc' | 'blank'
  sourceURL: string
  sourceNamespace: string
  sourcePVC: string
  storageClass: string
  network: string
  user: string
  password: string
  sshKey: string
  start: boolean
}

export type Action = 'start' | 'stop' | 'forcestop' | 'restart' | 'pause' | 'unpause' | 'migrate' | 'softreboot'

export class ApiError extends Error {
  constructor(public code: number, message: string) {
    super(message)
  }
}

async function call<T>(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (method !== 'GET') headers['X-KorePilot'] = '1' // CSRF guard on the backend
  let payload: BodyInit | undefined
  if (body !== undefined) {
    headers['Content-Type'] = contentType
    payload = typeof body === 'string' ? body : JSON.stringify(body)
  }
  const resp = await fetch(path, { method, headers, body: payload })
  const text = await resp.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!resp.ok) {
    const m = data && typeof data === 'object' && 'message' in data ? String((data as { message: unknown }).message) : ''
    throw new ApiError(resp.status, m || text || resp.statusText)
  }
  return data as T
}

const vmPath = (ns: string, name: string) => `/api/vms/${encodeURIComponent(ns)}/${encodeURIComponent(name)}`
const nsQuery = (ns: string) => (ns ? `?namespace=${encodeURIComponent(ns)}` : '')

export const api = {
  info: () => call<Info>('GET', '/api/info'),
  namespaces: () => call<string[]>('GET', '/api/namespaces'),
  storageClasses: () => call<StorageClass[]>('GET', '/api/storageclasses'),
  networks: (ns: string) => call<Network[]>('GET', '/api/networks' + nsQuery(ns)),
  dataVolumes: (ns: string) => call<DataVolume[]>('GET', '/api/datavolumes' + nsQuery(ns)),
  nodes: () => call<Node[]>('GET', '/api/nodes'),
  vms: (ns: string) => call<VMSummary[]>('GET', '/api/vms' + nsQuery(ns)),
  vm: (ns: string, name: string) => call<VMDetail>('GET', vmPath(ns, name)),
  events: (ns: string, name: string) => call<VMEvent[]>('GET', vmPath(ns, name) + '/events'),
  action: (ns: string, name: string, a: Action) => call<void>('POST', `${vmPath(ns, name)}/${a}`),
  remove: (ns: string, name: string) => call<void>('DELETE', vmPath(ns, name)),
  replace: (ns: string, name: string, yaml: string) => call<void>('PUT', vmPath(ns, name), yaml, 'application/yaml'),
  create: (f: VMForm) => call<{ namespace: string; name: string }>('POST', '/api/vms', f),
  preview: (f: VMForm) => call<{ yaml: string }>('POST', '/api/vms?dryRun=1', f),
  createManifest: (yaml: string, ns: string) =>
    call<{ namespace: string; name: string; kind: string }>('POST', '/api/manifests' + nsQuery(ns), yaml, 'application/yaml'),
}

/** websocket URL of a VM console (vnc | console), same origin as the page */
export function consoleURL(ns: string, name: string, kind: 'vnc' | 'console'): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${location.host}${vmPath(ns, name)}/${kind}`
}

/** KubeVirt console subprotocol: raw bytes in binary frames */
export const KUBEVIRT_WS_PROTOCOL = 'plain.kubevirt.io'
