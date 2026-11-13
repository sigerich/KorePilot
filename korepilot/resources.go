package main

// Read-only resource pages: disks (CDI DataVolumes), nodes.
//
//   GET /api/datavolumes?namespace=NS
//   GET /api/nodes

import (
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strings"
	"time"
)

func (a *api) resourceRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/datavolumes", a.dataVolumes)
	mux.HandleFunc("GET /api/nodes", a.nodes)
}

type ownerRef struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}

func (a *api) dataVolumes(w http.ResponseWriter, r *http.Request) {
	ns := r.URL.Query().Get("namespace")
	if ns != "" && !dnsLabel.MatchString(ns) {
		writeErr(w, errors.New("invalid namespace"))
		return
	}
	var list struct {
		Items []struct {
			Metadata struct {
				objectMeta
				OwnerReferences []ownerRef `json:"ownerReferences"`
			} `json:"metadata"`
			Spec struct {
				Source  map[string]json.RawMessage `json:"source"`
				Storage *struct {
					StorageClassName string `json:"storageClassName"`
					Resources        struct {
						Requests map[string]string `json:"requests"`
					} `json:"resources"`
				} `json:"storage"`
				PVC *struct {
					StorageClassName string `json:"storageClassName"`
					Resources        struct {
						Requests map[string]string `json:"requests"`
					} `json:"resources"`
				} `json:"pvc"`
			} `json:"spec"`
			Status struct {
				Phase    string `json:"phase"`
				Progress string `json:"progress"`
			} `json:"status"`
		} `json:"items"`
	}
	type dv struct {
		Namespace    string    `json:"namespace"`
		Name         string    `json:"name"`
		Phase        string    `json:"phase"`
		Progress     string    `json:"progress"`
		Size         string    `json:"size"`
		StorageClass string    `json:"storageClass"`
		Source       string    `json:"source"`
		VM           string    `json:"vm,omitempty"`
		Created      time.Time `json:"created"`
	}
	out := []dv{}
	if err := a.k.get(r.Context(), nsPath(cdiAPI, ns, "datavolumes"), nil, &list); err != nil {
		if isNotFound(err) { // CDI not installed
			writeJSON(w, http.StatusOK, out)
			return
		}
		writeErr(w, err)
		return
	}
	for _, i := range list.Items {
		d := dv{Namespace: i.Metadata.Namespace, Name: i.Metadata.Name, Phase: i.Status.Phase,
			Progress: i.Status.Progress, Created: i.Metadata.CreationTimestamp}
		if s := i.Spec.Storage; s != nil {
			d.Size, d.StorageClass = s.Resources.Requests["storage"], s.StorageClassName
		} else if p := i.Spec.PVC; p != nil {
			d.Size, d.StorageClass = p.Resources.Requests["storage"], p.StorageClassName
		}
		for k := range i.Spec.Source {
			d.Source = k // http, registry, pvc, blank, upload, snapshot...
		}
		for _, o := range i.Metadata.OwnerReferences {
			if o.Kind == "VirtualMachine" {
				d.VM = o.Name
			}
		}
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Namespace != out[j].Namespace {
			return out[i].Namespace < out[j].Namespace
		}
		return out[i].Name < out[j].Name
	})
	writeJSON(w, http.StatusOK, out)
}

func (a *api) nodes(w http.ResponseWriter, r *http.Request) {
	var list struct {
		Items []struct {
			Metadata objectMeta `json:"metadata"`
			Spec     struct {
				Unschedulable bool `json:"unschedulable"`
			} `json:"spec"`
			Status struct {
				Capacity    map[string]string `json:"capacity"`
				Allocatable map[string]string `json:"allocatable"`
				Conditions  []struct {
					Type   string `json:"type"`
					Status string `json:"status"`
				} `json:"conditions"`
				Addresses []struct {
					Type    string `json:"type"`
					Address string `json:"address"`
				} `json:"addresses"`
				NodeInfo struct {
					KubeletVersion string `json:"kubeletVersion"`
					OSImage        string `json:"osImage"`
					KernelVersion  string `json:"kernelVersion"`
					Architecture   string `json:"architecture"`
				} `json:"nodeInfo"`
			} `json:"status"`
		} `json:"items"`
	}
	if err := a.k.get(r.Context(), "/api/v1/nodes", nil, &list); err != nil {
		writeErr(w, err)
		return
	}
	type node struct {
		Name          string    `json:"name"`
		Ready         bool      `json:"ready"`
		Unschedulable bool      `json:"unschedulable"`
		Roles         []string  `json:"roles"`
		VMSchedulable bool      `json:"vmSchedulable"` // label kubevirt.io/schedulable=true (set by virt-handler)
		IP            string    `json:"ip"`
		CPU           string    `json:"cpu"`
		Memory        string    `json:"memory"`
		Kubelet       string    `json:"kubelet"`
		OS            string    `json:"os"`
		Kernel        string    `json:"kernel"`
		Arch          string    `json:"arch"`
		Created       time.Time `json:"created"`
	}
	out := []node{}
	for _, n := range list.Items {
		o := node{Name: n.Metadata.Name, Unschedulable: n.Spec.Unschedulable, Roles: []string{},
			VMSchedulable: n.Metadata.Labels["kubevirt.io/schedulable"] == "true",
			CPU:           n.Status.Capacity["cpu"], Memory: n.Status.Capacity["memory"],
			Kubelet: n.Status.NodeInfo.KubeletVersion, OS: n.Status.NodeInfo.OSImage,
			Kernel: n.Status.NodeInfo.KernelVersion, Arch: n.Status.NodeInfo.Architecture,
			Created: n.Metadata.CreationTimestamp}
		for _, c := range n.Status.Conditions {
			if c.Type == "Ready" {
				o.Ready = c.Status == "True"
			}
		}
		for _, ad := range n.Status.Addresses {
			if ad.Type == "InternalIP" && o.IP == "" {
				o.IP = ad.Address
			}
		}
		for l := range n.Metadata.Labels {
			if role, ok := strings.CutPrefix(l, "node-role.kubernetes.io/"); ok && role != "" {
				o.Roles = append(o.Roles, role)
			}
		}
		sort.Strings(o.Roles)
		out = append(out, o)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	writeJSON(w, http.StatusOK, out)
}
