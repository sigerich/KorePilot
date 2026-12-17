# KorePilot image: the Vite SPA embedded in a static Go binary, run as non-root on distroless.
#   podman build -t ghcr.io/sigerich/korepilot:0.1.0 .      (or docker build; `make image` also stamps
#   VERSION / COMMIT / BUILD_DATE, shown in the UI's About dialog: .git isn't in the build context)
# In a cluster it starts in token mode (see deploy/helm): users sign in with their own Kubernetes token.

# --- frontend (glibc image: TypeScript 7's native compiler ships no musl build)
FROM docker.io/library/node:22-slim AS web
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
# the in-app user guide (Help page)
COPY docs/user-guide.*.md ../docs/
# license texts of the dependencies, copied into the SPA by vite.config.ts
COPY THIRD_PARTY_NOTICES.txt ../
# vite writes to ../backend/web/dist
RUN mkdir -p ../backend/web && npm run build

# --- backend
FROM docker.io/library/golang:1.27-alpine AS go
WORKDIR /src/backend
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
COPY --from=web /src/backend/web/dist ./web/dist
ARG VERSION=dev
ARG COMMIT=
ARG BUILD_DATE=
RUN CGO_ENABLED=0 go build -trimpath \
    -ldflags="-s -w -X main.version=${VERSION} -X main.commit=${COMMIT} -X main.buildDate=${BUILD_DATE}" \
    -o /korepilot .

# --- runtime: no shell, no package manager, uid 65532
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=go /korepilot /korepilot
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.txt /licenses/
ENV KOREPILOT_LISTEN=0.0.0.0:8080
EXPOSE 8080
USER 65532:65532
ENTRYPOINT ["/korepilot"]
