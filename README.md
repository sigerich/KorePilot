# KorePilot

React-first KubeVirt UI with a minimal Go proxy, the backend knows nothing about KubeVirt,
it only forwards `/k8s/{context}/...` to the API server using your local kubeconfig.

```
browser ──/api/contexts──────────────► Go (127.0.0.1:8080) ── reads ~/.kube/config
        ──/k8s/{ctx}/apis/...────────► Go reverse proxy ──(client-go transport: TLS, token, exec plugin)──► kube-apiserver
        ──ws /k8s/{ctx}/.../vnc──────►        (upgrade passthrough)                                         └► virt-api (VNC)
```

## Run

Prereqs: Go ≥ 1.22, Node ≥ 20, a kubeconfig with KubeVirt on the cluster.

```bash
make deps                 # once: fetch client-go + npm deps
# dev (hot reload)
make dev-backend          # terminal 1  (ARGS="-kubeconfig ~/.kube/other")
make dev-frontend         # terminal 2  -> http://localhost:5173
# or single binary
make run                  # -> http://127.0.0.1:8080
```

## What's there

| File | Role |
|---|---|
| `backend/main.go` | ~200 lines: `/api/contexts`, per-context `httputil.ReverseProxy` over `rest.TransportFor`, SPA via `go:embed`, loopback-only Host guard |
| `frontend/src/k8s.ts` | path builder, `k8s()` fetch, `useWatchList()` = LIST + streaming WATCH into the React Query cache (410 → relist, reconnect from last rv), KubeVirt subresource actions |
| `frontend/src/App.tsx` | context/namespace pickers, VM table joined with VMIs (status, node, IP), start/stop/restart/migrate, YAML view |
| `frontend/src/Vnc.tsx` | noVNC over the proxy with the `plain.kubevirt.io` subprotocol |

## Notes

- **Security**: the proxy carries your kubeconfig's full permissions. It binds 127.0.0.1 and rejects non-loopback
  Host headers; don't expose it on a LAN as-is.
- **Exec / OIDC kubeconfigs** (kubelogin, `oidc-login`) work: client-go runs the plugin; first call may block while it opens your browser.
- **Watches**: one HTTP stream per list (VMs, VMIs, namespaces = 3). Browsers allow ~6 per host on HTTP/1.1;
  add a backend WS multiplexer (Headlamp-style) before going past ~5 live lists.
- **Not verified yet**: built and type-checked, but not run against a live cluster. First things to check on yours:
  the VNC websocket through both proxies, and the watch streams through Vite's dev proxy.

## Next steps (in order)

1. Serial console: xterm.js on `.../virtualmachineinstances/{name}/console` (same subprotocol).
2. VM detail page: disks/volumes, DataVolumes (`cdi.kubevirt.io/v1beta1`), events (`fieldSelector=involvedObject.name=`).
3. YAML edit: Monaco + `PUT` with `resourceVersion` (409 → show conflict).
4. Create wizard: instancetype/preference + DataVolumeTemplate + cloud-init.
5. RBAC-aware buttons: `SelfSubjectAccessReview` per action.
