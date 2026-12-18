# KorePilot: a web UI for KubeVirt

KorePilot is an open-source **KubeVirt UI**: a web console to create, run and manage KubeVirt virtual machines
on Kubernetes, with VNC and serial consoles, snapshots, CDI DataVolumes, GPUs and metrics.

It is a React app with a small Go backend. The backend knows nothing about KubeVirt: it forwards
`/k8s/{context}/...` to the Kubernetes API server, with either your kubeconfig (on a workstation) or the
signed-in user's token (in a cluster). It also keeps an optional store of disk images for CDI.

```
browser ──/api/contexts, /api/login──► Go backend ── kubeconfig mode: reads ~/.kube/config
        ──/k8s/{ctx}/apis/...────────► reverse proxy ──(kubeconfig credentials, or the user's token)──► kube-apiserver
        ──ws /k8s/{ctx}/.../vnc──────►   (upgrade passthrough)                                       └► virt-api (VNC, serial)
        ──/api/images────────────────► image store (PVC) ◄──:8081 /images/{name}── CDI importer pods
```

English and French UI, light and dark themes (switches at the bottom of the sidebar).

**Using KorePilot**: see the user guide, [in English](docs/user-guide.en.md) or [en français](docs/user-guide.fr.md).
It is also built into the app: **Help** in the sidebar, or the **?** next to a page's title.

![KubeVirt UI: virtual machines list](docs/screenshots/vms.png)

## Features

- **Virtual machines**: list joined with VMIs (status, node, IP), start / stop / restart / pause / freeze /
  migrate / delete, YAML view with copy, detail page (disks, network, events, snapshots, metrics),
  VNC (noVNC) and serial (xterm.js) consoles.
