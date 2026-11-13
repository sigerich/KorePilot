VERSION ?= 0.1.0
LDFLAGS := -s -w -X main.version=$(VERSION)
GOARCHES ?= amd64 arm64

.PHONY: all web build release test dev-backend dev-web fake clean

all: build

web:                       ## build the React app into web/dist (embedded by go build)
	cd web && npm ci && npm run build

build: web                 ## single static binary: bin/korepilot
	CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/korepilot .

release: web               ## bin/korepilot-linux-{amd64,arm64}
	for a in $(GOARCHES); do CGO_ENABLED=0 GOOS=linux GOARCH=$$a go build -trimpath -ldflags "$(LDFLAGS)" -o bin/korepilot-linux-$$a . ; done

test:
	go vet ./... && go test ./...
	cd web && npm run typecheck

dev-backend:               ## backend on :8080 with your kubeconfig (KUBECONFIG=...)
	go run . --kubeconfig "$${KUBECONFIG:-$$HOME/.kube/config}"

dev-web:                   ## Vite dev server on :5173, /api proxied to :8080 (hot reload)
	cd web && npm run dev

fake:                      ## fake API server + kubeconfig in hack/fakeapi/kubeconfig (no cluster needed)
	go run ./hack/fakeapi

clean:
	rm -rf bin web/dist/assets
