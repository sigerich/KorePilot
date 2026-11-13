# KorePilot — pilot your virtual infrastructure on Kubernetes (prototype)

A single Go binary: a backend that talks to the Kubernetes API, plus a React (Vite) single-page app that it embeds and serves.

```
browser ──HTTP / WebSocket──▶ KorePilot (Go) ──▶ kube-apiserver (KubeVirt, CDI)
```

The browser only talks to KorePilot's own `/api/*` endpoints. It never calls the Kubernetes API directly and never sees any credentials.

## Run it from a machine outside the cluster

```bash
make build                                   # needs Go ≥ 1.24 and Node ≥ 20
./bin/korepilot --kubeconfig ~/.kube/config      # → http://127.0.0.1:8080
```

Flags (and their env equivalents):

| Flag | Default | |
|---|---|---|
| `--kubeconfig` | `$KUBECONFIG`, then `~/.kube/config`, then in-cluster | several files separated by `:` are merged, like kubectl |
| `--context` | `current-context` | |
| `--listen` (`KOREPILOT_LISTEN`) | `127.0.0.1:8080` | localhost only by default |
| `--basic-auth user:pw` (`KOREPILOT_BASIC_AUTH`) | none | **required** as soon as you listen beyond localhost |
| `--tls-cert/--tls-key` | none | serve HTTPS |

To reach it from another machine: `--listen :8443 --tls-cert ... --tls-key ... --basic-auth admin:...`, or keep the default and use `ssh -L 8080:127.0.0.1:8080 node`.

**RKE2 kubeconfig** (`/etc/rancher/rke2/rke2.yaml`): replace `server: https://127.0.0.1:6443` with the node's IP or name. That IP/name must be in the API certificate: RKE2 includes the node IPs; add others with `--tls-san`.

Supported kubeconfig credentials: token, `tokenFile`, client certificate/key (files or inline data, as in RKE2), basic auth, and `exec` plugins (kubelogin/OIDC, cloud CLIs). The deprecated `auth-provider` field is not supported. `proxy-url`, `HTTPS_PROXY` and `NO_PROXY` are honoured.

**Rights:** whoever can open the UI acts with the kubeconfig's identity. Use a dedicated ServiceAccount with the `kubevirt.io:edit` ClusterRole (installed by KubeVirt), plus read access to namespaces, events, storageclasses and network-attachment-definitions, rather than an admin kubeconfig.

## Features

Layout: a left sidebar (Compute / Storage / Network / Cluster), collapsible down to icons, with a light/dark/auto theme. To add a resource: one entry in `web/src/Sidebar.tsx`, one route in `App.tsx`, one endpoint in `resources.go`.


- **VM list:** status, node, IPs, vCPU/memory, guest OS (via the guest agent); refreshes every 3 s; filter.
- **Actions:** start, stop, force stop, restart, soft reboot, pause/resume, live migrate, delete (the disks are deleted with the VM).
- **VNC console** (noVNC) and **serial console** (xterm.js), tunnelled over WebSocket through the backend.
- **YAML:** view and edit a VM; a concurrent change is detected (409).
- **Disks** (CDI DataVolumes: owning VM, import progress, size, storage class), **Networks** (pod network + NetworkAttachmentDefinitions: type, bridge/SR-IOV, VLAN), **Storage classes**, **Nodes** (status, roles, schedulable for VMs, CPU/RAM, versions).
- **Events** for the VM, its VMI, its disks and its virt-launcher pod.
- **VM creation:**
  - Form: CPU, memory, boot disk from an HTTP image, a container disk, a PVC clone or a blank disk; storage class; pod network or a multus bridge (NetworkAttachmentDefinition); cloud-init with user, password and SSH key.
  - Free YAML: VirtualMachine or DataVolume.

## Development

```bash
make fake            # terminal 1: fake API server (no cluster) → hack/fakeapi/kubeconfig
go run . --kubeconfig hack/fakeapi/kubeconfig      # terminal 2: backend :8080
make dev-web         # terminal 3: Vite :5173 with hot reload, /api proxied to :8080
make test
```

Layout:

| File | Contents |
|---|---|
| `main.go` | flags, middlewares (basic auth, CSRF/Origin), WebSocket console proxy, SPA |
| `kubeconfig.go` | kubeconfig / in-cluster loading, credentials (token, certificate, exec), HTTP/1.1 transport |
| `kube.go` | minimal REST client (JSON, decoding of Kubernetes `Status` errors) |
| `vms.go` | `/api/*` VM endpoints, VM summary, manifest built from the form |
| `resources.go` | `/api/datavolumes`, `/api/nodes` |
| `web/src/` | React: `Sidebar`, `VMList`, `VMDetail`, `CreateVM`, `Resources` (disks, networks, SCs, nodes), `VncConsole`, `SerialConsole` |
| `hack/fakeapi` | fake API server for the demo and tests |

Security choices:

- **CSRF:** every state-changing call must carry the `X-KorePilot: 1` header.
- **WebSocket:** handshakes must come from the same origin.
- **Allowed kinds:** only `VirtualMachine` and `DataVolume` are accepted as YAML.
- **Validation:** names are validated.
- **cloud-init:** values are JSON-quoted, so nothing can be injected into the cloud-init YAML.

## Next steps

- Login per user: pass the user's token through instead of the backend's identity, as Headlamp does.
- Metrics (CPU/RAM/network charts) from Prometheus.
- Snapshots / restore, disk and NIC hot-plug, PVC upload.
- Watches instead of polling.
- Deployment as a pod (Deployment + ServiceAccount + RBAC); in-cluster mode already works.