- **Create VM wizard**: OS profile and size (KubeVirt preferences and instancetypes) or custom cores / memory,
  root disk from S3 / RustFS, from an HTTP URL (KorePilot images by default) or an existing DataVolume (clone it,
  or use it directly), optional data disk, bridge network with a static IP/MAC (next free ones suggested),
  cloud-init user. "Clone VM" pre-fills from an existing VM. Windows profiles drop cloud-init and can attach the
  virtio-win driver CD (see [Windows VMs](#windows-vms)).
- **Change profile / size** of an existing VM from its page (Compute card), with an optional restart.
- **GPUs and host devices**: shown on the VM list (`GPU L40S`), the VM page, and per node (cards held by VMs out of
  the node's total).
- **Storage**: DataVolumes with import progress and importer errors; click one to see its events and those of
  everything CDI makes for it (PVC, prime / scratch PVCs, importer and clone pods). Create one from S3, HTTP or a
  clone of another DataVolume.
- **Images**: upload disk images into KorePilot itself (no S3 needed) and make DataVolumes from them.
- **Sizes & profiles**: the cluster's and the namespace's instancetypes and preferences, with the VMs using each.
- **Snapshots**: take, list, delete; restore in place or into a new VM (fresh MAC, IP, volume names).
- **Nodes and network**: node capacity and allocation; NetworkAttachmentDefinitions, Services, NetworkPolicies.
- **Kubernetes workloads** (the *Kubernetes* side of the sidebar): Deployments, StatefulSets, DaemonSets, Jobs, CronJobs
  and Pods of every namespace, with their pods, containers, events and YAML; live pod logs; restart and scale.
- **Metrics**: CPU, memory, network and disk charts per VM and per node, from the Prometheus Headlamp already uses
  (auto-detected by the `headlamp-prometheus=true` label, read through the API server's service proxy).
- **About**: KorePilot build, and the cluster's Kubernetes / KubeVirt / CDI versions.

## Screenshots

| | |
|---|---|
| ![KubeVirt UI: VM page](docs/screenshots/vm-detail.png) VM page: overview, compute, guest OS, network, metrics | ![KubeVirt UI: DataVolume events](docs/screenshots/storage-events.png) Storage: a DataVolume's import, with the events of its PVCs and importer pod |
| ![KubeVirt UI: new VM wizard](docs/screenshots/wizard.png) New VM wizard | ![KubeVirt UI: network](docs/screenshots/network.png) Network: topology, NADs, VM interfaces, NetworkPolicies |
| ![KubeVirt UI: nodes](docs/screenshots/nodes.png) Nodes: usage and what is allocated to VMs | ![KubeVirt UI: sizes and profiles](docs/screenshots/instancetypes.png) Sizes & profiles: instancetypes and preferences |

## Windows VMs

1. Upload the disk image on the Images page. CDI converts `.vhd`, `.vhdx`, `.vmdk` and `.qcow2` itself; e.g.
   Microsoft's Windows Server evaluation VHDX works as is.
2. Wizard: pick a Windows profile **without** `.virtio` (e.g. `windows.2k25`: sata disk, e1000e NIC, which
   Windows drives out of the box), a root disk at least the image's virtual size, and keep the virtio-win driver
   CD. There is no cloud-init: set the Administrator password and the IP in the VNC console at first boot.
3. In Windows, run `virtio-win-guest-tools.exe` from the driver CD (drivers and QEMU guest agent), then make the
   virtio disk driver start at boot: `sc.exe config viostor start= boot`. If the `viostor` service doesn't exist
   yet, attach a small virtio disk once so Windows installs it.
4. VM page, Compute card, **Change…**: switch to the `.virtio` profile and restart. The NIC becomes a new adapter:
   set the static IP on it again. If Windows stops with `INACCESSIBLE_BOOT_DEVICE`, switch back to the previous
   profile.

The serial console stays empty on Windows unless EMS is turned on in the guest
(`bcdedit /ems {current} on`, `bcdedit /emssettings EMSPORT:1 EMSBAUDRATE:115200`); VNC always works.
Profiles that want a persistent TPM / EFI (Windows 11, Server 2025) need `vmStateStorageClass` in the KubeVirt CR;
without it the wizard turns the TPM off and uses plain EFI.

## Run locally (kubeconfig mode)

Prereqs: Go ≥ 1.25, Node ≥ 20, a kubeconfig for a cluster with KubeVirt and CDI.

```bash
make deps                 # once: Go modules + npm packages
# dev (hot reload)
make dev-backend          # terminal 1  (ARGS="-kubeconfig ~/.kube/other")
make dev-frontend         # terminal 2  -> http://localhost:5173
# or the single binary, SPA embedded (rebuild after every frontend change)
make run                  # -> http://127.0.0.1:8080
```

The UI shows the VMs of one namespace, `korepilot-vms` by default: `-vm-namespace <ns>` (or
`KOREPILOT_VM_NAMESPACE`) to change it. To keep your own settings out of git, put them in `local.mk`, which the
Makefile reads: e.g. `ARGS ?= -vm-namespace my-vms` and `HELM_ARGS ?= --set loginAccount.vmNamespace=my-vms`.

The image store is on by default here too: images go to `~/.local/share/korepilot/images` (or
`$XDG_DATA_HOME/korepilot/images`; `-images-dir <path>` to change it, `-images-dir off` to disable). Uploading and
listing work locally, but the cluster's importer pods can't download from `127.0.0.1`, so DataVolume imports from
these images fail (the Images page says so). For real imports, run in the cluster, or serve on an address the pods
can reach: `-images-listen 0.0.0.0:8081 -images-url http://<this machine>:8081/images/`.

## Deploy in the cluster (Helm)

Inside a cluster KorePilot runs in **token mode**. The sign-in page asks for a Kubernetes bearer token; the
backend checks it (`SelfSubjectReview`) and keeps it in an HttpOnly, SameSite=Strict cookie. Every API call uses
that token, so each user gets exactly their own RBAC. The pod mounts no service-account token and has no
permissions of its own; it only reads the API server CA from the `kube-root-ca.crt` ConfigMap.

```bash
make push IMAGE=ghcr.io/sigerich/korepilot TAG=0.2.16      # podman or docker; a registry the cluster can pull from
make deploy NS=korepilot                                  # helm upgrade --install
kubectl -n korepilot port-forward svc/korepilot 8080:80   # or through Envoy, see below
kubectl create token korepilot-user -n korepilot --duration=12h   # paste this on the sign-in page
```

Any token the API server accepts works, not only the chart's account (another ServiceAccount, an OIDC `id_token`).
Outside a cluster the same mode runs with `./korepilot -mode token -api-server https://… -ca-file ca.crt`.

The chart is also published as an OCI artifact, so a cluster can be installed without this repository:

```bash
helm upgrade --install korepilot oci://ghcr.io/sigerich/charts/korepilot --version 0.2.16 \
  -n korepilot --create-namespace --set loginAccount.vmNamespace=my-vms
```

To release: bump the version in `Makefile` and `Chart.yaml`, then `make push push-chart` (once: `helm registry
login ghcr.io`, with a token that has `write:packages`; helm does not read podman's login).

Chart values (`deploy/helm/korepilot/values.yaml`):

| Value | Default | |
|---|---|---|
| `loginAccount.create` | `true` | creates the `korepilot-user` ServiceAccount to sign in with |
| `loginAccount.clusterRole` | `""` | empty = scoped roles (read nodes/pods/events/services cluster-wide; manage VMs, DataVolumes, snapshots in `vmNamespace`; Prometheus service proxy). Or bind an existing ClusterRole, e.g. `cluster-admin` |
| `loginAccount.vmNamespace` | `korepilot-vms` | where the VMs live (must exist); the UI shows this namespace |
| `loginAccount.workloads.view` | `true` | scoped roles: read Deployments, StatefulSets, DaemonSets, Jobs, CronJobs in every namespace |
| `loginAccount.workloads.logs` | `false` | also read every pod's logs (may hold sensitive data) |
| `loginAccount.workloads.operate` | `false` | also restart and scale; this is `patch` on these workloads cluster-wide, so for administrators only |
| `prometheus.namespace` | `monitoring` | grants `services/proxy` there for the metrics charts |
| `imageStore.enabled` | `true` | the Images page, its PVC and internal port |
| `imageStore.persistence.size` | `100Gi` | PVC for uploaded images (kept on `helm uninstall`); `existingClaim` to reuse one |
| `imageStore.maxUploadSize` | `""` | e.g. `50Gi`; empty = no limit |
| `imageStore.port` | `8081` | where importer pods download images; internal only |
| `secureCookie` | `true` | always mark the session cookie `Secure` (TLS ends at a proxy in front) |
| `sessionTTL` | `12h` | how long the browser keeps the token (the token's own expiry still applies) |
| `ingress.enabled` / `ingress.tls` | off | alternative to Envoy; use TLS |

### Behind Envoy (TLS terminated there)

Point Envoy at the `korepilot` Service on port **80**, plain HTTP. [`deploy/envoy/korepilot.yaml`](deploy/envoy/korepilot.yaml)
is a working example (tested with Envoy 1.36 in front of a local KorePilot). The settings that matter:

- WebSocket upgrades, for the VNC and serial consoles (over HTTP/2 with `allow_connect`, Envoy drops
  `Sec-WebSocket-Key`; KorePilot puts it back, since KubeVirt refuses the console without it);
- route `timeout: 0s` and long idle timeouts, or the default 15 s cuts every watch stream;
- the original `Host` kept (no `host_rewrite`): cross-origin writes are refused by comparing `Origin` with it;
- a hostname of its own, served from `/` (no path prefix: the page calls `/api` and `/k8s` directly);
- `h2` to the browser, which lifts HTTP/1.1's 6-connections-per-host limit (see Notes);
- the `tls_inspector` listener filter when filter chains match on `server_names`.

Never route Envoy to port 8081: the image port has no authentication.

### Image store (no S3 needed)

The Images page uploads disk images (`.img`, `.qcow2`, `.iso`, `.vhd(x)`, `.vmdk`, or `.gz` / `.xz` of one; CDI
converts them at import). They are written to the
PVC (to a temp file first, renamed when complete) and served to CDI at
`http://korepilot.<namespace>.svc:8081/images/<name>` (Range and HEAD supported). In the DataVolume dialog and
the VM wizard, the "HTTP(S) URL (KorePilot images)" source starts on these images. Listing needs a valid token;
uploading and deleting need the right to create DataVolumes in the namespace (`SelfSubjectAccessReview` with the
user's token).

## Code map

| Path | Role |
|---|---|
| `backend/main.go` | both modes, `/api/contexts`, `/api/login` / `logout`, reverse proxy over `rest.TransportFor`, SPA via `go:embed`, loopback guard (kubeconfig) / same-origin guard (token) |
| `backend/images.go` | image store: list / upload / delete API and the importer file server |
| `frontend/src/k8s.ts` | `k8s()` fetch, `useWatchList()` = LIST + streaming WATCH into the React Query cache (410 → relist), 401 → sign-in |
| `frontend/src/App.tsx` | shell, hash routes, sidebar, context picker (one VM namespace for now), VM table, YAML drawer, auth wrapper |
| `frontend/src/VmDetail.tsx`, `actions.tsx`, `VmProfile.tsx` | VM page, VM actions, change profile / size |
| `frontend/src/Wizard.tsx` | create / clone VM |
| `frontend/src/InstanceTypes.tsx` | instancetypes and preferences |
| `frontend/src/Storage.tsx`, `Images.tsx`, `images.ts` | DataVolumes and PVCs tabs, image store |
| `frontend/src/Snapshots.tsx` | snapshots and restores |
| `frontend/src/Nodes.tsx`, `Network.tsx` | nodes, network objects |
| `frontend/src/Workloads.tsx` | the Kubernetes side: workload lists and pages, logs, restart, scale |
| `frontend/src/Metrics.tsx`, `prom.ts` | charts, Prometheus discovery and queries |
| `frontend/src/Vnc.tsx`, `Serial.tsx` | consoles |
| `frontend/src/Login.tsx`, `About.tsx`, `theme.ts` | token sign-in page, About dialog, light / dark theme |
| `frontend/src/i18n.ts`, `i18n.fr.ts` | translation (English keys, French dictionary) |
| `frontend/src/Help.tsx`, `docs/user-guide.{en,fr}.md` | in-app user guide (`#/help/<section>`): the Markdown files, bundled at build time |
| `scripts/third-party-notices.mjs` | writes `THIRD_PARTY_NOTICES.txt` from the linked Go modules and bundled npm packages (`make notices`) |
| `Dockerfile`, `deploy/helm/korepilot`, `deploy/envoy` | image (distroless, non-root, ~16 MB), chart, Envoy example |

## Notes

- **Kubeconfig mode carries your kubeconfig's full permissions.** It binds 127.0.0.1 and rejects non-loopback
  `Host` headers; don't expose it on a network. Exec / OIDC kubeconfigs work (client-go runs the plugin).
- **Token mode** stores the token in the browser cookie only; the server keeps no session. It refuses
  cross-origin writes and WebSocket upgrades. Without TLS in front, tokens cross the network in clear text.
- **Connection limit**: each live list is one streaming HTTP request. Over HTTP/1.1 browsers allow 6 per host,
  and the Network page already uses 6 (VMs, VMIs, nodes, NADs, Services, NetworkPolicies). Through Envoy with
  `h2` this goes away; over plain HTTP/1.1 (port-forward, `make run`) a further list on a page would stall.
  The Kubernetes side stops the VM, VMI and node streams, watches only the open list, and polls on detail pages.
- **Image port 8081 is unauthenticated** by design (the CDI importer can't sign in). It is only on the in-cluster
  Service; anything in the cluster that can reach it can download the images.
- **Uploads** go in one request: the page has to stay open until it finishes, and an interrupted upload starts
  over.
- **Source types**: the forms offer S3, HTTP and existing DataVolume. Registry and blank disks are still in the
  code (`dvSource`) but hidden; "Clone VM" still shows them for a VM built that way.
- `kubeconfig.yaml` at the repo root is git-ignored and kept out of the image; never commit it.

## Verified so far

- Against the live cluster (kubeconfig mode): VM list, VM detail, metrics queries and charts, DataVolume create
  (server dry runs), snapshot restore into a new VM (dry run).
- Token mode, locally against the cluster's API server: sign-in, bad token, cross-origin refusal, per-user RBAC
  (403 for an account without rights), logout, image store permissions.
- Envoy 1.36 in front of a local KorePilot: HTTP/2, `Secure` cookie, origin check, a watch held open 40 s,
  WebSocket requests reaching the backend.
- Container image built and run (read-only, all capabilities dropped); `helm lint` and a server-side dry run of
  the chart.

- Installed in the cluster with Helm, behind Envoy: sign-in, a Windows Server VHDX uploaded to the image store
  and imported by CDI, a DataVolume cloned into a new VM's root disk, a Windows VM booted, VNC through Envoy.

**Not verified yet**: a serial session through Envoy with a guest that writes to it (Linux, or Windows with EMS).

## Next steps (in order)

1. **NetworkPolicy for the image port**: allow 8081 only from CDI importer pods (or serve images with basic auth
   through the DataVolume's `secretRef`).
2. **Watch multiplexer** (one WebSocket carrying all watches, Headlamp-style), so pages can add live lists
   without the 6-connection limit when there is no HTTP/2 in front.
3. **RBAC-aware UI**: `SelfSubjectAccessReview` per action, to hide or disable what the signed-in user can't do
   instead of failing on click.
4. **Resumable uploads** (chunked, with free space shown) for large images over slow links.
5. **YAML edit**: an editor with `PUT` and `resourceVersion` (409 → show the conflict); today the YAML is
   read-only.
6. **Tests and CI**: backend handler tests (login, origin guard, image store), a build check for the frontend.

## License

KorePilot is licensed under the [Apache License 2.0](LICENSE) (see also [NOTICE](NOTICE)). The binary and image
bundle third-party code under Apache-2.0, MIT, BSD, ISC, MPL-2.0 (noVNC, used unmodified) and OFL-1.1 (fonts)
licenses; their texts are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt), served by the app at
`/THIRD_PARTY_NOTICES.txt` (linked from **About**) and copied to `/licenses/` in the image. After changing a Go or
npm dependency, run `make notices` and commit the result.
