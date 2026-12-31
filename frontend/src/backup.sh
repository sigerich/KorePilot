# What the backup Jobs run (Backups.tsx puts this file in their args), in the restic image: sh, jq and wget.
#
# A pod's disks are chosen before it starts, so a backup is two Jobs made for the same minute. <base>-copy-<n> is
# created suspended: it has no pod yet. <base>-snap-<n> takes a snapshot of the VM, makes PVCs from it, named
# <base>-<disk>, and releases the copy, which mounts PVCs of those names. (A copy that waited for its disks in a pod
# would hold those a failed run left: a PVC isn't deleted while a pod names it, even one that ended.)
#   old        snap Job, 1st: lists what older runs left, or stops when the previous copy is still running.
#              (2nd, kubectl: deletes that, and waits until it is gone)
#   snapshot   snap Job, 3rd: VM DISKS="root data" SNAPV SC
#              (4th, kubectl: releases the copy. When an earlier step fails the copy stays suspended: the next run
#              deletes it, or the end of its owner, for a backup made by hand)
#   backup     copy Job, 1st: VM DISKS [SCHED KEEP], disks at /dev/kp/<name>
#              (2nd, kubectl: has the Job deleted soon; the PVCs and the snapshot are its own and go with it)
#   restore    IDS="root=<id> …" VMID NAME MAC IP, blank disks at /dev/kp/<name>; then creates the VM, stopped
#   list | delete IDS="<id> …"
#   download   ID SRC=/root.img FILE=<name for the browser> GZ=1|"" SIZES=<JSON to note in vm.json>|"" KEY: one file
#              over HTTP, at /<KEY> on port 8080.
#              The page fetches it through the API server's pod proxy; the Job ends once it was fetched whole.
#
# One run is one restic snapshot per disk (<disk>.img) and then vm.json, the VM's definition. vm.json goes last: a
# run without it is incomplete. Tags tie them together: kp, vm=, run=, disk=, cons=, sched=.
set -eu
set -o pipefail
API=${API:-https://kubernetes.default.svc} SA=${SA:-/var/run/secrets/kubernetes.io/serviceaccount} DEV=${DEV:-/dev/kp}
VMS="$API/apis/kubevirt.io/v1/namespaces/$NS/virtualmachines"
PVCS="$API/api/v1/namespaces/$NS/persistentvolumeclaims"
N=${RUN##*-} # the run's number: for a schedule, the minute it was due (both CronJobs' Jobs get the same)

r() { restic --retry-lock 30m "$@"; }
# For what needs the repository to itself. A pod that was killed leaves its lock; restic takes it for dead after 30
# minutes, and only when asked: so ask again while waiting (11: locked).
alone() {
  i=0
  while :; do
    restic unlock --quiet || true
    rc=0
    restic --retry-lock 1m "$@" || rc=$?
    i=$((i + 1))
    [ $rc = 11 ] && [ $i -lt 60 ] || return $rc
  done
}
trust() { cat "$SA/ca.crt" >>/etc/ssl/certs/ca-certificates.crt; }
api() { wget -q -O - --header "Authorization: Bearer $(cat "$SA/token")" "$@"; }
post() { api --header 'Content-Type: application/json' --post-data "$1" "$2"; }

# exit code 10: there is no repository yet. Any other failure (wrong password, unreachable…) must not end in an init.
exists() {
  rc=0
  r cat config >/dev/null || rc=$?
  [ $rc = 0 ] || [ $rc = 10 ] || exit $rc
  return $rc
}

# metadata NAME EXTRA_LABELS_JSON: owned by the copy Job, so that whatever is left goes with it
metadata() {
  jq -n --arg name "$1" --argjson more "$2" --arg set "$BASE" --arg run "$N" --argjson copy "$(cat /run/kp/copy.json)" '{
    name: $name,
    labels: ({"korepilot.io/backup": "temp", "korepilot.io/backup-set": $set, "korepilot.io/run": $run} + $more),
    ownerReferences: [{apiVersion: "batch/v1", kind: "Job", name: $copy.metadata.name, uid: $copy.metadata.uid}]}'
}
# pvc DISK SIZE STORAGE_CLASS VOLUME_SNAPSHOT|"" LABELS_JSON
pvc() {
  post "$(jq -n --argjson meta "$(metadata "$BASE-$1" "$5")" --arg size "$2" --arg sc "$3" --arg vs "$4" '{
    apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: $meta,
    spec: ({accessModes: ["ReadWriteOnce"], volumeMode: "Block", resources: {requests: {storage: $size}}}
      + (if $sc != "" then {storageClassName: $sc} else {} end)
      + (if $vs != "" then {dataSource: {apiGroup: "snapshot.storage.k8s.io", kind: "VolumeSnapshot", name: $vs}} else {} end))}')" "$PVCS" >/dev/null
}
case "$1" in
old)
  trust
  BASE=${RUN%-snap-*}
  get() { api "$1?labelSelector=korepilot.io%2Fbackup-set%3D$BASE" | jq --arg v "$2" --arg k "$3" '.items | map(. + {apiVersion: $v, kind: $k})'; }
  get "$API/apis/batch/v1/namespaces/$NS/jobs" batch/v1 Job >/tmp/jobs.json
  get "$PVCS" v1 PersistentVolumeClaim >/tmp/pvcs.json
  get "$API/apis/snapshot.kubevirt.io/$SNAPV/namespaces/$NS/virtualmachinesnapshots" "snapshot.kubevirt.io/$SNAPV" VirtualMachineSnapshot >/tmp/snaps.json
  jq -s --arg snap "$RUN" --arg copy "$BASE-copy-$N" 'add | map(select(.kind != "Job" or (.metadata.name != $snap and .metadata.name != $copy)))' \
    /tmp/jobs.json /tmp/pvcs.json /tmp/snaps.json >/tmp/old.json
  # a suspended one never started: its snapshot failed
  busy=$(jq -r '[.[] | select(.kind == "Job" and .spec.suspend != true and all(.status.conditions[]?; .status != "True" or (.type != "Complete" and .type != "Failed"))) | .metadata.name] | join(" ")' /tmp/old.json)
  [ -z "$busy" ] || { echo "$busy: the previous backup is still being copied. This run is skipped."; exit 1; }
  jq '{apiVersion: "v1", kind: "List", items: map({apiVersion, kind, metadata: {name: .metadata.name, namespace: .metadata.namespace}})}' /tmp/old.json >/run/kp/old.json
  ;;
