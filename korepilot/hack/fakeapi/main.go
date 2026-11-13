// fakeapi: tiny stand-in for a Kubernetes API server with KubeVirt, to try the UI
// without a cluster:  go run ./hack/fakeapi  → writes ./hack/fakeapi/kubeconfig
package main

import (
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"time"
)

type vm struct {
	ns, name, status, node, ip, os string
	cpu                            int
	mem                            string
}

func main() {
	var mu sync.Mutex
	vms := []*vm{
		{"korepilot-vms", "k8s-cp-01", "Running", "node-a", "10.152.0.21", "Ubuntu 24.04.3 LTS", 4, "8Gi"},
		{"korepilot-vms", "k8s-worker-01", "Running", "node-a", "10.152.0.22", "Ubuntu 24.04.3 LTS", 8, "16Gi"},
		{"korepilot-vms", "k8s-worker-02", "Stopped", "", "", "", 8, "16Gi"},
		{"korepilot-vms", "win-build", "Paused", "node-a", "10.152.0.30", "Windows Server 2025", 4, "8Gi"},
		{"lab", "fedora-test", "Provisioning", "", "", "", 2, "2Gi"},
	}
	created := time.Now().Add(-49 * time.Hour).UTC().Format(time.RFC3339)
	vmJSON := func(v *vm) map[string]any {
		return map[string]any{"apiVersion": "kubevirt.io/v1", "kind": "VirtualMachine",
			"metadata": map[string]any{"name": v.name, "namespace": v.ns, "creationTimestamp": created, "resourceVersion": "1234"},
			"spec": map[string]any{"runStrategy": map[bool]string{true: "Halted", false: "Always"}[v.status == "Stopped"],
				"template": map[string]any{"spec": map[string]any{
					"domain": map[string]any{"cpu": map[string]any{"cores": v.cpu}, "memory": map[string]any{"guest": v.mem},
						"devices": map[string]any{"disks": []any{map[string]any{"name": "rootdisk", "disk": map[string]any{"bus": "virtio"}}}}},
					"networks": []any{map[string]any{"name": "default", "pod": map[string]any{}}},
					"volumes":  []any{map[string]any{"name": "rootdisk", "dataVolume": map[string]any{"name": v.name + "-rootdisk"}}, map[string]any{"name": "cloudinit", "cloudInitNoCloud": map[string]any{"userData": "#cloud-config\n"}}}}}},
			"status": map[string]any{"printableStatus": v.status, "ready": v.status == "Running",
				"conditions": []any{map[string]any{"type": "Ready", "status": map[bool]string{true: "True", false: "False"}[v.status == "Running"]},
					map[string]any{"type": "LiveMigratable", "status": "True"}}}}
	}
	vmiJSON := func(v *vm) map[string]any {
		return map[string]any{"metadata": map[string]any{"name": v.name, "namespace": v.ns}, "status": map[string]any{
			"phase": "Running", "nodeName": v.node, "guestOSInfo": map[string]any{"prettyName": v.os},
			"interfaces": []any{map[string]any{"name": "default", "ipAddress": v.ip, "ipAddresses": []string{v.ip}, "mac": "02:2a:4c:00:00:0" + fmt.Sprint(len(v.name)%10)}}}}
	}
	send := func(w http.ResponseWriter, code int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(v)
	}
	notFound := func(w http.ResponseWriter, p string) {
		send(w, 404, map[string]any{"kind": "Status", "reason": "NotFound", "message": p + " not found"})
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fake-token" {
			send(w, 401, map[string]any{"kind": "Status", "reason": "Unauthorized", "message": "Unauthorized"})
			return
		}
		mu.Lock()
		defer mu.Unlock()
		p := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		path := r.URL.Path
		switch {
		case path == "/version":
			send(w, 200, map[string]string{"gitVersion": "v1.36.6+rke2r1"})
		case path == "/api/v1/namespaces":
			send(w, 200, map[string]any{"items": []any{map[string]any{"metadata": map[string]string{"name": "default"}}, map[string]any{"metadata": map[string]string{"name": "korepilot-vms"}}, map[string]any{"metadata": map[string]string{"name": "lab"}}}})
		case path == "/apis/kubevirt.io/v1/kubevirts":
			send(w, 200, map[string]any{"items": []any{map[string]any{"status": map[string]string{"phase": "Deployed", "observedKubeVirtVersion": "v1.9.1"}}}})
		case path == "/apis/cdi.kubevirt.io/v1beta1/cdis":
			send(w, 200, map[string]any{"items": []any{map[string]any{"status": map[string]string{"phase": "Deployed", "observedVersion": "v1.66.1"}}}})
		case path == "/apis/storage.k8s.io/v1/storageclasses":
			send(w, 200, map[string]any{"items": []any{
				map[string]any{"metadata": map[string]any{"name": "topolvm", "annotations": map[string]string{"storageclass.kubernetes.io/is-default-class": "true"}}, "provisioner": "topolvm.io"},
				map[string]any{"metadata": map[string]any{"name": "ceph-rbd"}, "provisioner": "rbd.csi.ceph.com"}}})
		case strings.HasSuffix(path, "/network-attachment-definitions"):
			send(w, 200, map[string]any{"items": []any{
				map[string]any{"metadata": map[string]string{"name": "lan", "namespace": "korepilot-vms"}, "spec": map[string]string{"config": `{"cniVersion":"0.3.1","name":"lan","type":"bridge","bridge":"br-vm","ipam":{}}`}},
				map[string]any{"metadata": map[string]string{"name": "vlan-120", "namespace": "korepilot-vms"}, "spec": map[string]string{"config": `{"cniVersion":"0.3.1","name":"vlan-120","type":"bridge","bridge":"br-vm","vlan":120,"ipam":{}}`}},
				map[string]any{"metadata": map[string]any{"name": "sriov-data", "namespace": "korepilot-vms", "annotations": map[string]string{"k8s.v1.cni.cncf.io/resourceName": "intel.com/sriov_netdevice"}}, "spec": map[string]string{"config": `{"cniVersion":"0.3.1","name":"sriov-data","type":"sriov","vlan":200}`}}}})
		case strings.HasSuffix(path, "/datavolumes"):
			items := []any{}
			for _, v := range vms {
				phase, prog := "Succeeded", "100.0%"
				if v.status == "Provisioning" {
					phase, prog = "ImportInProgress", "42.5%"
				}
				items = append(items, map[string]any{
					"metadata": map[string]any{"name": v.name + "-rootdisk", "namespace": v.ns, "creationTimestamp": created,
						"ownerReferences": []any{map[string]string{"kind": "VirtualMachine", "name": v.name}}},
					"spec":   map[string]any{"source": map[string]any{"http": map[string]string{"url": "https://example/img.qcow2"}}, "storage": map[string]any{"storageClassName": "topolvm", "resources": map[string]any{"requests": map[string]string{"storage": "40Gi"}}}},
					"status": map[string]string{"phase": phase, "progress": prog}})
			}
			items = append(items, map[string]any{"metadata": map[string]any{"name": "ubuntu-2404-golden", "namespace": "korepilot-vms", "creationTimestamp": created},
				"spec":   map[string]any{"source": map[string]any{"registry": map[string]string{"url": "docker://quay.io/containerdisks/ubuntu:24.04"}}, "storage": map[string]any{"storageClassName": "ceph-rbd", "resources": map[string]any{"requests": map[string]string{"storage": "10Gi"}}}},
				"status": map[string]string{"phase": "Succeeded", "progress": "100.0%"}})
			send(w, 200, map[string]any{"items": items})
		case path == "/api/v1/nodes":
			node := func(name, ip string, roles ...string) map[string]any {
				labels := map[string]string{"kubevirt.io/schedulable": "true"}
				for _, r := range roles {
					labels["node-role.kubernetes.io/"+r] = "true"
				}
				return map[string]any{"metadata": map[string]any{"name": name, "labels": labels, "creationTimestamp": created},
					"status": map[string]any{"capacity": map[string]string{"cpu": "64", "memory": "527958372Ki"},
						"conditions": []any{map[string]string{"type": "Ready", "status": "True"}},
						"addresses":  []any{map[string]string{"type": "InternalIP", "address": ip}},
						"nodeInfo":   map[string]string{"kubeletVersion": "v1.36.6+rke2r1", "osImage": "Ubuntu 24.04.3 LTS", "kernelVersion": "6.8.0-88-generic", "architecture": "amd64"}}}
			}
			send(w, 200, map[string]any{"items": []any{node("node-a", "192.168.10.11", "control-plane", "etcd", "master"), node("node-b", "192.168.10.12"), node("node-c", "192.168.10.13")}})
		case strings.HasSuffix(path, "/events"):
			now := time.Now().UTC()
			send(w, 200, map[string]any{"items": []any{
				map[string]any{"type": "Normal", "reason": "SuccessfulCreate", "message": "Started the virtual machine by creating the new virtual machine instance k8s-cp-01", "count": 1, "lastTimestamp": now.Add(-40 * time.Minute).Format(time.RFC3339), "involvedObject": map[string]string{"kind": "VirtualMachine", "name": "k8s-cp-01"}},
				map[string]any{"type": "Normal", "reason": "Created", "message": "VirtualMachineInstance defined.", "count": 1, "lastTimestamp": now.Add(-39 * time.Minute).Format(time.RFC3339), "involvedObject": map[string]string{"kind": "VirtualMachineInstance", "name": "k8s-cp-01"}},
				map[string]any{"type": "Warning", "reason": "SyncFailed", "message": "server error. command SyncVMI failed: guest agent not connected", "count": 3, "lastTimestamp": now.Add(-38 * time.Minute).Format(time.RFC3339), "involvedObject": map[string]string{"kind": "VirtualMachineInstance", "name": "k8s-cp-01"}}}})
		case len(p) >= 3 && p[0] == "apis" && p[1] == "kubevirt.io" && (strings.HasSuffix(path, "/virtualmachines") || strings.HasSuffix(path, "/virtualmachineinstances")):
			ns := ""
			if len(p) >= 5 && p[3] == "namespaces" {
				ns = p[4]
			}
			if r.Method == "POST" {
				var obj map[string]any
				json.NewDecoder(r.Body).Decode(&obj)
				md := obj["metadata"].(map[string]any)
				vms = append(vms, &vm{ns, md["name"].(string), "Provisioning", "", "", "", 2, "4Gi"})
				send(w, 201, obj)
				return
			}
			items := []any{}
			for _, v := range vms {
				if ns != "" && v.ns != ns {
					continue
				}
				if strings.HasSuffix(path, "/virtualmachines") {
					items = append(items, vmJSON(v))
				} else if v.node != "" {
					items = append(items, vmiJSON(v))
				}
			}
			send(w, 200, map[string]any{"items": items})
		case len(p) == 7 && p[1] == "kubevirt.io" && (p[5] == "virtualmachines" || p[5] == "virtualmachineinstances"):
			for i, v := range vms {
				if v.ns == p[4] && v.name == p[6] {
					if p[5] == "virtualmachines" && r.Method == "DELETE" {
						vms = append(vms[:i], vms[i+1:]...)
						send(w, 200, map[string]any{"kind": "Status", "status": "Success"})
						return
					}
					if p[5] == "virtualmachines" && r.Method == "PUT" {
						io.Copy(io.Discard, r.Body)
						send(w, 200, vmJSON(v))
						return
					}
					if p[5] == "virtualmachines" {
						send(w, 200, vmJSON(v))
					} else if v.node != "" {
						send(w, 200, vmiJSON(v))
					} else {
						notFound(w, path)
					}
					return
				}
			}
			notFound(w, path)
		case len(p) == 8 && p[1] == "subresources.kubevirt.io" && r.Method == "PUT":
			for _, v := range vms {
				if v.ns == p[4] && v.name == p[6] {
					switch p[7] {
					case "start":
						v.status, v.node, v.ip, v.os = "Running", "node-a", "10.152.0.40", "Ubuntu 24.04.3 LTS"
					case "stop":
						v.status, v.node, v.ip = "Stopped", "", ""
					case "pause":
						v.status = "Paused"
					case "unpause":
						v.status = "Running"
					}
					w.WriteHeader(202)
					return
				}
			}
			notFound(w, path)
		default:
			notFound(w, path)
		}
	}))
	srv.TLS = &tls.Config{}
	srv.StartTLS()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	kc := fmt.Sprintf(`apiVersion: v1
kind: Config
current-context: fake
clusters:
- name: fake
  cluster: {server: %s, certificate-authority-data: %s}
contexts:
- name: fake
  context: {cluster: fake, user: fake, namespace: korepilot-vms}
users:
- name: fake
  user: {token: fake-token}
`, srv.URL, base64.StdEncoding.EncodeToString(ca))
	out := "hack/fakeapi/kubeconfig"
	if len(os.Args) > 1 {
		out = os.Args[1]
	}
	os.WriteFile(out, []byte(kc), 0o600)
	log.Printf("fake API on %s, kubeconfig written to %s", srv.URL, out)
	select {}
}
