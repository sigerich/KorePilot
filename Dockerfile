# KorePilot image: the Vite SPA embedded in a static Go binary, run as non-root on distroless.
#   podman build -t ghcr.io/sigerich/korepilot:0.1.0 .      (or docker build)
# In a cluster it starts in token mode (see deploy/helm): users sign in with their own Kubernetes token.

# --- frontend (glibc image: TypeScript 7's native compiler ships no musl build)
FROM docker.io/library/node:22-slim AS web
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
# vite writes to ../backend/web/dist
RUN mkdir -p ../backend/web && npm run build

# --- backend
FROM docker.io/library/golang:1.27-alpine AS go
WORKDIR /src/backend
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
COPY --from=web /src/backend/web/dist ./web/dist
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /korepilot .

# --- runtime: no shell, no package manager, uid 65532
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=go /korepilot /korepilot
ENV KOREPILOT_LISTEN=0.0.0.0:8080
EXPOSE 8080
USER 65532:65532
ENTRYPOINT ["/korepilot"]
