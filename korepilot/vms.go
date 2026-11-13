package main

// VM API used by the UI. The UI only sees these endpoints, never the Kubernetes API:
//
//   GET    /api/info                         cluster, context, KubeVirt/CDI versions
//   GET    /api/namespaces
//   GET    /api/storageclasses
//   GET    /api/networks?namespace=NS        NetworkAttachmentDefinitions (multus)
//   GET    /api/vms?namespace=NS             VM list (VM + VMI merged), all namespaces if empty
//   POST   /api/vms                          create from the simple form (vmForm)
//   POST   /api/manifests                    create a VirtualMachine / DataVolume from YAML or JSON
//   GET    /api/vms/{ns}/{name}              summary + raw VM / VMI
//   PUT    /api/vms/{ns}/{name}              replace the VM from YAML or JSON (edit)
//   DELETE /api/vms/{ns}/{name}
//   POST   /api/vms/{ns}/{name}/{action}     start|stop|forcestop|restart|pause|unpause|migrate|softreboot
//   GET    /api/vms/{ns}/{name}/events
//   GET    /api/vms/{ns}/{name}/vnc|console  websocket (see console.go)

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/goccy/go-yaml"
)

type objectMeta struct {
	Name              string            `json:"name"`
	Namespace         string            `json:"namespace"`
	CreationTimestamp time.Time         `json:"creationTimestamp"`
	Labels            map[string]string `json:"labels,omitempty"`
	Annotations       map[string]string `json:"annotations,omitempty"`
}

type vmObj struct {
	Metadata objectMeta `json:"metadata"`
	Spec     struct {
		Running      *bool  `json:"running"`
		RunStrategy  string `json:"runStrategy"`
		Instancetype *struct {
			Name string `json:"name"`
		} `json:"instancetype"`
		Template struct {
			Spec struct {
				Domain struct {
					CPU *struct {
						Cores   uint32 `json:"cores"`
						Sockets uint32 `json:"sockets"`
						Threads uint32 `json:"threads"`
					} `json:"cpu"`
					Memory *struct {
						Guest string `json:"guest"`
					} `json:"memory"`
					Resources struct {
						Requests map[string]string `json:"requests"`
					} `json:"resources"`
				} `json:"domain"`
			} `json:"spec"`
		} `json:"template"`
	} `json:"spec"`
	Status struct {
		PrintableStatus string `json:"printableStatus"`
		Ready           bool   `json:"ready"`
	} `json:"status"`
}

type vmiObj struct {
	Metadata objectMeta `json:"metadata"`
	Status   struct {
		Phase      string `json:"phase"`
		NodeName   string `json:"nodeName"`
		Interfaces []struct {
			Name        string   `json:"name"`
			IPAddress   string   `json:"ipAddress"`
			IPAddresses []string `json:"ipAddresses"`
			MAC         string   `json:"mac"`
		} `json:"interfaces"`
		GuestOSInfo struct {
			PrettyName string `json:"prettyName"`
		} `json:"guestOSInfo"`
	} `json:"status"`
}

// vmSummary: one row of the VM list
type vmSummary struct {
	Namespace   string    `json:"namespace"`
	Name        string    `json:"name"`
	Status      string    `json:"status"`
	Ready       bool      `json:"ready"`
	RunStrategy string    `json:"runStrategy"`
	Node        string    `json:"node,omitempty"`
	IPs         []string  `json:"ips"`
	CPU         string    `json:"cpu"`
	Memory      string    `json:"memory"`
	OS          string    `json:"os,omitempty"`
	Created     time.Time `json:"created"`
}

