# KorePilot user guide

KorePilot is a web console for virtual machines that run on Kubernetes with KubeVirt. This guide explains how
to use each page. It is also built into the app: open **Help** at the bottom of the sidebar, or the **?** next
to a page's title.

<a id="start"></a>
## Getting started

### Signing in

When KorePilot runs in the cluster, it first asks you to sign in:

- with your **email and password**, if the page asks for them (your administrator sets the password);
- or with a **Kubernetes token**: paste the token your administrator gave you (the sign-in page shows the
  command that makes one). On the email page, *Sign in with a token instead* switches to it.

- You see and do exactly what that token allows: KorePilot has no permissions of its own. If a button fails
  with `403 Forbidden`, your token is not allowed to do that.
- The browser keeps you signed in until the token expires or you choose **Sign out** at the bottom of the
  sidebar. After five wrong passwords, your account is locked for 15 minutes.
- If your account belongs to a tenant, you see your own namespace only: no *Nodes* page, and the Kubernetes side
  shows that namespace. Buttons your account may not use (*Logs*, *Restart*, *Scale*) are greyed out there.

When KorePilot runs on your own computer, there is no sign-in: it uses your kubeconfig. Pick the cluster in the
list at the top of the sidebar.

### Finding your way

- Administrators pick the namespace of the VM pages in **VM namespace**, at the top of the sidebar; the
  browser remembers it.
