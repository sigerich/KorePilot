#!/usr/bin/env bash
# Set or remove the password of a KorePilot account (Helm passwordLogin.enabled).
#
#   scripts/set-password.sh <account>            ask for a password, store its bcrypt hash
#   scripts/set-password.sh <account> --delete   remove it (password sign-in stops; tokens already issued
#                                                stay valid until they expire)
#
# <account> is the user's email (looked up in the korepilot.io/email annotations) or the ServiceAccount:
# <tenant>-<user> for a tenant user (e.g. kosmos-alice).
# The password is hashed by KorePilot's own pod (korepilot hash-password), so nothing needs installing here;
# only the hash is stored, under the account's name in the Secret <release>-passwords.
#
# Env: NS (release namespace, default korepilot), RELEASE (default korepilot),
#      ACCOUNTS_NS (tenantDefaults.accountsNamespace, default $NS).
set -euo pipefail

acct=${1:-}
NS=${NS:-korepilot}
RELEASE=${RELEASE:-korepilot}
ACCOUNTS_NS=${ACCOUNTS_NS:-$NS}
if [[ $acct == *@* ]]; then
  email=$(tr '[:upper:]' '[:lower:]' <<<"$acct")
  if [[ ! $email =~ ^[^@[:space:]\"]+@[^@[:space:]\"]+$ ]]; then
    echo "$acct is not an email address" >&2
    exit 2
  fi
  acct=$(kubectl -n "$ACCOUNTS_NS" get serviceaccounts \
    -o jsonpath="{range .items[?(@.metadata.annotations.korepilot\.io/email==\"$email\")]}{.metadata.name}{\"\\n\"}{end}")
  if [[ -z $acct ]]; then
    echo "no account has the email $email: add it under tenants in the Helm values, then deploy" >&2
    exit 1
  fi
  echo "$email -> account $acct" >&2
fi
if [[ ! $acct =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
  echo "usage: $0 <email or account> [--delete]   (e.g. eric@example.com or kosmos-alice)" >&2
  exit 2
fi
case $RELEASE in *korepilot*) full=$RELEASE ;; *) full=$RELEASE-korepilot ;; esac # the chart's fullname
secret=$full-passwords

if [[ ${2:-} == --delete ]]; then
  kubectl -n "$ACCOUNTS_NS" patch secret "$secret" --type json -p "[{\"op\":\"remove\",\"path\":\"/data/$acct\"}]"
  echo "password of $acct removed"
  exit 0
fi

if ! kubectl -n "$ACCOUNTS_NS" get serviceaccount "$acct" >/dev/null 2>&1; then
  echo "no ServiceAccount $acct in $ACCOUNTS_NS: add the user under tenants in the Helm values, then deploy" >&2
  exit 1
fi

read -rsp "Password for $acct: " pw && echo >&2
read -rsp "Again: " pw2 && echo >&2
if [[ $pw != "$pw2" ]]; then
  echo "the two passwords differ" >&2
  exit 1
fi

hash=$(printf '%s\n' "$pw" | kubectl -n "$NS" exec -i "deploy/$full" -- /korepilot hash-password)
unset pw pw2
if [[ ! $hash =~ ^\$2[aby]\$ ]]; then
  echo "unexpected hash from the pod: $hash" >&2
  exit 1
fi

kubectl -n "$ACCOUNTS_NS" get secret "$secret" >/dev/null 2>&1 ||
  kubectl -n "$ACCOUNTS_NS" create secret generic "$secret" >/dev/null
kubectl -n "$ACCOUNTS_NS" patch secret "$secret" --type merge -p "{\"stringData\":{\"$acct\":\"$hash\"}}" >/dev/null
echo "password of $acct set: sign in as \"${email:-$acct}\""
