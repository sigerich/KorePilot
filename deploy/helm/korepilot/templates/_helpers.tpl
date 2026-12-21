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
{{- toJson $out }}
{{- end -}}

{{- /* Accounts that may sign in with a password: every tenant user, and the administrators' account if asked. JSON list. */ -}}
{{- define "korepilot.passwordAccounts" -}}
{{- $out := list }}
{{- range $t := .Values.tenants }}{{- range $u := $t.users | default list }}{{- $out = append $out (printf "%s-%s" $t.name (include "korepilot.userName" $u)) }}{{- end }}{{- end }}
{{- if and .Values.passwordLogin.admin .Values.loginAccount.create }}{{- $out = append $out .Values.loginAccount.name }}{{- end }}
{{- toJson $out }}
{{- end -}}

{{- define "korepilot.loginHint" -}}
kubectl create token {{ .Values.loginAccount.name }} -n {{ .Release.Namespace }} --duration={{ .Values.sessionTTL }}
{{- end -}}