- The switch at the top of the sidebar goes between **Virtualization** (VMs) and **[Kubernetes](#kubernetes)**
  (Deployments, Pods…).
- On the virtualization side, the **sidebar** lists the pages: *Virtual machines*, *Snapshots* and *Backups* (workloads), then *Nodes*, *Network*,
  *Storage*, *Images* and *Sizes & profiles* (infrastructure).
- At its bottom: the cluster you are on, **Help**, **About** (KorePilot and cluster versions), the light /
  dark theme and the **EN / FR** language switch.
- All lists **update live**: there is no refresh button. A VM that starts, a disk that finishes importing,
  a new event: they appear on their own.
- Most lists have a **filter** box at the top right.
- All VMs live in one namespace, set by your administrator.

<a id="vms"></a>
## Virtual machines

The VM list shows each VM's name, status, vCPUs, memory, the node it runs on, its IP address and its run
strategy. A chip next to the name shows GPUs or other host devices (e.g. `GPU L40S`). Click a name to open the
[VM page](#vm).

**Tags** (e.g. `web`, `env=prod`), given when [creating the VM](#new-vm) or on the [VM page](#vm), show as chips next to its name. Pick one
in the tag list at the top right, or click a tag chip, to see only the VMs that carry it; click it again, or pick
*All tags*, to see them all.

The buttons at the end of a row act on that VM: **Start** (or **Unpause**), **Console** and **VNC** when it is
running, and **⋯** for the rest. The same actions are on the VM page.

| Action | What it does |
|---|---|
| **Start** | Starts the VM. |
| **Stop** | Asks the guest to shut down cleanly (like pressing the power button), waits for its grace period, then powers it off. The VM stays off until you start it. |
| **Force stop** | Powers it off at once, like pulling the plug. Unsaved data in the guest is lost. |
| **Restart** | Clean shutdown, then a new start. The VM may come back on another node. |
| **Force restart** | Kills it at once and starts it again. |
| **Reboot guest** | Asks the operating system inside to reboot. Same node; the VM never stops. |
| **Pause / Unpause** | Suspends the vCPUs. The VM keeps its memory but stops running and answering on the network until unpaused. |
| **Freeze / Unfreeze filesystems** | Makes the guest flush and freeze its disks, for a consistent backup. Writes inside the guest wait until you unfreeze (automatic after 5 minutes). Needs the guest agent. |
| **Migrate** | Moves the running VM to another node without stopping it: see [Live migration](#migrate). Only possible when the VM page shows *Live migration: Possible*. |
| **Take snapshot** | See [Snapshots](#snapshots). |
| **View YAML** | Shows the VM's Kubernetes definition, to copy or [edit](#yaml). |
| **Delete VM** | Removes the VM and the disks it created. Disks you attached with *Use it directly* are kept. Cannot be undone. |

Actions that stop or remove something ask for confirmation first. A greyed-out action shows why when you hover
over it.

### Run strategy

The run strategy says what Kubernetes does when the VM stops:

- **Always**: always running; restarted if it stops or crashes.
- **RerunOnFailure**: restarted only if it fails; a clean shutdown from inside the guest stays stopped.
- **Once**: runs once and is never restarted.
- **Manual**: only started and stopped by hand.
- **Halted**: kept stopped. *Stop* sets this.

<a id="vm"></a>
## The VM page

Open a VM from the list to see everything about it, in cards:

- **Overview**: status, node, uptime, run strategy, whether **live migration** is possible (and why not),
  labels, and its **tags**: **Edit** changes them (same form as in the wizard; **Esc** cancels). It is there only
  if your account may change the VM.
- **Compute**: vCPUs and their layout, CPU model, memory, GPUs and host devices, the size (instancetype) and OS
  profile (preference). **Change…** changes the size: see below. **Add GPU…** passes a GPU through to the VM,
  and the × on one takes it out (see [GPUs](#add-gpu)).
- **Guest OS**: OS, kernel, hostname, time zone, logged-in users and filesystems with their usage. Needs the
  **QEMU guest agent** running in the VM; without it the card says so.
- **Disks** and **Network**: each disk with its source and size; each network interface with its MAC and IP
  addresses. **Add disk…** adds a disk (see [Add a disk](#add-disk)); on a disk, the grow button makes it bigger
  (see [Grow a disk](#grow-disk)) and the bin takes it out of the VM (see [Remove a disk](#remove-disk)).
  **Add NIC…** adds a network interface, and the bin on one removes it (see [Network interfaces](#add-nic)).
- **Snapshots** of this VM.
- **Metrics**: CPU, memory, network and disk charts. Pick the time range in the card. If no Prometheus is found,
  set it with **change** (`namespace/service:port`).
- **Events** (the last hour or so, as kept by the cluster) and **Conditions**: the first place to look when a VM
  does not start.

### Change the size

On the Compute card, **Change…** sets the VM's **size**: another instance type, or for a VM sized by hand (no
instance type), its number of **vCPUs** and its **memory**. KubeVirt applies the change at the next start: tick
**Restart now** to shut the guest down cleanly and start it again right away. The OS profile isn't changed here:
it sets the disk bus and network card model, and a guest without the matching drivers wouldn't boot (for Windows,
see [Windows VMs](#windows)).

Until the VM restarts, its page shows **Waiting for a restart** with what changed (for instance *vCPU 8 → 12 ·
Memory 16 GiB → 32 GiB · Disk disk1 added*) and a **Restart** button, and the VM list marks it **Restart needed**. The same applies to
changes made in the YAML or with `kubectl`. If the node has no room for the new size, the VM stays pending after
the restart: lower the size again to start it.

<a id="yaml"></a>
### Edit the YAML

For settings the pages don't offer: open the **YAML** and press **Edit**. The status and the fields the cluster
sets itself are left out. The bottom line lists what you changed; **Apply** saves it. A mistyped field is refused
with its name, and your text stays. The name, namespace and kind can't be changed.

- A running VM takes most changes at its next restart: its page then shows **Waiting for a restart**.
- Changing the pod template of a Deployment, StatefulSet or DaemonSet usually replaces its pods.
- If someone else changed the object while you were editing, nothing is saved: the editor shows their changes and
  yours together, and lists the values you both changed (yours are kept). Check, then **Apply** again, or
  **Drop my changes, keep theirs**.

**Edit** is greyed out when your account may not update the object.

<a id="consoles"></a>
## Consoles

When a VM is running, two consoles are available, from the list or the VM page:

- **Console**: the **serial** console, a text terminal. Fast and easy to copy from; Linux cloud images use it.
  Windows shows nothing there unless EMS is turned on in the guest (see [Windows VMs](#windows)). A serial line
  doesn't tell the guest the window's size, so its shell assumes 80 columns and long lines wrap over themselves.
  With **Auto-fit** (on by default), the console types ` stty rows … cols …` itself as soon as a shell prompt
  shows, and again after you resize the window; the leading space keeps it out of bash's history. **Fit to
  window** does it by hand, for a prompt the console doesn't recognize (one not ending in `$` or `#`).
- **VNC**: the **graphical** screen, with keyboard and mouse. Works with every OS, including during boot and
  installation.

VNC has a **Ctrl+Alt+Del** button, since that key combination would go to your own computer. If the serial
console disconnects, choose **Reconnect**.

Close the console window with **×**; the VM keeps running.

<a id="new-vm"></a>
## Creating a VM

**New VM** on the VM list opens a wizard in six steps. **Next** stays disabled until the step is valid; red text
under a field says what is wrong. You can go back to any finished step.

1. **General**
   - **Start from**: *Copy of …* copies the sizes, image, network and user of an existing VM. Name, MAC and IP are
     picked fresh.
   - **OS profile**: the guest OS. It sets the disk bus, network card model, firmware and other tuning. *None*
     means a Linux VM set up by the wizard (virtio disks and network card, cloud-init).
   - **Name**: lowercase letters, digits and dashes. The disks are named after it (VM `web1`: disks `web1-root`,
     `web1-data`).
   - **Tags**: optional, separated by commas: a word (`web`) or `key=value` (`env=prod`). Letters, digits, `-`,
     `_` and `.`. The VM list filters by them. *Copy of …* copies them too. They are Kubernetes labels
     `tags.korepilot.io/…`, so `kubectl get vm -l tags.korepilot.io/env=prod` finds them as well.
   - **Run strategy**, **Eviction strategy** (what happens when its node is drained), **Shutdown grace** (seconds
     for a clean shutdown before the VM is killed).
2. **Compute**
   - **Size**: a predefined size (instancetype), or *Custom* to set **vCPU cores** and **Memory** yourself. The
     hints show the largest node, so you don't ask for more than one node has.
   - **CPU model**: *host-passthrough* is the fastest, but the VM can then only move to identical nodes.
   - **Firmware**, virtual TPM, **GPU count** and **Performance tuning** (dedicated I/O threads and queues).
3. **Storage**
   - **Root disk source**, where the system disk comes from:
     - **HTTP(S) URL (KorePilot images)**: an image uploaded on the [Images](#images) page, or any URL the
       cluster can reach.
     - **S3 object (cloud image)**: an image in an S3 bucket, with a secret holding the keys.
     - **Existing DataVolume**: a disk already on the [Storage](#storage) page. **Clone it (recommended)** gives the
       VM its own copy and leaves the original reusable. **Use it directly** gives the VM that disk itself: it is
       not copied, and it is kept when the VM is deleted.
   - **Root disk size**: at least the image's size. Linux grows its filesystem to fill it at first boot;
     on Windows, extend `C:` yourself afterwards.
   - **Storage class** (empty means the cluster default) and an optional **Data disk**, a second empty disk.
4. **Network**
   - **Pod network (masquerade)**: the VM sits behind its pod's IP; reachable from inside the cluster through
     services.
   - **Bridge** onto a node network: the VM gets its own **MAC** and **IP** on that network, like a physical
     machine. Choose **Static** to set the IP address, gateway and DNS servers (applied by cloud-init), or **DHCP**.
     The wizard suggests the next free IP and warns if another VM already uses it.
   - The **MAC address** is fixed on both kinds of network (the next free one is suggested). Without one the VM gets
     another at every start, and many Linux images then lose their network.
5. **Access** (Linux)
   - **User**: created at first boot, with passwordless `sudo`.
   - **Password**: a **hash** (recommended; make one with `mkpasswd -m sha-512`), a **plain** password (stored
     in the VM's definition, visible to anyone who can read it), or **none** (SSH key only).
   - **SSH authorized keys**, one per line, and whether SSH accepts passwords.
   - **Install the QEMU guest agent** (on by default): installed and started at first boot, so the VM needs
     Internet access (or a package mirror). It fills the *Guest OS* card and gives consistent snapshots.
   - Windows has no cloud-init: set the Administrator password and the IP in the VNC console at first boot.
6. **Review**: the Kubernetes objects about to be created, as YAML. You may edit them; changing the form again
   resets your edits. **Create VM** creates them.

Shortcuts: on the [Storage](#storage) page, the **+** on a DataVolume opens the wizard with that disk as root
disk; on the [Images](#images) page, an image can be turned into a DataVolume first.

<a id="snapshots"></a>
## Snapshots

A snapshot saves a VM's disks and settings at a point in time. Take one from a VM's **⋯** menu, from its page,
or from **Take snapshot** on the Snapshots page. The dialog says how consistent it will be:

- **Offline**: the VM is stopped; fully consistent.
- **Online, filesystems frozen**: running with the guest agent; the guest's disks are frozen for a moment, so the
  snapshot is consistent.
- **Online, crash-consistent**: running without the guest agent; like a power cut. Usually fine, but install the
  guest agent for better.

Disks that cannot be snapshotted are listed as skipped.

From the Snapshots page, **Restore** a snapshot:

- **in place**: the VM's disks and settings go back to the snapshot. Everything written since is lost. A running
  VM is stopped first and stays stopped.
- **into a new VM**: a copy with its own disks and a fresh MAC and IP; the original VM is not touched. Choose
  whether it starts once restored.

The **Restores** list keeps a history of restore operations; deleting a record there does not undo the restore.

<a id="backups"></a>
## Backups

A snapshot stays on the VM's own storage and is lost with it. A **backup** is an encrypted copy in an S3 bucket,
with the VM's definition, from which the VM can be made again. The page is for administrators.

**Target.** Set it once per namespace: the S3 address, a bucket, the Secret holding the S3 keys, and an encryption
password. Keep that password outside the cluster too: without it nobody can read the backups. Use storage on
another server; a bucket in the same cluster is fine for a test only.

- **Back up now** takes a snapshot of the VM and copies the disks you pick from it, all as they were at that moment.
  A running VM keeps running. With the guest agent its filesystems are frozen for a moment; without it the copy is as
  after a power cut. A database recovers from either as it does after a crash. Stop the VM first, or dump its
  databases, when that is not enough. **Consistency** says what each backup got.
- **Schedule**: every day, every week, or a cron expression, and how many backups to keep. A VM has one schedule.
  Backups made by hand are never deleted by a schedule. After replacing or removing a disk, open the schedule and
  save it again; the page says when that is needed.
- The whole disk is read each time, but only new data is stored: see **Stored** next to **Size**.
- **Restore** makes a new VM, with a new MAC address (and IP, if cloud-init sets it). The original is not touched.
  The VM appears once its disks are filled, and stays stopped until you start it. Settings made inside the guest
  come along: check them before running both.
- **Download** (the arrow) saves a backup's files on your computer: each disk as a compressed image (`.img.gz`), and
  the VM's definition (`.json`). Keep KorePilot open until the browser starts the download. These files are **not encrypted**.
- **Restore from files** makes the VM again from those files, here or in another KorePilot. It needs no target, so it
  also works on a freshly installed cluster. Choose the `.json` and all the `.img.gz` files of one backup together, and
  keep the page open while they upload; the disks are then filled in the background. When the VM's name and MAC
  addresses are free, it comes back as the machine it was; otherwise it gets new ones, and cloud-init sets it up again.
  It stays stopped until you start it. The uploaded copies are deleted from the [Images](#images) page once the disks
  are filled and the Backups page is open. Files downloaded with KorePilot 0.2.44 don't say how big the disks were:
  check the sizes the dialog suggests. What the VM uses besides its disks (its network, its Secrets) must exist.
- **Activity** shows what is running and what failed, with its **Logs**.

Only block volumes are backed up. The state of a virtual TPM or saved UEFI variables is not.

<a id="storage"></a>
## Storage

The Storage page lists **DataVolumes**: the VM disks. For each one: its source, size, status (with import
progress), and the VM using it.

- **New DataVolume** creates a disk from an HTTP(S) URL (KorePilot images first), an S3 object, or a clone of
  another DataVolume. **Import right away** starts the download now; otherwise, on some storage, nothing happens
  until a VM uses the disk. Leave the size at least the image's virtual size. **Block** volume mode is what VMs
  normally use; **ReadWriteMany** access is needed for live migration, when the storage supports it.
- Click a DataVolume to see its **events**, including those of the volumes and importer pods made for it. When an
  import fails or hangs, the reason is there.
- The **+** on a row makes a **new VM from this DataVolume** (once imported). **Delete** removes the disk and its data; a disk in use by
  a VM cannot be deleted.

The **PVCs** tab is the Kubernetes view: every volume (PVC) of the namespace. Those of DataVolumes show
**DataVolume** as origin; the others are the data disks the wizard creates (`web1-data`), disks of restored
snapshots, a VM's TPM / EFI state, and volumes of other applications (**Used by** then names the pod). Deleting a
VM leaves its data disk behind: a PVC with no DataVolume that no VM or pod uses is marked **unused**, and the tab
shows how many there are. Only those can be deleted here, with their data; a DataVolume's PVC goes with its
DataVolume. The grow button on a PVC makes it bigger, as below.

<a id="grow-disk"></a>
### Grow a disk

The grow button on a disk (VM page) or a PVC (PVCs tab) asks for a bigger size: type it, or pick **+10 GiB**,
**+50%** or **×2**. A disk only grows: Kubernetes can't shrink a volume. The storage class must allow it (the
dialog says when it doesn't), and you need the right to change PVCs, as VM operators and administrators have.

A **running** VM sees a larger **Block** volume within a few seconds; a stopped one at its next start. The guest
then has to extend its partition and filesystem, which the dialog shows for the disk's device: on Linux
`growpart` then `resize2fs` (ext4) or `xfs_growfs` (xfs), on Windows **Disk Management → Extend Volume**. Ubuntu
and most cloud images grow their root partition by themselves at boot.

<a id="add-disk"></a>
### Add a disk

On the VM page, **Disks → Add disk…** adds a disk to the VM:

- **New blank disk**: a new, empty PVC of the size, storage class and volume mode you choose (Block is the fastest
  for VMs). It is named after the VM and the disk (`<vm>-disk1`), and stays when the disk is taken out of the VM.
- **Existing PVC**: one that no VM and no pod uses, for instance a disk kept from a deleted VM. A DataVolume's PVC
  is attached through its DataVolume. Don't attach an image other VMs are cloned from: the guest writes to it.

The **bus** is virtio by default (the fastest; Linux has the drivers), or the OS profile's when the VM has one
(Windows profiles: sata). The disk gets its name as serial number, so a Linux guest finds it at
`/dev/disk/by-id/virtio-<name>` whatever its order.

KubeVirt attaches the disk at the VM's **next start**: tick **Restart now** to restart it right away. Until then
the VM page shows **Waiting for a restart**. (KorePilot doesn't hot-plug disks into a running VM: it would need a
SCSI bus, and KubeVirt 1.9 can't do it at all in namespaces whose default ServiceAccount doesn't mount its token,
as hardened clusters such as RKE2's CIS profile set.)

A new disk is empty: the dialog ends with the commands to format and mount it in a Linux guest. On Windows, open
**Disk Management**, initialize the disk and create a volume. Adding a disk needs the right to change the VM and
to create PVCs, as VM operators and administrators have.

<a id="remove-disk"></a>
### Remove a disk

The bin on a disk (VM page, Disks card) takes it out of the VM. Choose what happens to its data:

- **Keep the disk** (the default): the PVC or DataVolume stays, with its data. The Storage page lists it, and
  **Add disk… → Existing PVC** attaches it again, to this VM or another. A disk the VM made itself (its root disk,
  usually) is released from the VM, so deleting the VM later doesn't delete it.
- **Delete the disk and its data**: the PVC or DataVolume is deleted for good. Not offered when another VM or a
  pod uses it too. While the VM still runs with it, Kubernetes waits until the VM no longer uses it.

As when adding one, KubeVirt applies it at the VM's **next start**: tick **Restart now** to restart right away;
until then the VM page shows **Waiting for a restart**. The dialog warns when the VM boots from the disk (it
won't start without it) and when it is the cloud-init disk. Removing a disk needs the right to change the VM;
deleting it, the right to delete PVCs or DataVolumes.

<a id="add-gpu"></a>
### GPUs

On the VM page, **Compute → Add GPU…** passes GPUs (or other devices the nodes advertise, such as
`nvidia.com/L40S`) through to the VM, whole: pick the device and the count. The dialog says how many are free on
one node (a VM needs all its cards on the same node); a running VM's own cards count as free for it, since a
restart gives them back first. When too few are free, it warns: the VM would stay pending after the restart until
enough are.

KubeVirt passes devices through only when the VM starts: tick **Restart now**, or the card comes at the next
restart (the Compute card marks it **pending** until then). The × on a GPU removes it, again at the next start;
the card is then free for other VMs. A VM with a passed-through card can't live-migrate. In the guest, install the
vendor's driver (on Ubuntu, `sudo ubuntu-drivers install`, then reboot). Both need the right to change the VM.

<a id="add-nic"></a>
### Network interfaces

On the VM page, **Network → Add NIC…** adds a network interface: bridged to one of the namespace's
NetworkAttachmentDefinitions (Multus), or the pod network (NAT behind the pod's IP) if the VM doesn't have it. The
next free MAC is suggested, as in the wizard; the model is virtio, or the OS profile's.

KubeVirt plugs a NIC into a running VM only by moving it to a new pod: in place where Multus' dynamic networks
controller runs, otherwise through a **live migration** to another node. The dialog offers **Migrate now** when
the VM can move; otherwise (one node, or a VM that can't migrate) the NIC comes at the **next restart**, with
**Restart now** or **Later**. Until it is in the guest, the Network card marks it **pending**. The guest then has
to configure it: the dialog ends with a netplan file for Ubuntu (static address, or DHCP), matched on the MAC.

The bin on a NIC removes it. A bridged NIC is **unplugged live**: the guest loses it at once, the pod's network
leg goes at the next restart or migration, and KubeVirt then drops it from the VM (the card marks it **removed**
meanwhile). Any other NIC (the pod network) goes at the next restart. The dialog warns before removing the VM's
only NIC or its pod network. Both need the right to change the VM.

<a id="migrate"></a>
### Live migration

**⋯ → Migrate** moves a running VM to another node without stopping it. KubeVirt copies the VM's memory while the
VM keeps running, then pauses the VM for a moment to switch over. Disks that only the current node can reach, such
as container disks or local volumes, are copied too, which takes longer. In the dialog you choose:

- **Any node**: the scheduler picks the node.
- **A specific node**: each node that can't take the VM is greyed out, with the reason: *Current node*,
  *Cordoned*, *Not ready*, *KubeVirt doesn't run VMs there*, a node selector the node doesn't match, or a taint
  the VM doesn't tolerate.

The dialog refuses to start when:

- the VM can't migrate (the *Live migration* line on its page says why);
- a migration of the VM is already under way;
- the cluster has a single node.

While the VM moves, a banner on the VM page shows:

- the source and target nodes, and the time elapsed;
- the steps of the migration (queued, placing the target, preparing it, copying);
- while the target pod waits to be scheduled, the scheduler's reason. KubeVirt gives up after 5 minutes by
  default.

**Cancel** stops the migration, and the VM stays where it was. Afterwards the banner gives the result (migrated,
with the time it took; failed, with the reason; or cancelled) for 15 minutes, or until you close it.

To migrate, you need the right to change the VM. To follow and cancel a migration, you need the right to see and
delete VirtualMachineInstanceMigrations. KorePilot's VM roles include both.

<a id="images"></a>
## Images

The Images page keeps disk images inside KorePilot, ready to become VM disks without S3.

- **Upload** an image, or drop it on the page: `.img`, `.qcow2`, `.iso`, `.vhd`, `.vhdx`, `.vmdk`, or a `.gz` /
  `.xz` of one. Keep the page open until the upload finishes: an interrupted upload starts over.
- Uploading a name that exists **replaces** it; disks already made from the old one keep their copy.
- The **+** on a row makes a **new DataVolume from this image**; the wizard's *HTTP(S) URL (KorePilot images)* source
  offers them too.
- **Delete** removes the image. Disks already made from it keep their data, but imports still running fail.

Uploading and deleting need the right to create DataVolumes. If the page says the image store is off, ask your
administrator.

Your administrator decides where images and artifacts are kept: on a volume, or in an S3 bucket (RustFS,
MinIO…). Nothing changes on these pages either way.

<a id="artifacts"></a>
## Artifacts

The Artifacts page keeps files that KorePilot hands out to **anyone** over plain HTTP: antivirus databases
(e.g. ClamAV's `main.cvd`, `daily.cvd`), CVE and vulnerability feeds, installers, configuration bundles. Unlike
images, they live in folders.

- **Upload files** (several at once), or drop them on the page. They go into the folder you're in. **New folder**
  opens an empty one; it's created with the first file you upload into it.
- A name that exists is skipped unless you tick **Replace**. Clients never get a half-uploaded file: it appears
  once complete.
- Each row has two addresses to copy, for the same file: **In cluster** (`http://korepilot.<namespace>.svc/artifacts/…`,
  for pods and VMs in the cluster) and **External** (this page's own address followed by `/artifacts/…`). A
  folder's address shows a plain listing (handy for `wget -r` or a browser). Downloads need no sign-in and can
  resume (HTTP Range).
- **Delete** removes a file, or a folder and everything in it. A folder disappears once it's empty.
- **From a script** shows the `curl` command that uploads or replaces a file with a Kubernetes token, to refresh
  an antivirus database every night, for instance:

  ```bash
  curl -fT daily.cvd -H "Authorization: Bearer $TOKEN" "https://<KorePilot>/api/artifacts/clamav/daily.cvd?overwrite=1"
  ```

The page tells what some files are, under their name:

- **ClamAV** databases (`main.cvd`, `daily.cvd`, `bytecode.cvd`, and `.cld`): version, signatures, build date, and
  whether the file is intact (its MD5). A `daily` older than 7 days is marked **outdated**: clamd warns about it.
- **Trivy** databases: `db.tar.gz` and `javadb.tar.gz` as `oras pull` gets them from `ghcr.io/aquasecurity/trivy-db:2`
  and `trivy-java-db:1`, or a `metadata.json`. You see the schema, when the database was updated, its size unpacked,
  and when the next one is due. Once a newer database is published, Trivy needs `--skip-db-update` to use this one.
- **Suricata** rules: a `.rules` file, or an archive of them such as ET Open's `emerging.rules.tar.gz`. You see the
  rules enabled and disabled, how many rule files there are, and the date of the newest rule update. A `version.txt`
  shows its number (ET Open's ruleset revision).
- A file with a `<name>.md5` next to it (as ET Open publishes) is checked against it: **MD5 OK**, or **MD5
  mismatch** when the file is damaged or incomplete.

Big archives take a few seconds to read (*Reading…*). A folder holding such files also shows how clients use it:
the `freshclam.conf` lines for ClamAV, the commands that unpack a Trivy database into Trivy's cache and scan with
it, and the `suricata-update` command.

Files are never shown as web pages (an uploaded `.html` downloads as a file). Uploading and deleting need the
right to manage artifacts, which administrators have; tenant users can only look. If the page says the artifact
store is off, ask your administrator.

<a id="sizes"></a>
## Sizes & profiles

Lists what the wizard and *Change…* offer (the wizard alone offers the preferences):

- **Sizes** (instancetypes): vCPUs and memory, by series. Filter by series or name.
- **Preferences** (OS profiles): disk bus, network card model, firmware, and the minimum resources the OS needs.

Click a row to see its full definition and the VMs using it. If both lists are empty, the cluster does not have
KubeVirt's common instancetypes enabled: the wizard then only offers *Custom*.

<a id="nodes"></a>
## Nodes

The Nodes page lists the cluster's machines: whether they **can run VMs**, their CPU and memory (capacity, used
now, and given to VMs), and GPUs held by VMs out of each node's total.

Click a node for its details: resources, the **VMs running on it**, CPU models and features (which decides where
a VM with a given CPU model can run or migrate), network cards, conditions, taints and events. A *Cordoned*
node takes no new VMs.

<a id="network"></a>
## Network

- **Topology**: a diagram of the networks and the VMs attached to them; click a VM to open it.
- **Networks**: the pod network and the extra networks VMs can be bridged to (NetworkAttachmentDefinitions),
  with their subnet. **Show CNI config** shows the raw configuration.
- **VM interfaces**: every VM network card with its network, MAC and IP addresses.
- **Services** and **Network policies**: how VMs on the pod network are reached, and which traffic is allowed.

<a id="kubernetes"></a>
## Kubernetes workloads

Choose **Kubernetes** at the top of the sidebar to see what else runs on the cluster: Deployments, StatefulSets,
DaemonSets, Jobs, CronJobs and Pods. Pick a namespace at the top right, or keep *All namespaces*, and filter by
name or image. Click **Age** in a list's header to sort it: newest first, then oldest first, then the usual order.
The other lists with an age (disks, networks, services, snapshots…) do the same.

Click a name for its page: status, pods, containers, conditions, labels and events. **YAML** shows its
definition, which you can [edit](#yaml) if your account may update it.

| Action | What it does |
|---|---|
| **Logs** | On a pod: its last 1000 lines, then new ones as they come. Scroll up to stop following. Pick the container if there are several; **Previous run** shows the logs from before its last restart, useful after a crash. |
| **Restart** | Deployments, StatefulSets, DaemonSets: replaces the pods step by step, like `kubectl rollout restart`. |
| **Scale** | Deployments, StatefulSets: sets the number of pods. 0 stops them all. |

Each running VM has its own pod (`virt-launcher-…`). The Pods list hides them; tick **Show VM pods** to see them.

Logs, restart and scale need rights that your administrator may not have given you.

<a id="kubernetes-network"></a>
### Services and gateways

**Services & gateways**, under *Network* in the sidebar, shows how traffic reaches the namespace's workloads
(or every namespace's). Ingress objects are not shown.

- **Topology**: gateways → services → the workloads behind them (Deployments, StatefulSets, DaemonSets, VMs,
  bare pods), with how many of their pods are ready. A red line means none is. Click a gateway or a service for
  its YAML, a workload for its page. With more than 40 services, pick a namespace or filter by name.
- **Gateways**: their class, addresses, listeners (protocol, port, hostname) and status. A listener in red has a
  problem: hover it for the reason.
- **Routes**: HTTPRoutes and GRPCRoutes, the gateways they attach to and whether each accepted them, their
  hostnames, and each rule as *matches → backends*.
- **Services**: type, cluster IP, external address (*pending* while a LoadBalancer waits for one), ports, ready
  pods, and the gateways that route to them.

The *Gateways* and *Routes* sections need the Gateway API (`gateway.networking.k8s.io`) on the cluster; without
it the page says so and shows the services only. The page refreshes every 10 seconds.

<a id="windows"></a>
## Windows VMs

1. Upload the Windows disk image on the [Images](#images) page (`.vhd`, `.vhdx`, `.vmdk` and `.qcow2` work as
   they are).
2. In the wizard, pick a Windows profile **without** `.virtio` (e.g. `windows.2k25`: Windows has drivers for its
   disk and network card), a root disk at least the image's size, and keep the **virtio-win driver CD**.
3. Start the VM and open **VNC**: set the Administrator password and the IP address there (there is no
   cloud-init).
4. In Windows, run `virtio-win-guest-tools.exe` from the driver CD (drivers and guest agent), then make the
   virtio disk driver start at boot: `sc.exe config viostor start= boot`.
5. Switch the VM to the `.virtio` profile, for better speed, and restart it. The console doesn't change OS
   profiles (a guest without the drivers wouldn't boot), so ask your administrator or use `kubectl`:
   `kubectl patch vm <name> -n <namespace> --type merge -p '{"spec":{"preference":{"name":"windows.2k25.virtio"}}}'`,
   then **Restart** on the VM page. The network card becomes a new adapter: set its static IP again. If Windows
   stops with `INACCESSIBLE_BOOT_DEVICE`, patch the previous profile back.

The serial **Console** stays empty unless EMS is on in the guest (`bcdedit /ems {current} on`); VNC always works.

<a id="troubleshooting"></a>
## Troubleshooting

| What you see | What to check |
|---|---|
| A VM stays *Provisioning* or *WaitingForVolumeBinding* | Its disk is still importing: see its progress and events on the [Storage](#storage) page. |
| A VM stays *Scheduling* / *ErrorUnschedulable* | No node has enough free CPU, memory or GPUs, or the CPU model doesn't match: see the VM's events and the [Nodes](#nodes) page. |
| An import fails | DataVolume events on the [Storage](#storage) page: wrong URL, missing S3 keys, or a disk smaller than the image. |
| *Guest OS* card empty, *Freeze* or *Reboot guest* unavailable | The QEMU guest agent isn't running. In the VM: `sudo apt-get update && sudo apt-get install -y qemu-guest-agent && sudo systemctl enable --now qemu-guest-agent` (new VMs get it from the wizard). |
| *Migrate* greyed out | The VM page's *Live migration* line says why (often a disk that isn't ReadWriteMany, or *host-passthrough* CPU). |
| `403 Forbidden` | Your token doesn't allow that action: ask your administrator. |
| Sent back to the sign-in page | Your token expired: sign in with a new one. |
