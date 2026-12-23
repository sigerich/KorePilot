# Install KorePilot from the published image and Helm chart

Every release publishes two public packages on GitHub's registry. Pulling them needs no account and no login:

| What | Where | Tag |
|---|---|---|
| Container image | `ghcr.io/sigerich/korepilot` | the version, e.g. `0.2.33` (linux/amd64) |
| Helm chart (OCI) | `oci://ghcr.io/sigerich/charts/korepilot` | the same version |

A chart version always runs the image of the same version: the chart's `appVersion` is the image tag. The
versions and their notes are on the [releases page](https://github.com/sigerich/KorePilot/releases).

```bash
# the latest release's version, e.g. 0.2.33
VERSION=$(curl -s https://api.github.com/repos/sigerich/KorePilot/releases/latest | jq -r .tag_name | sed 's/^v//')
```

Requirements: Kubernetes with KubeVirt (and CDI for disks from images), Helm 3.8 or later (OCI support), and the
namespace for the VMs, which must exist before the install.

## Install straight from the registry

```bash
kubectl create namespace my-vms        # the VMs' namespace, if it doesn't exist yet
helm upgrade --install korepilot oci://ghcr.io/sigerich/charts/korepilot --version "$VERSION" \
  -n korepilot --create-namespace \
  --set loginAccount.vmNamespace=my-vms
```

Then sign in (see the README's [Deploy in the cluster](../README.md#deploy-in-the-cluster-helm) for Envoy,
administrators, tenants and the other options):

```bash
kubectl -n korepilot port-forward svc/korepilot 8080:80      # then open http://localhost:8080
kubectl create token korepilot-user -n korepilot --duration=12h   # paste it on the sign-in page
```

To keep the settings in a file instead of `--set`, start from the chart's defaults:

```bash
helm show values oci://ghcr.io/sigerich/charts/korepilot --version "$VERSION" > korepilot.values.yaml
# edit it, then
helm upgrade --install korepilot oci://ghcr.io/sigerich/charts/korepilot --version "$VERSION" \
  -n korepilot --create-namespace -f korepilot.values.yaml
```

`deploy/helm/korepilot/examples/` in the repository has ready-made values files (e.g. S3 storage on RustFS).

## Look at the chart before installing

```bash
helm show chart  oci://ghcr.io/sigerich/charts/korepilot --version "$VERSION"   # Chart.yaml
helm template korepilot oci://ghcr.io/sigerich/charts/korepilot --version "$VERSION" \
  -n korepilot --set loginAccount.vmNamespace=my-vms | less                       # the manifests it applies
```

## Download the chart

```bash
helm pull oci://ghcr.io/sigerich/charts/korepilot --version "$VERSION"           # korepilot-$VERSION.tgz
helm pull oci://ghcr.io/sigerich/charts/korepilot --version "$VERSION" --untar   # or a korepilot/ folder

helm upgrade --install korepilot ./korepilot-"$VERSION".tgz -n korepilot --create-namespace -f korepilot.values.yaml
```

Helm prints the chart's digest on `pull`; pass `--version` every time (OCI registries have no "latest" for Helm).

## Pull the image

```bash
podman pull ghcr.io/sigerich/korepilot:"$VERSION"      # or: docker pull …
podman image inspect ghcr.io/sigerich/korepilot:"$VERSION" --format '{{.Digest}} {{.Architecture}}'
```

The nodes pull it themselves when the chart is installed: pulling it by hand is only needed to inspect it or to
copy it to another registry.

## Use a registry of your own (mirror, air-gapped clusters)

Copy the image and the chart to your registry, then point the chart at it with `image.repository`:

```bash
REG=registry.example.com/korepilot

# image: straight from registry to registry…
skopeo copy docker://ghcr.io/sigerich/korepilot:"$VERSION" docker://$REG/korepilot:"$VERSION"
# …or through a machine that reaches both
podman pull ghcr.io/sigerich/korepilot:"$VERSION"
podman tag  ghcr.io/sigerich/korepilot:"$VERSION" $REG/korepilot:"$VERSION"
podman push $REG/korepilot:"$VERSION"

# chart
helm pull oci://ghcr.io/sigerich/charts/korepilot --version "$VERSION"
helm push korepilot-"$VERSION".tgz oci://$REG/charts             # helm registry login first, if needed

helm upgrade --install korepilot oci://$REG/charts/korepilot --version "$VERSION" -n korepilot --create-namespace \
  --set image.repository=$REG/korepilot -f korepilot.values.yaml
```

With no network at all between the two sides, carry files instead:

```bash
podman save -o korepilot-"$VERSION".tar ghcr.io/sigerich/korepilot:"$VERSION"   # side with internet
podman load -i korepilot-"$VERSION".tar                                         # side with the registry, then tag and push as above
```

If your registry needs credentials, create a pull Secret in the release namespace and set
`imagePullSecrets: [{name: <secret>}]` in the values.

## Upgrade, roll back, uninstall

```bash
helm upgrade korepilot oci://ghcr.io/sigerich/charts/korepilot --version <new version> -n korepilot --reuse-values
helm history  korepilot -n korepilot
helm rollback korepilot <revision> -n korepilot
helm uninstall korepilot -n korepilot
```

KorePilot keeps nothing in its pod: upgrades and rollbacks lose no session data (users stay signed in) and no VM is
touched. `helm uninstall` keeps the image and artifact PVCs (and tenant namespaces): delete them by hand if you
want them gone. VMs and their disks are never part of the release.
