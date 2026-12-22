# korepilot — React-first KubeVirt UI + minimal Go proxy using your local kubeconfig
.PHONY: deps dev-backend dev-frontend build run clean image push push-chart deploy password test

# Your own settings (ARGS, HELM_ARGS, e.g. the VM namespace), kept out of git.
-include local.mk

deps:            ## one-time: Go + npm deps
	cd backend && go get k8s.io/client-go@latest && go mod tidy
	cd frontend && npm ci || npm install

dev-backend:     ## terminal 1: proxy on 127.0.0.1:8080
	cd backend && go run . $(ARGS)

dev-frontend:    ## terminal 2: Vite on :5173 (hot reload), proxies /api + /k8s to :8080
	cd frontend && npm run dev

# Build stamp for the About dialog: version, short commit (+ "-dirty" with uncommitted changes), UTC time.
COMMIT     ?= $(shell git rev-parse --short HEAD 2>/dev/null)$(shell git diff --quiet HEAD 2>/dev/null || echo -dirty)
BUILD_DATE ?= $(shell date -u +%Y-%m-%dT%H:%M:%SZ)

build:           ## single binary with the SPA embedded -> ./korepilot
	cd frontend && npm run build
	cd backend && CGO_ENABLED=0 go build -trimpath \
	  -ldflags="-s -w -X main.version=$(TAG) -X main.commit=$(COMMIT) -X main.buildDate=$(BUILD_DATE)" -o ../korepilot .

run: build
	./korepilot $(ARGS)

IMAGE ?= ghcr.io/sigerich/korepilot
TAG   ?= 0.2.27
NS    ?= korepilot
ENGINE ?= $(shell command -v podman || command -v docker)

image:           ## container image (token mode in a cluster)
	$(ENGINE) build -t $(IMAGE):$(TAG) \
	  --build-arg VERSION=$(TAG) --build-arg COMMIT=$(COMMIT) --build-arg BUILD_DATE=$(BUILD_DATE) .

push: image
	$(ENGINE) push $(IMAGE):$(TAG)

# OCI repository of the Helm chart; helm appends the chart name. Keep it apart from the image:
# oci://ghcr.io/sigerich would push the chart over the image's own tag.
CHART_REPO ?= oci://ghcr.io/sigerich/charts

push-chart:      ## package the Helm chart and push it (helm registry login ghcr.io first)
	helm package deploy/helm/korepilot --version $(TAG) --app-version $(TAG) -d dist
	helm push dist/korepilot-$(TAG).tgz $(CHART_REPO) $(HELM_PUSH_ARGS)

deploy:          ## helm install/upgrade into $(NS)
	helm upgrade --install korepilot deploy/helm/korepilot -n $(NS) --create-namespace \
	  --set image.repository=$(IMAGE) --set image.tag=$(TAG) $(HELM_ARGS)

password:        ## set a password for password sign-in: make password ACCOUNT=<email or account> (DELETE=1 removes it)
	NS=$(NS) scripts/set-password.sh $(ACCOUNT) $(if $(DELETE),--delete)

test:            ## backend tests and frontend type check
	cd backend && go test ./...
	cd frontend && npx tsc

notices:         ## regenerate THIRD_PARTY_NOTICES.txt after changing Go or npm dependencies
	node scripts/third-party-notices.mjs

clean:
	rm -rf korepilot dist