func summarize(vm vmObj, vmi *vmiObj) vmSummary {
	s := vmSummary{Namespace: vm.Metadata.Namespace, Name: vm.Metadata.Name, Status: vm.Status.PrintableStatus,
		Ready: vm.Status.Ready, RunStrategy: vm.Spec.RunStrategy, Created: vm.Metadata.CreationTimestamp, IPs: []string{}}
	if s.RunStrategy == "" && vm.Spec.Running != nil {
		s.RunStrategy = map[bool]string{true: "Always", false: "Halted"}[*vm.Spec.Running]
	}
	if s.Status == "" {
		s.Status = "Unknown"
	}
	d := vm.Spec.Template.Spec.Domain
	if d.CPU != nil {
		n := max(d.CPU.Cores, 1) * max(d.CPU.Sockets, 1) * max(d.CPU.Threads, 1)
		s.CPU = fmt.Sprint(n)
	}
	if d.Memory != nil && d.Memory.Guest != "" {
		s.Memory = d.Memory.Guest
	} else if m := d.Resources.Requests["memory"]; m != "" {
		s.Memory = m
	}
	if vm.Spec.Instancetype != nil {
		s.CPU, s.Memory = "it:"+vm.Spec.Instancetype.Name, ""
	}
	if vmi != nil {
		s.Node, s.OS = vmi.Status.NodeName, vmi.Status.GuestOSInfo.PrettyName
		for _, i := range vmi.Status.Interfaces {
			ips := i.IPAddresses
			if len(ips) == 0 && i.IPAddress != "" {
				ips = []string{i.IPAddress}
			}
			s.IPs = append(s.IPs, ips...)
		}
	}
	return s
}

type api struct {
	k *kube
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	var ae *apiError
	if errors.As(err, &ae) {
		writeJSON(w, ae.Code, ae)
		return
	}
	writeJSON(w, http.StatusBadRequest, &apiError{Code: http.StatusBadRequest, Message: err.Error()})
}

var dnsLabel = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)

// nsName reads and validates {ns}/{name} from the route
func nsName(r *http.Request) (string, string, error) {
	ns, name := r.PathValue("ns"), r.PathValue("name")
	if !dnsLabel.MatchString(ns) || !dnsLabel.MatchString(name) {
		return "", "", errors.New("invalid namespace or name")
	}
	return ns, name, nil
}

func (a *api) routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/info", a.info)
	mux.HandleFunc("GET /api/namespaces", a.namespaces)
	mux.HandleFunc("GET /api/storageclasses", a.storageClasses)
	mux.HandleFunc("GET /api/networks", a.networks)
	mux.HandleFunc("GET /api/vms", a.listVMs)
	mux.HandleFunc("POST /api/vms", a.createVM)
	mux.HandleFunc("POST /api/manifests", a.createManifest)
	mux.HandleFunc("GET /api/vms/{ns}/{name}", a.getVM)
	mux.HandleFunc("PUT /api/vms/{ns}/{name}", a.replaceVM)
	mux.HandleFunc("DELETE /api/vms/{ns}/{name}", a.deleteVM)
	mux.HandleFunc("POST /api/vms/{ns}/{name}/{action}", a.action)
	mux.HandleFunc("GET /api/vms/{ns}/{name}/events", a.events)
}

