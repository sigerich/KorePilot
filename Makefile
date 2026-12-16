# korepilot — React-first KubeVirt UI + minimal Go proxy using your local kubeconfig
.PHONY: deps dev-backend dev-frontend build run clean

deps:            ## one-time: Go + npm deps
	cd backend && go get k8s.io/client-go@latest && go mod tidy
	cd frontend && npm ci || npm install

dev-backend:     ## terminal 1: proxy on 127.0.0.1:8080
	cd backend && go run . $(ARGS)

dev-frontend:    ## terminal 2: Vite on :5173 (hot reload), proxies /api + /k8s to :8080
	cd frontend && npm run dev

build:           ## single binary with the SPA embedded -> ./korepilot
	cd frontend && npm run build
	cd backend && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ../korepilot .

run: build
	./korepilot $(ARGS)

clean:
	rm -f korepilot
