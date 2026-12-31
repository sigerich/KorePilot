# KorePilot: a web UI for KubeVirt

KorePilot is an open-source **KubeVirt UI**: a web console to create, run and manage KubeVirt virtual machines
on Kubernetes, with VNC and serial consoles, snapshots, CDI DataVolumes, GPUs and metrics.

It is a React app with a small Go backend. The backend knows nothing about KubeVirt: it forwards
`/k8s/{context}/...` to the Kubernetes API server, with either your kubeconfig (on a workstation) or the
signed-in user's token (in a cluster). It also keeps an optional store of disk images for CDI, and one of
artifacts (antivirus databases, CVE feeds…) served to anyone over HTTP.

```
browser ──/api/contexts, /api/login──► Go backend ── kubeconfig mode: reads ~/.kube/config
        ──/k8s/{ctx}/apis/...────────► reverse proxy ──(kubeconfig credentials, or the user's token)──► kube-apiserver
        ──ws /k8s/{ctx}/.../vnc──────►   (upgrade passthrough)                                       └► virt-api (VNC, serial)
        ──/api/images────────────────► image store (PVC) ◄──:8081 /images/{name}── CDI importer pods
        ──/api/artifacts─────────────► artifact store (PVC) ◄──/artifacts/{path} (same address)── anyone
```

English and French UI, light and dark themes (switches at the bottom of the sidebar).

**Using KorePilot**: see the user guide, [in English](docs/user-guide.en.md) or [en français](docs/user-guide.fr.md).
It is also built into the app: **Help** in the sidebar, or the **?** next to a page's title.

![KubeVirt UI: virtual machines list](docs/screenshots/vms.png)

## Features