func (a *api) info(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	out := map[string]any{"server": a.k.conn.Server.String(), "context": a.k.conn.Context,
		"user": a.k.conn.User, "namespace": a.k.conn.Namespace}
	var ver struct {
		GitVersion string `json:"gitVersion"`
	}
	if err := a.k.get(ctx, "/version", nil, &ver); err != nil {
		out["error"] = err.Error()
	}
	out["kubernetes"] = ver.GitVersion
	var kv struct {
		Items []struct {
			Status struct {
				Phase                   string `json:"phase"`
				ObservedKubeVirtVersion string `json:"observedKubeVirtVersion"`
			} `json:"status"`
		} `json:"items"`
	}
	if a.k.get(ctx, kvAPI+"/kubevirts", nil, &kv) == nil && len(kv.Items) > 0 {
		out["kubevirt"] = kv.Items[0].Status.ObservedKubeVirtVersion
		out["kubevirtPhase"] = kv.Items[0].Status.Phase
	}
	var cdi struct {
		Items []struct {
			Status struct {
				Phase           string `json:"phase"`
				ObservedVersion string `json:"observedVersion"`
			} `json:"status"`
		} `json:"items"`
	}
	if a.k.get(ctx, cdiAPI+"/cdis", nil, &cdi) == nil && len(cdi.Items) > 0 {
		out["cdi"] = cdi.Items[0].Status.ObservedVersion
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *api) namespaces(w http.ResponseWriter, r *http.Request) {
	var list struct {
		Items []struct {
			Metadata objectMeta `json:"metadata"`
		} `json:"items"`
	}
	names := []string{}
	if err := a.k.get(r.Context(), "/api/v1/namespaces", nil, &list); err != nil {
		// no cluster-wide list right: fall back to the context's namespace
		if a.k.conn.Namespace == "" {
			writeErr(w, err)
			return
		}
		names = append(names, a.k.conn.Namespace)
	}
	for _, i := range list.Items {
		names = append(names, i.Metadata.Name)
	}
	sort.Strings(names)
	writeJSON(w, http.StatusOK, names)
}

func (a *api) storageClasses(w http.ResponseWriter, r *http.Request) {
	var list struct {
		Items []struct {
			Metadata    objectMeta `json:"metadata"`
			Provisioner string     `json:"provisioner"`
		} `json:"items"`
	}
	if err := a.k.get(r.Context(), "/apis/storage.k8s.io/v1/storageclasses", nil, &list); err != nil {
		writeErr(w, err)
		return
	}
	type sc struct {
		Name        string `json:"name"`
		Provisioner string `json:"provisioner"`
		Default     bool   `json:"default"`
	}
	out := []sc{}
	for _, i := range list.Items {
		out = append(out, sc{i.Metadata.Name, i.Provisioner,
			i.Metadata.Annotations["storageclass.kubernetes.io/is-default-class"] == "true"})
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *api) networks(w http.ResponseWriter, r *http.Request) {
	ns := r.URL.Query().Get("namespace")
	if ns != "" && !dnsLabel.MatchString(ns) {
		writeErr(w, errors.New("invalid namespace"))
		return
	}
	var list struct {
		Items []struct {
			Metadata objectMeta `json:"metadata"`
			Spec     struct {
				Config string `json:"config"`
			} `json:"spec"`
		} `json:"items"`
	}
	type nad struct {
		Namespace string `json:"namespace"`
		Name      string `json:"name"`
		Type      string `json:"type"`   // bridge, sriov, ovn-k8s-cni-overlay, macvlan...
		Device    string `json:"device"` // bridge / master / resource
		VLAN      int    `json:"vlan,omitempty"`
	}
	out := []nad{}
	if err := a.k.get(r.Context(), nsPath(nadAPI, ns, "network-attachment-definitions"), nil, &list); err != nil && !isNotFound(err) {
		writeErr(w, err)
		return
	}
	for _, i := range list.Items {
		var c struct {
			Type    string `json:"type"`
			Bridge  string `json:"bridge"`
			Master  string `json:"master"`
			VLAN    int    `json:"vlan"`
			Plugins []struct {
				Type   string `json:"type"`
				Bridge string `json:"bridge"`
				Master string `json:"master"`
				VLAN   int    `json:"vlan"`
			} `json:"plugins"`
		}
		_ = json.Unmarshal([]byte(i.Spec.Config), &c)
		if c.Type == "" && len(c.Plugins) > 0 { // conflist: first plugin describes the attachment
			p := c.Plugins[0]
			c.Type, c.Bridge, c.Master, c.VLAN = p.Type, p.Bridge, p.Master, p.VLAN
		}
		dev := c.Bridge
		if dev == "" {
			dev = c.Master
		}
		if dev == "" {
			dev = i.Metadata.Annotations["k8s.v1.cni.cncf.io/resourceName"] // SR-IOV
		}
		out = append(out, nad{i.Metadata.Namespace, i.Metadata.Name, c.Type, dev, c.VLAN})
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *api) listVMs(w http.ResponseWriter, r *http.Request) {
	ns := r.URL.Query().Get("namespace")
	if ns != "" && !dnsLabel.MatchString(ns) {
		writeErr(w, errors.New("invalid namespace"))
		return
	}
	var vms struct {
		Items []vmObj `json:"items"`
	}
	var vmis struct {
		Items []vmiObj `json:"items"`
	}
	if err := a.k.get(r.Context(), nsPath(kvAPI, ns, "virtualmachines"), nil, &vms); err != nil {
		writeErr(w, err)
		return
	}
	if err := a.k.get(r.Context(), nsPath(kvAPI, ns, "virtualmachineinstances"), nil, &vmis); err != nil {
		writeErr(w, err)
		return
	}
	byKey := map[string]*vmiObj{}
	for i := range vmis.Items {
		m := vmis.Items[i].Metadata
		byKey[m.Namespace+"/"+m.Name] = &vmis.Items[i]
	}
	out := make([]vmSummary, 0, len(vms.Items))
	for _, vm := range vms.Items {
		out = append(out, summarize(vm, byKey[vm.Metadata.Namespace+"/"+vm.Metadata.Name]))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Namespace != out[j].Namespace {
			return out[i].Namespace < out[j].Namespace
		}
		return out[i].Name < out[j].Name
	})
	writeJSON(w, http.StatusOK, out)
}

func (a *api) getVM(w http.ResponseWriter, r *http.Request) {
	ns, name, err := nsName(r)
	if err != nil {
		writeErr(w, err)
		return
	}
	var rawVM, rawVMI json.RawMessage
	if err := a.k.get(r.Context(), objPath(kvAPI, ns, "virtualmachines", name), nil, &rawVM); err != nil {
		writeErr(w, err)
		return
	}
	var vm vmObj
	_ = json.Unmarshal(rawVM, &vm)
	var vmiPtr *vmiObj
	if err := a.k.get(r.Context(), objPath(kvAPI, ns, "virtualmachineinstances", name), nil, &rawVMI); err == nil {
		var vmi vmiObj
		if json.Unmarshal(rawVMI, &vmi) == nil {
			vmiPtr = &vmi
		}
	} else if !isNotFound(err) {
		writeErr(w, err)
		return
	} else {
		rawVMI = json.RawMessage("null")
	}
	// YAML of the VM without the noisy fields, ready to edit and PUT back
	var clean map[string]any
	_ = json.Unmarshal(rawVM, &clean)
	if md, ok := clean["metadata"].(map[string]any); ok {
		delete(md, "managedFields")
	}
	vmYAML, _ := yaml.MarshalWithOptions(clean, yaml.IndentSequence(true))
	writeJSON(w, http.StatusOK, map[string]any{"summary": summarize(vm, vmiPtr), "vm": rawVM,
		"vmi": rawVMI, "yaml": string(vmYAML)})
}

// readManifest: YAML or JSON body (1 MiB max) → JSON object
func readManifest(r *http.Request) (map[string]any, error) {
	b, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	j, err := yaml.YAMLToJSON(b)
	if err != nil {
		return nil, fmt.Errorf("invalid YAML: %w", err)
	}
	var obj map[string]any
	if err := json.Unmarshal(j, &obj); err != nil || obj == nil {
		return nil, errors.New("manifest must be a single object")
	}
	return obj, nil
}

func metaOf(obj map[string]any) map[string]any {
	md, _ := obj["metadata"].(map[string]any)
	if md == nil {
		md = map[string]any{}
		obj["metadata"] = md
	}
	return md
}

func (a *api) replaceVM(w http.ResponseWriter, r *http.Request) {
	ns, name, err := nsName(r)
	if err != nil {
		writeErr(w, err)
		return
	}
	obj, err := readManifest(r)
	if err != nil {
		writeErr(w, err)
		return
	}
	if obj["apiVersion"] != "kubevirt.io/v1" || obj["kind"] != "VirtualMachine" {
		writeErr(w, errors.New("expected apiVersion kubevirt.io/v1, kind VirtualMachine"))
		return
	}
	md := metaOf(obj)
	if md["name"] != name || (md["namespace"] != nil && md["namespace"] != ns) {
		writeErr(w, errors.New("metadata.name/namespace cannot be changed"))
		return
	}
	md["namespace"] = ns
	var out json.RawMessage // resourceVersion from the YAML: a concurrent change gives 409
	if err := a.k.do(r.Context(), http.MethodPut, objPath(kvAPI, ns, "virtualmachines", name), nil, obj, &out); err != nil {
		writeErr(w, err)
		return
	}
	log.Printf("replaced VM %s/%s", ns, name)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// allowed kinds for POST /api/manifests
var manifestKinds = map[string]struct{ api, resource string }{
	"kubevirt.io/v1/VirtualMachine":      {kvAPI, "virtualmachines"},
	"cdi.kubevirt.io/v1beta1/DataVolume": {cdiAPI, "datavolumes"},
}

func (a *api) createManifest(w http.ResponseWriter, r *http.Request) {
	obj, err := readManifest(r)
	if err != nil {
		writeErr(w, err)
		return
	}
	kind, ok := manifestKinds[fmt.Sprint(obj["apiVersion"], "/", obj["kind"])]
	if !ok {
		writeErr(w, errors.New("only kubevirt.io/v1 VirtualMachine and cdi.kubevirt.io/v1beta1 DataVolume are accepted"))
		return
	}
	md := metaOf(obj)
	ns, _ := md["namespace"].(string)
	if ns == "" {
		ns = r.URL.Query().Get("namespace")
	}
	if ns == "" {
		ns = a.k.conn.Namespace
	}
	if !dnsLabel.MatchString(ns) {
		writeErr(w, errors.New("namespace missing or invalid (metadata.namespace)"))
		return
	}
	md["namespace"] = ns
	var created struct {
		Metadata objectMeta `json:"metadata"`
	}
	if err := a.k.do(r.Context(), http.MethodPost, nsPath(kind.api, ns, kind.resource), nil, obj, &created); err != nil {
		writeErr(w, err)
		return
	}
	log.Printf("created %s %s/%s", obj["kind"], ns, created.Metadata.Name)
	writeJSON(w, http.StatusCreated, map[string]string{"namespace": ns, "name": created.Metadata.Name, "kind": fmt.Sprint(obj["kind"])})
}

func (a *api) deleteVM(w http.ResponseWriter, r *http.Request) {
	ns, name, err := nsName(r)
	if err != nil {
		writeErr(w, err)
		return
	}
	// Foreground: the VM disappears once its VMI and DataVolumes (owned) are gone
	body := map[string]any{"apiVersion": "v1", "kind": "DeleteOptions", "propagationPolicy": "Foreground"}
	if err := a.k.do(r.Context(), http.MethodDelete, objPath(kvAPI, ns, "virtualmachines", name), nil, body, nil); err != nil {
		writeErr(w, err)
		return
	}
	log.Printf("deleted VM %s/%s", ns, name)
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleting"})
}

func (a *api) action(w http.ResponseWriter, r *http.Request) {
	ns, name, err := nsName(r)
	if err != nil {
		writeErr(w, err)
		return
	}
	act := r.PathValue("action")
	var path string
	var body any = map[string]any{}
	vm := func(sub string) string { return objPath(subAPI, ns, "virtualmachines", name) + "/" + sub }
	vmi := func(sub string) string { return objPath(subAPI, ns, "virtualmachineinstances", name) + "/" + sub }
	switch act {
	case "start", "restart", "migrate":
		path = vm(act)
	case "stop":
		path = vm("stop")
	case "forcestop":
		path, body = vm("stop"), map[string]any{"gracePeriod": 0}
	case "pause", "unpause", "softreboot":
		path = vmi(act)
	default:
		writeErr(w, &apiError{Code: http.StatusNotFound, Message: "unknown action " + act})
		return
	}
	if err := a.k.do(r.Context(), http.MethodPut, path, nil, body, nil); err != nil {
		writeErr(w, err)
		return
	}
	log.Printf("%s VM %s/%s", act, ns, name)
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (a *api) events(w http.ResponseWriter, r *http.Request) {
	ns, name, err := nsName(r)
	if err != nil {
		writeErr(w, err)
		return
	}
	var list struct {
		Items []struct {
			Type           string    `json:"type"`
			Reason         string    `json:"reason"`
			Message        string    `json:"message"`
			Count          int       `json:"count"`
			LastTimestamp  time.Time `json:"lastTimestamp"`
			EventTime      time.Time `json:"eventTime"`
			InvolvedObject struct {
				Kind string `json:"kind"`
				Name string `json:"name"`
			} `json:"involvedObject"`
		} `json:"items"`
	}
	type ev struct {
		Type    string    `json:"type"`
		Reason  string    `json:"reason"`
		Message string    `json:"message"`
		Count   int       `json:"count"`
		Time    time.Time `json:"time"`
		Object  string    `json:"object"`
	}
	out := []ev{}
	// VM, VMI and DataVolumes share or start with the VM name (rootdisk: <name>-rootdisk);
	// virt-launcher pods are virt-launcher-<name>-xxxxx
	q := url.Values{"limit": {"500"}}
	if err := a.k.get(r.Context(), nsPath("/api/v1", ns, "events"), q, &list); err != nil {
		writeErr(w, err)
		return
	}
	for _, e := range list.Items {
		o := e.InvolvedObject.Name
		if o != name && !strings.HasPrefix(o, name+"-") && !strings.HasPrefix(o, "virt-launcher-"+name+"-") {
			continue
		}
		t := e.LastTimestamp
		if t.IsZero() {
			t = e.EventTime
		}
		out = append(out, ev{e.Type, e.Reason, e.Message, max(e.Count, 1), t, e.InvolvedObject.Kind + "/" + o})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Time.After(out[j].Time) })
	writeJSON(w, http.StatusOK, out)
}

// --- create from the simple form ----------------------------------------------------

type vmForm struct {
	Namespace    string `json:"namespace"`
	Name         string `json:"name"`
	CPU          int    `json:"cpu"`
	MemoryGi     int    `json:"memoryGi"`
	DiskGi       int    `json:"diskGi"`
	SourceType   string `json:"sourceType"` // http | registry | pvc | blank
	SourceURL    string `json:"sourceURL"`  // http(s) image URL, or registry image (docker:// added)
	SourceNS     string `json:"sourceNamespace"`
	SourcePVC    string `json:"sourcePVC"`
	StorageClass string `json:"storageClass"`
	Network      string `json:"network"` // "pod" (masquerade) or NAD name (bridge, multus)
	User         string `json:"user"`
	Password     string `json:"password"`
	SSHKey       string `json:"sshKey"`
	Start        bool   `json:"start"`
}

func (f *vmForm) validate() error {
	switch {
	case !dnsLabel.MatchString(f.Namespace):
		return errors.New("namespace: lowercase letters, digits and '-'")
	case !dnsLabel.MatchString(f.Name) || len(f.Name) > 50:
		return errors.New("name: lowercase letters, digits and '-', 50 chars max")
	case f.CPU < 1 || f.CPU > 128:
		return errors.New("cpu: 1-128")
	case f.MemoryGi < 1 || f.MemoryGi > 1024:
		return errors.New("memory: 1-1024 GiB")
	case f.DiskGi < 1 || f.DiskGi > 65536:
		return errors.New("disk: 1-65536 GiB")
	case f.StorageClass != "" && !dnsLabel.MatchString(f.StorageClass) && !regexp.MustCompile(`^[a-z0-9.-]+$`).MatchString(f.StorageClass):
		return errors.New("invalid storage class")
	case f.Network != "pod" && !dnsLabel.MatchString(f.Network) && !regexp.MustCompile(`^[a-z0-9-]+/[a-z0-9-]+$`).MatchString(f.Network):
		return errors.New("network: 'pod' or a NetworkAttachmentDefinition name")
	case f.User != "" && !regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`).MatchString(f.User):
		return errors.New("user: invalid Linux user name")
	}
	switch f.SourceType {
	case "http":
		if u, err := url.Parse(f.SourceURL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return errors.New("source: http(s):// URL of a qcow2/raw/iso image")
		}
	case "registry":
		f.SourceURL = strings.TrimPrefix(f.SourceURL, "docker://")
		if f.SourceURL == "" || strings.ContainsAny(f.SourceURL, " \t\n") {
			return errors.New("source: container disk image, e.g. quay.io/containerdisks/ubuntu:24.04")
		}
	case "pvc":
		if !dnsLabel.MatchString(f.SourceNS) || !dnsLabel.MatchString(f.SourcePVC) {
			return errors.New("source: namespace and name of the PVC to clone")
		}
	case "blank":
	default:
		return errors.New("source type: http, registry, pvc or blank")
	}
	return nil
}

// cloudInit: JSON-quoted strings are valid YAML scalars (no injection through the form)
func (f *vmForm) cloudInit() string {
	q := func(s string) string { b, _ := json.Marshal(s); return string(b) }
	var b strings.Builder
	b.WriteString("#cloud-config\n")
	if f.User != "" {
		fmt.Fprintf(&b, "user: %s\n", q(f.User))
	}
	if f.Password != "" {
		fmt.Fprintf(&b, "password: %s\nchpasswd: { expire: false }\nssh_pwauth: true\n", q(f.Password))
	}
	if k := strings.TrimSpace(f.SSHKey); k != "" {
		b.WriteString("ssh_authorized_keys:\n")
		for _, line := range strings.Split(k, "\n") {
			if line = strings.TrimSpace(line); line != "" {
				fmt.Fprintf(&b, "  - %s\n", q(line))
			}
		}
	}
	return b.String()
}

func (f *vmForm) manifest() map[string]any {
	var source map[string]any
	switch f.SourceType {
	case "http":
		source = map[string]any{"http": map[string]any{"url": f.SourceURL}}
	case "registry":
		source = map[string]any{"registry": map[string]any{"url": "docker://" + f.SourceURL}}
	case "pvc":
		source = map[string]any{"pvc": map[string]any{"namespace": f.SourceNS, "name": f.SourcePVC}}
	default:
		source = map[string]any{"blank": map[string]any{}}
	}
	storage := map[string]any{"resources": map[string]any{"requests": map[string]any{"storage": fmt.Sprintf("%dGi", f.DiskGi)}}}
	if f.StorageClass != "" {
		storage["storageClassName"] = f.StorageClass
	}
	disk := f.Name + "-rootdisk"

	iface := map[string]any{"name": "default", "masquerade": map[string]any{}}
	network := map[string]any{"name": "default", "pod": map[string]any{}}
	if f.Network != "pod" {
		iface = map[string]any{"name": "lan", "bridge": map[string]any{}}
		network = map[string]any{"name": "lan", "multus": map[string]any{"networkName": f.Network}}
	}
	disks := []any{map[string]any{"name": "rootdisk", "disk": map[string]any{"bus": "virtio"}, "bootOrder": 1}}
	volumes := []any{map[string]any{"name": "rootdisk", "dataVolume": map[string]any{"name": disk}}}
	if f.User != "" || f.Password != "" || strings.TrimSpace(f.SSHKey) != "" {
		disks = append(disks, map[string]any{"name": "cloudinit", "disk": map[string]any{"bus": "virtio"}})
		volumes = append(volumes, map[string]any{"name": "cloudinit",
			"cloudInitNoCloud": map[string]any{"userData": f.cloudInit()}})
	}
	run := "Halted"
	if f.Start {
		run = "Always"
	}
	labels := map[string]any{"app.kubernetes.io/managed-by": "korepilot"}
	return map[string]any{
		"apiVersion": "kubevirt.io/v1",
		"kind":       "VirtualMachine",
		"metadata":   map[string]any{"name": f.Name, "namespace": f.Namespace, "labels": labels},
		"spec": map[string]any{
			"runStrategy": run,
			"dataVolumeTemplates": []any{map[string]any{
				"metadata": map[string]any{"name": disk},
				"spec":     map[string]any{"source": source, "storage": storage},
			}},
			"template": map[string]any{
				"metadata": map[string]any{"labels": map[string]any{"kubevirt.io/vm": f.Name}},
				"spec": map[string]any{
					"domain": map[string]any{
						"cpu":    map[string]any{"cores": f.CPU},
						"memory": map[string]any{"guest": fmt.Sprintf("%dGi", f.MemoryGi)},
						"devices": map[string]any{
							"disks":      disks,
							"interfaces": []any{iface},
							"rng":        map[string]any{},
						},
					},
					"networks": []any{network},
					"volumes":  volumes,
				},
			},
		},
	}
}

func (a *api) createVM(w http.ResponseWriter, r *http.Request) {
	var f vmForm
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&f); err != nil {
		writeErr(w, fmt.Errorf("bad request: %w", err))
		return
	}
	if f.Network == "" {
		f.Network = "pod"
	}
	if err := f.validate(); err != nil {
		writeErr(w, err)
		return
	}
	m := f.manifest()
	if r.URL.Query().Get("dryRun") == "1" { // the form's "show YAML" button
		y, _ := yaml.MarshalWithOptions(m, yaml.IndentSequence(true))
		writeJSON(w, http.StatusOK, map[string]string{"yaml": string(y)})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if err := a.k.do(ctx, http.MethodPost, nsPath(kvAPI, f.Namespace, "virtualmachines"), nil, m, nil); err != nil {
		writeErr(w, err)
		return
	}
	log.Printf("created VM %s/%s (%s source)", f.Namespace, f.Name, f.SourceType)
	writeJSON(w, http.StatusCreated, map[string]string{"namespace": f.Namespace, "name": f.Name})
}