snapshot)
  trust
  BASE=${RUN%-snap-*}
  i=0
  until api "$API/apis/batch/v1/namespaces/$NS/jobs/$BASE-copy-$N" >/run/kp/copy.json 2>/dev/null; do
    i=$((i + 1))
    [ $i -lt 30 ] || { echo "There is no Job $BASE-copy-$N to copy the disks."; exit 1; }
    sleep 2
  done
  G="$API/apis/snapshot.kubevirt.io/$SNAPV/namespaces/$NS"
  echo "== snapshot of $VM"
  post "$(jq -n --argjson meta "$(metadata "$BASE-$N" '{}')" --arg vm "$VM" --arg v "$SNAPV" '{
    apiVersion: ("snapshot.kubevirt.io/" + $v), kind: "VirtualMachineSnapshot", metadata: $meta,
    spec: {source: {apiGroup: "kubevirt.io", kind: "VirtualMachine", name: $vm}, failureDeadline: "5m"}}')" "$G/virtualmachinesnapshots" >/dev/null
  i=0
  while :; do
    api "$G/virtualmachinesnapshots/$BASE-$N" >/tmp/snap.json
    [ "$(jq -r '.status.readyToUse // false' /tmp/snap.json)" = false ] || break
    i=$((i + 1))
    if [ "$(jq -r '.status.phase // ""' /tmp/snap.json)" = Failed ] || [ $i -gt 200 ]; then
      jq -c '.status | {phase, error, conditions}' /tmp/snap.json
      exit 1
    fi
    sleep 2
  done
  cons=$(jq -r '.status.indications // [] | if index("Online") | not then "offline" elif index("GuestAgent") and (index("QuiesceFailed") | not) then "frozen" else "crash" end' /tmp/snap.json)
  echo "== ready ($cons)"
  api "$G/virtualmachinesnapshotcontents/$(jq -r .status.virtualMachineSnapshotContentName /tmp/snap.json)" >/tmp/content.json
  for d in $DISKS; do
    vs=$(jq -r --arg d "$d" '.spec.volumeBackups[] | select(.volumeName == $d) | .volumeSnapshotName // empty' /tmp/content.json)
    [ -n "$vs" ] || { echo "The snapshot has no disk $d: is it still in the VM?"; exit 1; }
    sc=$(jq -r --arg d "$d" '.spec.volumeBackups[] | select(.volumeName == $d) | .persistentVolumeClaim.spec.storageClassName // empty' /tmp/content.json)
    size=$(api "$API/apis/snapshot.storage.k8s.io/v1/namespaces/$NS/volumesnapshots/$vs" | jq -r .status.restoreSize)
    pvc "$d" "$size" "$sc" "$vs" "{\"korepilot.io/consistency\": \"$cons\"}"
    echo "== disk $d, $size"
  done
  ;;
