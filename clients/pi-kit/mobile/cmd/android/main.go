//go:build android

package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"time"

	pilot "github.com/dansasser/sim-one-alpha/clients/pi-kit/mobile"
	"tailscale.com/net/netmon"
)

type deviceInterface struct {
	Index, MTU int
	Name       string
	Loopback   bool
	Addresses  []string
}

func interfaces(raw string) error {
	var items []deviceInterface
	if err := json.Unmarshal([]byte(raw), &items); err != nil {
		return err
	}
	var list []netmon.Interface
	for _, i := range items {
		f := net.FlagUp | net.FlagRunning
		if i.Loopback {
			f |= net.FlagLoopback
		}
		iface := netmon.Interface{Interface: &net.Interface{Index: i.Index, Name: i.Name, MTU: i.MTU, Flags: f}, AltAddrs: []net.Addr{}}
		for _, cidr := range i.Addresses {
			ip, p, e := net.ParseCIDR(cidr)
			if e != nil {
				continue
			}
			p.IP = ip
			iface.AltAddrs = append(iface.AltAddrs, p)
		}
		list = append(list, iface)
	}
	netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) { return list, nil })
	return nil
}

//export RunPilot
func RunPilot(path, raw *C.char) *C.char {
	return C.CString(run(C.GoString(path), C.GoString(raw)))
}

func run(dir, raw string) string {
	file := filepath.Join(dir, "invitation")
	b, e := os.ReadFile(file)
	if e != nil {
		return "No test invitation"
	}
	os.Remove(file)
	var inv pilot.Invitation
	if json.Unmarshal(b, &inv) != nil || len(inv.Code) < 24 {
		return "Invalid invitation"
	}
	ip, err := netip.ParseAddr(inv.Desktop)
	if err != nil || !netip.MustParsePrefix("100.64.0.0/10").Contains(ip) {
		return "Invalid peer"
	}
	cert, err := x509.ParseCertificate(inv.Certificate)
	if err != nil {
		return "Invalid certificate"
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	if interfaces(raw) != nil {
		return "Interface discovery failed"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	claim := func(url, code string) (int, string) {
		r, e := http.NewRequestWithContext(ctx, "POST", inv.Origin()+"/pair", strings.NewReader(url))
		if e != nil {
			return 0, ""
		}
		r.Header.Set("Authorization", "Bearer "+code)
		res, e := pilot.Client().Do(r)
		if e != nil {
			return 0, ""
		}
		defer res.Body.Close()
		data, _ := io.ReadAll(io.LimitReader(res.Body, 128))
		return res.StatusCode, string(data)
	}
	var proof string
	tmp, e := os.MkdirTemp(dir, "tsnet-")
	if e != nil {
		return "Storage failed"
	}
	// In workbench mode the node must outlive the enrollment call.
	serving := false
	defer func() {
		if !serving {
			os.RemoveAll(tmp)
		}
	}()
	node, err := inv.Start(ctx, tmp, "sim-one-android", func(url string) bool {
		bad, _ := claim(url, "invalid")
		if bad != 403 {
			return false
		}
		ok, value := claim(url, inv.Code)
		if ok != 200 || len(value) < 24 {
			return false
		}
		replay, _ := claim(url, inv.Code)
		proof = value
		return replay == 403
	})
	if err != nil {
		return err.Error()
	}
	defer func() {
		if !serving {
			node.Close()
		}
	}()
	c := pilot.Client()
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS13, RootCAs: pool}
	if inv.Workbench {
		tlsConfig.ServerName = pilot.WorkbenchHost
	}
	c.Transport = &http.Transport{DialContext: node.Dial, TLSClientConfig: tlsConfig, DisableKeepAlives: true}
	read := func(token string) (int, string) {
		r, e := http.NewRequestWithContext(ctx, "GET", "https://"+inv.Desktop+"/session", nil)
		if e != nil {
			return 0, ""
		}
		r.Header.Set("Authorization", "Bearer "+token)
		res, e := c.Do(r)
		if e != nil {
			return 0, ""
		}
		defer res.Body.Close()
		data, _ := io.ReadAll(io.LimitReader(res.Body, 256))
		return res.StatusCode, string(data)
	}
	// The peer map may arrive after the registration response.
	for {
		code, _ := read("invalid")
		if code == 403 {
			break
		}
		if code != 0 || ctx.Err() != nil {
			return "Peer validation failed"
		}
		time.Sleep(300 * time.Millisecond)
	}
	code, id := read(proof)
	if code != 200 || id == "" {
		return "Session read failed"
	}
	if inv.Workbench {
		if id != pilot.WorkbenchHost {
			return "Invalid workbench"
		}
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return "Workbench unavailable"
		}
		server := &http.Server{Handler: pilot.WorkbenchTunnel(inv.Desktop, node.Dial), ReadHeaderTimeout: 5 * time.Second}
		serving = true
		go func() {
			defer os.RemoveAll(tmp)
			defer node.Close()
			defer time.AfterFunc(6*time.Minute, func() { server.Close() }).Stop()
			server.Serve(ln)
		}()
		return ln.Addr().String()
	}
	if os.WriteFile(filepath.Join(dir, "received"), []byte(id), 0600) != nil {
		return "Receipt failed"
	}
	for {
		if _, e := os.Stat(filepath.Join(dir, "revoked")); e == nil {
			break
		}
		if ctx.Err() != nil {
			return "Revoke timeout"
		}
		time.Sleep(250 * time.Millisecond)
	}
	code, _ = read(proof)
	if code != 403 {
		return "Revoke failed"
	}
	return "Session verified and access revoked"
}
func main() {}