- **Virtual machines**: list joined with VMIs (status, node, IP), start / stop / restart / pause / freeze /
  migrate / delete, YAML view with copy and [editing](#yaml-editing), detail page (disks, network, events, snapshots, metrics),
  VNC (noVNC) and serial (xterm.js) consoles.
- **Create VM wizard**: OS profile and size (KubeVirt preferences and instancetypes) or custom cores / memory,
  root disk from S3 / RustFS, from an HTTP URL (KorePilot images by default) or an existing DataVolume (clone it,
  or use it directly), optional data disk, bridge network with a static IP/MAC (next free ones suggested),
  cloud-init user. "Clone VM" pre-fills from an existing VM. Windows profiles drop cloud-init and can attach the
  virtio-win driver CD (see [Windows VMs](#windows-vms)).
- **Change the size** of an existing VM from its page (Compute card): its vCPUs and memory, or its instancetype,
  with an optional restart.
- **Disks**: add a new blank disk or a free PVC to a VM, remove one (keeping or deleting its data), both applied
  at the VM's next start with an optional restart; grow a disk (VM page or PVCs tab).
- **GPUs**: pass GPUs (or other advertised devices) through to an existing VM, or take them out, at its next start;
  free cards are counted per node, the VM's own included.
- **NICs**: add one (a Multus network, bridged, or the pod network) and remove one; a live migration or a restart
  plugs a new one in (KubeVirt needs one of them), a bridged one is unplugged live.
- **Live migration**: move a running VM to a node you pick, or to any node; nodes that can't take it say why. The
  VM page follows the migration step by step (with the scheduler's reason while the target waits) and can cancel
  it; the result stays shown afterwards.
- **GPUs and host devices**: shown on the VM list (`GPU L40S`), the VM page, and per node (cards held by VMs out of
  the node's total).
- **Storage**: DataVolumes with import progress and importer errors; click one to see its events and those of
  everything CDI makes for it (PVC, prime / scratch PVCs, importer and clone pods). Create one from S3, HTTP or a
  clone of another DataVolume.
- **Images**: upload disk images into KorePilot itself (no S3 needed) and make DataVolumes from them.
- **Sizes & profiles**: the cluster's and the namespace's instancetypes and preferences, with the VMs using each.
- **Snapshots**: take, list, delete; restore in place or into a new VM (fresh MAC, IP, volume names).
- **Backups**: encrypted, deduplicated copies of VM disks on S3 (restic), now or on a schedule with retention;
  restore into a new VM; download a backup's files and restore from them, here or elsewhere. See [Backups](#backups).
- **Nodes and network**: node capacity and allocation; NetworkAttachmentDefinitions, Services, NetworkPolicies.
- **Kubernetes workloads** (the *Kubernetes* side of the sidebar): Deployments, StatefulSets, DaemonSets, Jobs, CronJobs
  and Pods of every namespace, with their pods, containers, events and YAML; live pod logs; restart, scale and
  YAML editing.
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
4. Switch the VM to the `.virtio` profile and restart it (the UI doesn't change OS profiles: a guest without the
   drivers wouldn't boot):
   `kubectl patch vm <name> -n <ns> --type merge -p '{"spec":{"preference":{"name":"windows.2k25.virtio"}}}'`, then
   **Restart** on the VM page. The NIC becomes a new adapter: set the static IP on it again. If Windows stops with
   `INACCESSIBLE_BOOT_DEVICE`, patch the previous profile back.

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
permissions of its own (unless [password sign-in](#password-sign-in) is on); it only reads the API server CA from
the `kube-root-ca.crt` ConfigMap.

```bash
make push IMAGE=ghcr.io/sigerich/korepilot TAG=0.2.45      # podman or docker; a registry the cluster can pull from
make deploy NS=korepilot                                  # helm upgrade --install
kubectl -n korepilot port-forward svc/korepilot 8080:80   # or through Envoy, see below
kubectl create token korepilot-user -n korepilot --duration=12h   # paste this on the sign-in page
```

Any token the API server accepts works, not only the chart's account (another ServiceAccount, or an OIDC `id_token`
when the API server is configured for OIDC). Without an identity provider, see [Tenants](#tenants).
Outside a cluster the same mode runs with `./korepilot -mode token -api-server https://… -ca-file ca.crt`.

The chart is also published as an OCI artifact, so a cluster can be installed without this repository
(pulling the image and the chart, mirroring them to a registry of your own, air-gapped installs:
[docs/install.md](docs/install.md)):

```bash
helm upgrade --install korepilot oci://ghcr.io/sigerich/charts/korepilot --version 0.2.45 \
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
| `admins` | `[]` | administrators with accounts of their own: every page, VMs in every namespace (see [Administrators](#administrators)) |
| `tenants` | `[]` | one namespace per tenant, with its quota and users (see [Tenants](#tenants)) |
| `tenantDefaults.namespacePrefix` | `tenant-` | a tenant's namespace is this + its name, unless it sets `namespace` |
| `tenantDefaults.createNamespace` | `true` | create tenant namespaces (kept on uninstall); `false` when they exist |
| `tenantDefaults.accountsNamespace` | `""` | where users' ServiceAccounts live; empty = the release namespace. Never a tenant's |
| `tenantDefaults.quota` / `limitRange` | empty | ResourceQuota `spec.hard` / LimitRange `spec.limits` every tenant gets |
| `passwordLogin.enabled` | `false` | tenant users sign in with a username and password (see [Password sign-in](#password-sign-in)) |
| `passwordLogin.admin` | `false` | `loginAccount` too; KorePilot's pod can then issue administrator tokens |
| `prometheus.namespace` | `monitoring` | grants `services/proxy` there for the metrics charts |
| `imageStore.enabled` | `true` | the Images page, its PVC and internal port |
| `imageStore.persistence.size` | `100Gi` | PVC for uploaded images (kept on `helm uninstall`); `existingClaim` to reuse one |
| `imageStore.maxUploadSize` | `""` | e.g. `50Gi`; empty = no limit |
| `imageStore.port` | `8081` | where importer pods download images; internal only |
| `artifactStore.enabled` | `false` | the Artifacts page: files served to anyone at `/artifacts/` on the UI's address, and their PVC (see [Artifact store](#artifact-store)) |
| `artifactStore.persistence.size` | `10Gi` | PVC for artifacts (kept on `helm uninstall`); `existingClaim` to reuse one |
| `artifactStore.maxUploadSize` | `""` | e.g. `10Gi`; empty = no limit |
| `goMemLimit` | `""` | Go's soft memory limit (`GOMEMLIMIT`); empty: 85% of `resources.limits.memory` |
| `storage.s3.enabled` | `false` | keep both stores in an S3 bucket instead of PVCs (see [S3 storage](#s3-storage-rustfs-minio)) |
| `storage.s3.endpoint` | `""` | S3 API, e.g. `http://rustfs.rustfs.svc:9000` |
| `storage.s3.bucket` / `prefix` / `region` | `korepilot` / `""` / `us-east-1` | created at startup if missing |
| `storage.s3.secret.name` / `namespace` | `""` / release namespace | an existing Secret with the keys, read by KorePilot itself |
| `storage.s3.secret.accessKeyKey` / `secretKeyKey` | `""` | its keys; empty: `accessKeyId` / `secretKey`, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY`… |
| `secureCookie` | `true` | always mark the session cookie `Secure` (TLS ends at a proxy in front) |
| `sessionTTL` | `12h` | how long the browser keeps the token (the token's own expiry still applies) |
| `ingress.enabled` / `ingress.tls` | off | alternative to Envoy; use TLS |

### Administrators

`loginAccount` is one shared administrator account. To give administrators accounts of their own:

```yaml
admins:
  - { email: jane@example.com }   # account admin-jane-example-com
  - { name: bob }                 # account admin-bob
```

- They get every page (nodes, the Kubernetes side with logs, restart and scale, metrics) and VMs, disks and
  snapshots in every namespace: the sidebar has a *VM namespace* picker, which starts on
  `loginAccount.vmNamespace` and is remembered in the browser. Whoever may create VMs in any namespace can run
  them with any ServiceAccount, so this is in practice a cluster administrator.
- With `passwordLogin.admin: true` they sign in with their email (or account name) and a password, like tenant
  users; otherwise with a token (`kubectl create token admin-bob -n korepilot`).

### Tenants

For an IaaS, each tenant gets a namespace for its VMs, disks and snapshots, a quota, and its own users. No
identity provider is needed: each user is a ServiceAccount, and signs in with a token of it or, with
[password sign-in](#password-sign-in), a username and password. KorePilot shows each user their tenant's namespace.

```yaml
tenantDefaults:
  quota: { requests.cpu: "8", requests.memory: 32Gi, requests.storage: 500Gi, count/virtualmachines.kubevirt.io: "5" }
tenants:
  - name: acme                   # namespace tenant-acme
    quota: { requests.cpu: "16" } # over the defaults
    users:
      - { name: alice, role: operator }   # create, run and delete VMs, consoles, disks, snapshots
      - { name: bob, role: viewer }       # read only, no consoles
      - { email: carol@example.com }      # account acme-carol-example-com; signs in with the email
```

```bash
kubectl create token acme-alice -n korepilot --duration=12h   # alice's sign-in token
```

- Roles: `korepilot-vm-operator` and `korepilot-vm-viewer` are ClusterRoles bound in the tenant's namespace only
  (the chart's own `loginAccount` uses `vm-operator` in `vmNamespace` too). Both read the namespace's workloads
  (Deployments, StatefulSets, DaemonSets, Jobs, CronJobs, Pods); operators also read pod logs. Outside it, tenant
  users read only storage classes and cluster instance types (`korepilot-tenant`): no nodes, no other namespace,
  no Prometheus.
- The ServiceAccounts live in the accounts namespace (the release namespace by default), not in the tenant's:
  anyone who can create VMs or pods in a namespace can mount the tokens of its ServiceAccounts. They carry
  `korepilot.io/vm-namespace`, and each user may `get` their tenant's accounts to read it.
- Quotas: count VMs by `requests.cpu` / `requests.memory`. A `limits.*` quota makes every pod need limits, which
  KubeVirt sets only with its AutoResourceLimits feature. `requests.storage` and `persistentvolumeclaims` cap disks.
- Tenant namespaces carry `helm.sh/resource-policy: keep`: dropping a tenant from the values or uninstalling the
  chart removes its accounts and bindings but never its VMs. Delete the namespace yourself when you mean it.
- After sign-in, KorePilot reads the account's `korepilot.io/vm-namespace` with the user's own token and shows
  that namespace; the Nodes page is hidden and the Kubernetes side shows that namespace only. Other accounts (administrators, any other
  token) see `loginAccount.vmNamespace`.
- Revoke a user: remove them from the values (tokens of a deleted ServiceAccount stop working at once).
- The image store is shared: every signed-in user sees all image names.

### Password sign-in

With `passwordLogin.enabled: true`, the sign-in page asks for an email (or the account name, e.g. `acme-alice`)
and a password; administrators can still paste a token.

```bash
make password ACCOUNT=carol@example.com     # asks for the password twice (8 to 72 characters)
make password ACCOUNT=acme-alice DELETE=1   # removes it
```

- Emails: a user with `email` and no `name` gets an account named from the whole address
  (`carol@example.com` -> `acme-carol-example-com`). At sign-in the email must match exactly, ignoring case and
  surrounding spaces: `carol@example.com` and `carol@example.co` are two logins, never confused. The chart
  refuses two users with the same email, or two emails that make the same account name (set `name` on one).
  The pod gets the email -> account map in `KOREPILOT_LOGINS`; each account carries `korepilot.io/email`, which
  the sidebar shows.

- The script has KorePilot's pod hash the password (`korepilot hash-password`, bcrypt) and stores only the hash,
  under the account's name, in the Secret `korepilot-passwords` of the accounts namespace. The chart never
  creates or changes that Secret, so upgrades keep the passwords.
- On sign-in, KorePilot checks the hash, then asks the API server for a token of that account (TokenRequest),
  valid for `sessionTTL`. From there the session is the same as with a pasted token: the user's own RBAC.
- For that, and only that, the pod gets its own ServiceAccount token: it may `get` that one Secret and `create`
  `serviceaccounts/token` for the tenant accounts the chart lists (`resourceNames`). Whoever takes over the
  pod can act as any tenant user, never as an administrator unless `passwordLogin.admin` is set (then it may also
  issue tokens of `admins` and `loginAccount`).
- Five wrong passwords lock the account for 15 minutes (per pod). Unknown usernames take as long to refuse as
  known ones. Use TLS in front: the password crosses the network once per sign-in.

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

### Artifact store

The Artifacts page keeps files in folders and serves them to anyone, without sign-in, under `/artifacts/` on the
UI's own address: antivirus databases, CVE feeds, installers.

- in the cluster: `http://korepilot.<namespace>.svc/artifacts/<folder>/<file>` (the KorePilot Service, port 80);
- outside, through Envoy: `https://<UI host>/artifacts/<folder>/<file>`. Envoy already routes every path of the
  UI host to KorePilot, so it needs no route of its own.
 A folder's address returns a plain HTML listing; files support Range, HEAD and
`If-Modified-Since`, and are written to a temp file and renamed when complete. They are never served as HTML or
script (`application/octet-stream` for those, `nosniff`, a `sandbox` CSP).

The page tells what some files are, reading them in the background, one at a time, cached until the file
changes (`GET /api/artifacts/<path>?info=1`, `backend/artinfo.go`):

- **ClamAV** `.cvd` / `.cld` / `.cud`: database, version, signatures, build date (with a warning once `daily` is
  older than the 7 days clamd tolerates), and the `.cvd`'s own MD5 checked;
- **Trivy** `db.tar.gz` / `javadb.tar.gz` (as `oras pull` gets them) and `metadata.json`: schema, update time, next
  update;
- **Suricata** `.rules` files and rule archives (ET Open's `emerging.rules.tar.gz`): rules enabled and disabled, the
  newest rule update, and a `version.txt`;
- any of these with a `<name>.md5` next to it is checked against it.

A folder holding them shows how clients use it: the `freshclam.conf` lines (`PrivateMirror`), the commands that
unpack a Trivy database into Trivy's cache, `suricata-update --url`.

`/artifacts/` serves `GET` / `HEAD` only; uploads go through `/api/artifacts`. Serving them on the UI's origin
is safe because no artifact is ever rendered by a browser, and the session cookie is `HttpOnly` and
`SameSite=Strict`.

Listing needs a valid token; uploading and deleting need `create` / `delete` on `artifacts.korepilot.io`. That API
doesn't exist: RBAC grants it all the same, and KorePilot asks with a `SelfSubjectAccessReview` with the user's
token. The chart grants it to administrators and the login account, not to tenant users; grant it to any other
account with a ClusterRole. Scripts send the token as a header:

```bash
TOKEN=$(kubectl create token korepilot-user -n korepilot --duration=1h)
curl -fT daily.cvd -H "Authorization: Bearer $TOKEN" "https://korepilot.example.com/api/artifacts/clamav/daily.cvd?overwrite=1"
curl -f -X DELETE -H "Authorization: Bearer $TOKEN" "https://korepilot.example.com/api/artifacts/clamav?recursive=1"
```

Outside a cluster the store is on by default in `~/.local/share/korepilot/artifacts` (`-artifacts-dir`,
`-artifacts-url`, `-artifacts-max-size`, and `-artifacts-listen` for a port of its own; `-artifacts-dir off` to
disable).

### S3 storage (RustFS, MinIO…)

Instead of PVCs, both stores can live in an S3 bucket (RustFS, MinIO, Ceph RGW, AWS S3): one switch moves the
images to `images/<name>` and the artifacts to `artifacts/<path>` in it. Each store still turns on and off
on its own (`imageStore.enabled`, `artifactStore.enabled`); their `persistence` is then unused, and the pod no
longer needs the `Recreate` strategy.

```yaml
storage:
  s3:
    enabled: true
    endpoint: http://rustfs.rustfs.svc:9000
    bucket: korepilot
    secret: { name: s3-credentials, namespace: kosmos-vms }   # the one CDI already uses, for instance
```

The same as a values file to add with `-f`: [examples/s3-rustfs.values.yaml](deploy/helm/korepilot/examples/s3-rustfs.values.yaml).

The keys are not copied: the chart lets KorePilot's own ServiceAccount `get` that one Secret, and KorePilot reads
it again every few minutes, so rotated keys are picked up without a restart. The key names are found on their
own (`accessKeyId` / `secretKey` as CDI uses them, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`,
`RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY`, `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`…), or set
`secret.accessKeyKey` / `secretKeyKey`. The bucket is created at startup if missing.

Files still go through KorePilot (the same URLs, Range and HEAD, the same permission checks): the bucket needs
no public access. Uploads stream to the bucket in 8 MiB parts, so the pod's memory stays low whatever the size;
a failed upload is aborted and leaves nothing behind. Objects written with any S3 tool show up on the pages
too, so moving existing files takes the standard AWS CLI. The PVCs are kept on the upgrade (`helm.sh/resource-policy:
keep`): mount the old one in a pod running the CLI, with the keys from a Secret in KorePilot's namespace, and sync.

```bash
kubectl -n korepilot run s3-sync --rm -i --restart=Never --image=amazon/aws-cli --overrides='{"spec": {
  "volumes": [{"name": "old", "persistentVolumeClaim": {"claimName": "korepilot-images", "readOnly": true}}],
  "containers": [{"name": "s3-sync", "image": "amazon/aws-cli",
    "args": ["--endpoint-url", "http://rustfs.rustfs.svc:9000", "s3", "sync", "/old", "s3://korepilot/images/"],
    "envFrom": [{"secretRef": {"name": "s3-sync-keys"}}],
    "volumeMounts": [{"name": "old", "mountPath": "/old", "readOnly": true}]}]}}'
```

(`s3-sync-keys` holds `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`; delete it afterwards. The same with
`korepilot-artifacts` and `s3://korepilot/artifacts/`. Then delete the old PVCs.)

Outside a cluster: `-s3-endpoint`, `-s3-bucket`, `-s3-prefix`, `-s3-region`, and `-s3-secret namespace/name`
(read with the kubeconfig's credentials) or else the standard AWS credentials (`AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `~/.aws`).

## Code map

| Path | Role |
|---|---|
| `backend/main.go` | both modes, `/api/contexts`, `/api/login` / `logout`, reverse proxy over `rest.TransportFor`, SPA via `go:embed`, loopback guard (kubeconfig) / same-origin guard (token) |
| `backend/accounts.go` | tenant accounts: the namespace a user sees, password sign-in (email or account, bcrypt, lockout, TokenRequest), `korepilot hash-password` |
| `backend/images.go` | image store: list / upload / delete API and the importer file server |
| `backend/artifacts.go` | artifact store: folders, list / upload / delete API, the public file server and its listings |
| `backend/artinfo.go` | what an artifact is: ClamAV, Trivy and Suricata files, MD5 checks |
| `backend/blobs.go` | where both stores keep their files: a directory (PVC) |
| `backend/s3blobs.go` | … or an S3 bucket (AWS SDK), with its keys read from a Secret |
| `frontend/src/k8s.ts` | `k8s()` fetch, `useWatchList()` = LIST + streaming WATCH into the React Query cache (410 → relist), 401 → sign-in |
| `frontend/src/App.tsx` | shell, hash routes, sidebar, context picker (one VM namespace for now), VM table, auth wrapper |
| `frontend/src/YamlDrawer.tsx`, `yamlEdit.ts` | an object's YAML: view, edit, conflicts; the diff and three-way merge |
| `frontend/src/VmDetail.tsx`, `actions.tsx`, `VmSize.tsx` | VM page, VM actions, change size |
| `frontend/src/Wizard.tsx` | create / clone VM |
| `frontend/src/tags.ts` | VM tags: labels `tags.korepilot.io/<key>`, parsed from "web, env=prod" |
| `frontend/src/InstanceTypes.tsx` | instancetypes and preferences |
| `frontend/src/Storage.tsx`, `Images.tsx`, `images.ts` | DataVolumes and PVCs tabs, image store |
| `frontend/src/DiskAdd.tsx`, `DiskRemove.tsx`, `DiskResize.tsx` | add, remove and grow a VM's disks |
| `frontend/src/Nic.tsx`, `Gpu.tsx` | add and remove a VM's NICs and GPUs |
| `frontend/src/Migrate.tsx` | the Migrate dialog, and the VM page's migration banner (progress, cancel, result) |
| `frontend/src/Artifacts.tsx`, `artifacts.ts` | the Artifacts page: folders, uploads, the `curl` hint |
| `frontend/src/Snapshots.tsx` | snapshots and restores |
| `frontend/src/Backups.tsx`, `backups.ts`, `backup.sh` | the Backups page; the Jobs, CronJobs and PVCs it makes; what the Jobs run |
| `frontend/src/RestoreFiles.tsx`, `restoreFiles.ts` | a VM made again from downloaded files: the dialog; the objects it makes |
| `frontend/src/Nodes.tsx`, `Network.tsx` | nodes, network objects |
| `frontend/src/Workloads.tsx` | the Kubernetes side: workload lists and pages, logs, restart, scale, YAML |
| `frontend/src/K8sNetwork.tsx` | the Kubernetes side's Network page: services, Gateway API gateways and routes |
| `frontend/src/Metrics.tsx`, `prom.ts` | charts, Prometheus discovery and queries |
| `frontend/src/Vnc.tsx`, `Serial.tsx` | consoles |
| `frontend/src/Login.tsx`, `About.tsx`, `theme.ts` | sign-in page (token, or username and password), About dialog, light / dark theme |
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
  The Kubernetes side stops the VM, VMI and node streams, watches only the open list, and polls on detail pages
  and on its Network page.
- **Stopping** (a rollout, a node drain, Ctrl-C): on SIGTERM KorePilot keeps serving for `-shutdown-delay`
  (3s in a cluster, while the pod leaves the Service), then closes its ports, ends the live lists (the browser
  reopens them on the new pod), lets uploads and downloads in progress finish for up to `-shutdown-timeout`
  (25s), and exits 0. Consoles reconnect. An upload still running after that is cut, and starts over.
- **Image port 8081 is unauthenticated** by design (the CDI importer can't sign in). It is only on the in-cluster
  Service; anything in the cluster that can reach it can download the images.
- **Artifacts are public** by design: anyone who reaches KorePilot (in the cluster, or the UI host through Envoy)
  downloads every artifact, signed in or not. Don't put anything private there.
- **Uploads** go in one request: the page has to stay open until it finishes, and an interrupted upload starts
  over.
- **Source types**: the forms offer S3, HTTP and existing DataVolume. Registry and blank disks are still in the
  code (`dvSource`) but hidden; "Clone VM" still shows them for a VM built that way.
- `kubeconfig.yaml` at the repo root is git-ignored and kept out of the image; never commit it.

### Backups

`backups.enabled=true` creates the ServiceAccount `korepilot-backup` in `backups.namespaces` (default: the VM
namespace) and lets the administrators (`admins`) create Jobs there. The target is set on the Backups page and kept
in the Secret `korepilot-backup`. How it works, all in the VM namespace:

- a backup is two Jobs, a schedule two CronJobs (`frontend/src/backup.sh`). The first takes a
  `VirtualMachineSnapshot`, makes PVCs from it and releases the second, created suspended, which copies them with
  [restic](https://restic.net). PVCs and snapshot belong to the copy's Job and go with it, minutes after it worked;
  what a failed run left is deleted by the next one. While a copy still runs, the next run is skipped;
- the storage needs a `VolumeSnapshotClass` and block volumes. All disks are from the same snapshot; with the guest
  agent the filesystems are frozen while it is taken. The **Consistency** column says what each backup got;
- one restic snapshot per disk, then the VM's definition; a run without the definition is shown as incomplete;
- the list of backups is the log of a small Job that reads the repository;
- a restore fills blank PVCs, then creates the VM, stopped. Zeros are written too, so a restored thin volume takes
  its full size until the guest trims it;
- a download is a Job that serves one file, once, at an unguessable path. The browser fetches it through the API
  server's pod proxy (`get` on `pods/proxy`, which the chart gives `admins` in the backup namespaces). What comes
  back through `/k8s/` runs no script on KorePilot's origin (`Content-Security-Policy: sandbox`);
- a restore from downloaded files uses none of this: the browser uploads the disks to the image store (which needs
  room for them, compressed), then creates DataVolumes that import them and the VM, stopped. It needs `create` on
  `datavolumes` and `virtualmachines` (`vm-operator`). The uploads, named `restore-<id>-…`, are deleted by the first
  Backups page that is open after the import; until then the DataVolumes carry the label `korepilot.io/restore-files`.

The Jobs use two images, to preload on an air-gapped cluster: `docker.io/restic/restic:0.20.0` (another one can be
set with the target) and `registry.k8s.io/kubectl:v1.36.6`.

Creating Jobs means running any pod in the namespace, so tenant users and `loginAccount` can't. VM operators can
list the namespace's Secrets, the repository password and S3 keys included: give a tenant's namespace its own
bucket and keys.

### YAML editing

**Edit** in the YAML drawer (VMs, workloads, services, gateways and routes) needs `update` on the object. The
chart's `vm-operator` role has it for VMs; `loginAccount.workloads.operate` gives only `patch` on workloads, so
their Edit stays greyed out for that account. Apply is a `PUT` with the `resourceVersion` that was read and
`fieldValidation=Strict` (a mistyped field is refused, not dropped). On a 409:

- only the status moved (a running VM's often does): KorePilot reads the object again and retries, up to 5 times;
- someone changed the object itself: both sets of changes are merged in the editor, values changed on both sides
  are listed with yours kept, and nothing is saved until Apply is pressed again.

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

- YAML editing: the editor's requests as server-side dry runs on a VM, a Deployment and a Service (an edit, an
  unknown field, an old resourceVersion); the editor itself in a browser against a fake API server.
- Backups (kubeconfig mode, TopoLVM, RustFS): a running VM's two disks (64 + 256 GiB) from one frozen snapshot, by
  hand; a schedule with overlapping runs, a killed copy and a killed snapshot Job, each followed by a run that worked;
  a deletion; a restore into a new VM.
- Restore from files, with a small two-disk Debian VM: downloaded, deleted with its disks and backup, restored from
  its files on a page without a target; it booted with the same data and kept its network after a restart, as did a
  copy next to it. An upload and an import cancelled, each leaving nothing behind.

**Not verified yet**: a serial session through Envoy with a guest that writes to it (Linux, or Windows with EMS);
backups signed in as an administrator (token mode); booting a VM restored from S3.

## Next steps (in order)

1. **NetworkPolicy for the image port**: allow 8081 only from CDI importer pods (or serve images with basic auth
   through the DataVolume's `secretRef`).
2. **Watch multiplexer** (one WebSocket carrying all watches, Headlamp-style), so pages can add live lists
   without the 6-connection limit when there is no HTTP/2 in front.
3. **RBAC-aware UI**: `SelfSubjectAccessReview` per action, to hide or disable what the signed-in user can't do
   instead of failing on click.
4. **Resumable uploads** (chunked, with free space shown) for large images over slow links.
5. **Tests and CI**: backend handler tests (login, origin guard, image store), a build check for the frontend.

## License

KorePilot is licensed under the [Apache License 2.0](LICENSE) (see also [NOTICE](NOTICE)). The binary and image
bundle third-party code under Apache-2.0, MIT, BSD, ISC, MPL-2.0 (noVNC, used unmodified) and OFL-1.1 (fonts)
licenses; their texts are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt), served by the app at
`/THIRD_PARTY_NOTICES.txt` (linked from **About**) and copied to `/licenses/` in the image. After changing a Go or
npm dependency, run `make notices` and commit the result.