backup)
  trust
  BASE=${RUN%-copy-*}
  api "$PVCS/$BASE-${DISKS%% *}" >/tmp/pvc.json
  cons=$(jq -r '.metadata.labels["korepilot.io/consistency"] // "crash"' /tmp/pvc.json)
  api "$VMS/$VM" >/tmp/vm.json
  jq -e .spec /tmp/vm.json >/dev/null
  exists || r init
  r unlock # locks left by a pod that was killed; live ones stay
  tags="kp,vm=$VM,run=$RUN,cons=$cons${SCHED:+,sched=$SCHED}"
  for d in $DISKS; do
    echo "== $d"
    r backup --host "$NS" --tag "$tags,disk=$d" --stdin --stdin-filename "$d.img" <"$DEV/$d"
  done
  r backup --quiet --host "$NS" --tag "$tags" --stdin --stdin-filename vm.json </tmp/vm.json
  if [ -n "${SCHED:-}" ]; then
    # This schedule's own backups only: keep the newest KEEP complete ones; what a failed run left goes too.
    old=$(r snapshots --json --tag "kp,vm=$VM,sched=$SCHED" | jq -r --argjson keep "$KEEP" '
      group_by(.tags[] | select(startswith("run=")))
      | map({ids: map(.id), time: (map(.time) | max), done: any(.[]; .paths == ["/vm.json"])})
      | (map(select(.done)) | sort_by(.time) | reverse | .[$keep:]) + map(select(.done | not))
      | .[].ids[]')
    [ -z "$old" ] || alone forget --prune $old
  fi
  echo "== done"
  ;;
restore)
  trust
  for x in $IDS; do
    d=${x%%=*}
    echo "== $d"
    r dump "${x#*=}" "/$d.img" >"$DEV/$d"
  done
  sync
  r dump "$VMID" /vm.json | jq --arg name "$NAME" --arg mac "$MAC" --arg ip "$IP" --arg disks "$IDS" '
    ($disks | split(" ") | map(split("=")[0])) as $mine
    | ([.spec.template.spec.domain.devices.interfaces[]?.macAddress // empty] | first) as $oldmac
    | def isdisk: has("dataVolume") or has("persistentVolumeClaim") or has("ephemeral") or has("hostDisk");
      def net: (if $oldmac and $mac != "" then gsub($oldmac; $mac; "i") else . end)
        | (if $ip != "" then sub("[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+/[0-9]+"; $ip) else . end);
      .spec.template.spec as $s
    | ($s.volumes // [] | map(select(isdisk) | .name) - $mine) as $gone
    | {apiVersion, kind,
       metadata: {name: $name, labels: (.metadata.labels // {}), annotations: {"korepilot.io/restored-from": .metadata.name}},
       spec: (.spec | del(.running, .dataVolumeTemplates, .instancetype.revisionName, .preference.revisionName) | .runStrategy = "Halted")}
    | .spec.template.spec |= (
        .volumes = [($s.volumes // [])[] | select(.name as $n | $gone | index($n) | not)
          | if isdisk then {name, persistentVolumeClaim: {claimName: ($name + "-" + .name)}}
            elif .cloudInitNoCloud.networkData then .cloudInitNoCloud.networkData |= net else . end]
        | .domain.devices.disks = [($s.domain.devices.disks // [])[] | select(.name as $n | $gone | index($n) | not)]
        | if .domain.firmware then del(.domain.firmware.uuid, .domain.firmware.serial) else . end
        | if .domain.devices.interfaces then
            .domain.devices.interfaces |= map(if .macAddress then (if .macAddress == $oldmac and $mac != "" then .macAddress = $mac else del(.macAddress) end) else . end)
            # none was fixed: the guest would lose a network bound to the MAC of its first boot
            | if $oldmac == null and $mac != "" and (.domain.devices.interfaces | length) > 0 then .domain.devices.interfaces[0].macAddress = $mac else . end
          else . end)
    | del(.. | nulls)' >/tmp/new.json
  post "$(cat /tmp/new.json)" "$VMS" >/dev/null
  echo "== created $NAME"
  ;;
list)
  if exists; then
    printf 'KP-LIST '
    r snapshots --json --tag kp | jq -c 'map({id, time, tags, paths, summary})'
  else echo 'KP-LIST []'; fi
  ;;
download)
  # What nc runs per connection, the socket as stdin and stdout. In chunks: without the last one the browser knows
  # that the file is not whole.
  cat >/cache/serve <<'EOF'
trap '' PIPE
exec 2>/proc/1/fd/2
read -r method path _ || exit 0
while read -r h; do [ "${#h}" -gt 1 ] || break; done
if [ "$method $path" != "GET /$KEY" ]; then
  printf 'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
  exit 0
fi
me=/run/kp/busy.$$ c=/cache/chunk.$$ rc=/cache/rc.$$
pack() {
  if [ -n "$SIZES" ]; then jq --arg s "$SIZES" '.metadata.annotations["korepilot.io/disk-sizes"] = $s'
  elif [ -n "$GZ" ]; then gzip -1
  else cat; fi
}
touch "$me"
trap 'rm -f "$me" "$c" "$rc" "$rc.pack"' EXIT
echo "== sending $FILE" >&2
printf 'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="%s"\r\nCache-Control: no-store\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n' "$FILE"
{ restic --retry-lock 30m dump "$ID" "$SRC"; echo $? >"$rc"; } | { pack || touch "$rc.pack"; } | {
  while dd bs=4M count=1 iflag=fullblock of="$c" 2>/dev/null; n=$(stat -c %s "$c"); [ "$n" -gt 0 ]; do
    { printf '%x\r\n' "$n" && cat "$c" && printf '\r\n'; } 2>/dev/null || { echo "== the browser stopped" >&2; exit 0; }
  done
  if [ "$(cat "$rc")" = 0 ] && [ ! -f "$rc.pack" ]; then
    printf '0\r\n\r\n' && touch /run/kp/done
  else
    touch /run/kp/failed
  fi
}
EOF
  nc -lk -p 8080 -e sh /cache/serve &
  touch /run/kp/ready
  idle=0
  while sleep 2; do
    [ ! -f /run/kp/done ] || { sleep 3; echo "== done"; exit 0; }
    [ ! -f /run/kp/failed ] || exit 1
    if ls /run/kp/busy.* >/dev/null 2>&1; then idle=0; else idle=$((idle + 2)); fi
    [ $idle -lt 600 ] || { echo "Nobody fetched the file for 10 minutes."; exit 1; }
  done
  ;;
delete)
  alone forget --prune $IDS
  ;;
esac
