{{- define "korepilot.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}{{ .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else -}}{{ printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" }}{{- end -}}
{{- end -}}

{{- define "korepilot.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "korepilot.selector" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "korepilot.accountsNamespace" -}}
{{ .Values.tenantDefaults.accountsNamespace | default .Release.Namespace }}
{{- end -}}

{{- /* A tenant user's email, as matched at sign-in: trimmed, lower case. */ -}}
{{- define "korepilot.userEmail" -}}
{{ .email | default "" | toString | trim | lower }}
{{- end -}}

{{- /* A tenant user's name: its own, or made from its email (jane.doe@example.com -> jane-doe-example-com). */ -}}
{{- define "korepilot.userName" -}}
{{- if .name }}{{ .name | toString }}{{ else }}{{ regexReplaceAll "[^a-z0-9]+" (include "korepilot.userEmail" .) "-" | trimAll "-" }}{{ end }}
{{- end -}}

{{- /* Email -> account of every tenant user with an email, for password sign-in. JSON object. */ -}}
{{- define "korepilot.logins" -}}
{{- $out := dict }}
{{- range $t := .Values.tenants }}{{- range $u := $t.users | default list }}
{{- with include "korepilot.userEmail" $u }}{{- $_ := set $out . (printf "%s-%s" $t.name (include "korepilot.userName" $u)) }}{{- end }}
{{- end }}{{- end }}
{{- if .Values.passwordLogin.admin }}{{- range $u := .Values.admins | default list }}
{{- with include "korepilot.userEmail" $u }}{{- $_ := set $out . (printf "admin-%s" (include "korepilot.userName" $u)) }}{{- end }}
{{- end }}{{- end }}
{{- toJson $out }}
{{- end -}}

{{- /* Accounts that may sign in with a password: every tenant user, and the administrators' accounts if asked. JSON list. */ -}}
{{- define "korepilot.passwordAccounts" -}}
{{- $out := list }}
{{- range $t := .Values.tenants }}{{- range $u := $t.users | default list }}{{- $out = append $out (printf "%s-%s" $t.name (include "korepilot.userName" $u)) }}{{- end }}{{- end }}
{{- if .Values.passwordLogin.admin }}
{{- range $u := .Values.admins | default list }}{{- $out = append $out (printf "admin-%s" (include "korepilot.userName" $u)) }}{{- end }}
{{- if .Values.loginAccount.create }}{{- $out = append $out .Values.loginAccount.name }}{{- end }}
{{- end }}
{{- toJson $out }}
{{- end -}}

{{- define "korepilot.loginHint" -}}
kubectl create token {{ .Values.loginAccount.name }} -n {{ .Release.Namespace }} --duration={{ .Values.sessionTTL }}
{{- end -}}


{{- /* Cluster-wide reads of the Nodes, Network and Storage pages, the VM wizard and the Kubernetes side; with
       the workloads switches given ({view, logs, operate}). Rules of a ClusterRole. */ -}}
{{- define "korepilot.viewerRules" -}}
- apiGroups: [""]
  resources: [nodes, pods, events, services]
  verbs: [get, list, watch]
- apiGroups: [storage.k8s.io]
  resources: [storageclasses]
  verbs: [get, list]
- apiGroups: [metrics.k8s.io]
  resources: [nodes]
  verbs: [get, list]
# Instance types page and VM sizes: common-instancetypes deployed by virt-operator
- apiGroups: [instancetype.kubevirt.io]
  resources: [virtualmachineclusterinstancetypes, virtualmachineclusterpreferences]
  verbs: [get, list, watch]
{{- if .view }}
# Kubernetes side: workloads of every namespace
- apiGroups: [""]
  resources: [namespaces]
  verbs: [get, list]
- apiGroups: [apps]
  resources: [deployments, statefulsets, daemonsets]
  verbs: [get, list, watch]
- apiGroups: [batch]
  resources: [jobs, cronjobs]
  verbs: [get, list, watch]
# Network page: which pods back each service, and the Gateway API (no Ingress)
- apiGroups: [discovery.k8s.io]
  resources: [endpointslices]
  verbs: [get, list, watch]
- apiGroups: [gateway.networking.k8s.io]
  resources: [gateways, httproutes, grpcroutes]
  verbs: [get, list, watch]
{{- end }}
{{- if .logs }}
- apiGroups: [""]
  resources: [pods/log]
  verbs: [get]
{{- end }}
{{- if .artifacts }}
# Artifacts page: upload and delete. Not a real API: KorePilot asks for this with a SelfSubjectAccessReview.
- apiGroups: [korepilot.io]
  resources: [artifacts]
  verbs: [create, delete]
{{- end }}
{{- if .operate }}
# restart = patch the pod template, scale = patch the scale subresource
- apiGroups: [apps]
  resources: [deployments, statefulsets, daemonsets, deployments/scale, statefulsets/scale]
  verbs: [get, patch]
{{- end }}
{{- end -}}


{{/* Where artifacts are downloaded from inside the cluster: KorePilot's own Service (outside: the UI host). */}}
{{- define "korepilot.artifactsUrl" -}}
http://{{ include "korepilot.fullname" . }}.{{ .Release.Namespace }}.svc{{ if ne (int .Values.service.port) 80 }}:{{ .Values.service.port }}{{ end }}/artifacts/
{{- end -}}

{{/*
"true" when the pod needs its own ServiceAccount token: password sign-in, or the S3 keys Secret to read.
*/}}
{{- define "korepilot.ownToken" -}}
{{- if or .Values.passwordLogin.enabled (and .Values.storage.s3.enabled (or .Values.imageStore.enabled .Values.artifactStore.enabled)) }}true{{ end }}
{{- end }}
