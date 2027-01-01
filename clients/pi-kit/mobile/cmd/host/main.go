// Isolated desktop pilot. The coordinator and relay are fixtures, never ship these.
package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	pilot "github.com/dansasser/sim-one-alpha/clients/pi-kit/mobile"
	"tailscale.com/derp/derpserver"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

type grant struct {
	Port           int
	Token, Session string
	WorkbenchTLS   string
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == "--prepare-tls" {
		prepareCertificate(os.Args[2])
		return
	}
	// Never inherit a real identity, including when invoked through Windows interop.
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(strings.ToUpper(name), "TS_") {
			check(os.Unsetenv(name))
		}
	}
	in := bufio.NewScanner(os.Stdin)
	var g grant
	if !in.Scan() {
		return
	}
	check(json.Unmarshal(in.Bytes(), &g))
	if g.Port < 1 || g.Port > 65535 || (g.WorkbenchTLS == "" && (g.Token == "" || g.Session == "")) ||
		(g.WorkbenchTLS != "" && (g.Token != "" || g.Session != "")) {
		panic("missing isolated grant")
	}
	dir, err := os.MkdirTemp("", "simone-transport-")
	check(err)
	defer os.RemoveAll(dir)
	relay := derpserver.New(key.NewNode(), logger.Discard)
	defer relay.Close()
	derp := httptest.NewTLSServer(derpserver.Handler(relay))
	defer derp.Close()
	port := derp.Listener.Addr().(*net.TCPAddr).Port
	control := &testcontrol.Server{RequireAuth: true, Logf: logger.Discard, DERPMap: &tailcfg.DERPMap{
		Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{1: {RegionID: 1, RegionCode: "test", Nodes: []*tailcfg.DERPNode{{
			Name: "t1", RegionID: 1, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none", STUNPort: -1, DERPPort: port, InsecureForTests: true,
		}}}}}}
	mux := http.NewServeMux()
	mux.Handle("/", control)
	mux.Handle("/auth/", http.NotFoundHandler())
	service := httptest.NewServer(mux)
	defer service.Close()
	control.ExplicitBaseURL = service.URL
	invite := pilot.Invitation{Relay: port, Control: service.Listener.Addr().(*net.TCPAddr).Port, Code: rand.Text()}
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	desktop, err := invite.Start(ctx, dir, "sim-one-desktop", control.CompleteAuth)
	check(err)
	defer desktop.Close()
	addr, _ := desktop.TailscaleIPs()
	invite.Desktop = addr.String()
	client, err := desktop.LocalClient()
	check(err)
	// One test-device approval per isolated network. This token is never a SIM-ONE grant.
	expires := time.Now().Add(2 * time.Minute)
	proof := rand.Text()
	var mu sync.Mutex
	used := false
	mux.HandleFunc("POST /pair", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 512))
		if err != nil || used || time.Now().After(expires) || !same(r, invite.Code) || !strings.HasPrefix(string(body), service.URL+"/auth/") || !control.CompleteAuth(string(body)) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		used = true
		w.Header().Set("Cache-Control", "no-store")
		io.WriteString(w, proof)
	})
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	check(err)
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(10 * time.Minute), IPAddresses: []net.IP{net.ParseIP(invite.Desktop)}, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	invite.Certificate, err = x509.CreateCertificate(rand.Reader, cert, cert, pub, priv)
	check(err)
	leaf := tls.Certificate{Certificate: [][]byte{invite.Certificate}, PrivateKey: priv}
	if g.WorkbenchTLS != "" {
		leaf, err = tls.LoadX509KeyPair(filepath.Join(g.WorkbenchTLS, "cert.pem"), filepath.Join(g.WorkbenchTLS, "key.pem"))
		check(err)
		invite.Certificate = leaf.Certificate[0]
		invite.Workbench = true
	}
	ln, err := desktop.Listen("tcp", ":443")
	check(err)
	api := http.NewServeMux()
	var peer key.NodePublic
	api.HandleFunc("GET /session", func(w http.ResponseWriter, r *http.Request) {
		who, e := client.WhoIs(r.Context(), r.RemoteAddr)
		if e != nil || who.Node == nil || who.Node.Hostinfo.Hostname() != "sim-one-android" || !same(r, proof) {
			w.WriteHeader(403)
			return
		}
		mu.Lock()
		if peer.IsZero() {
			peer = who.Node.Key
		}
		bound := peer == who.Node.Key
		mu.Unlock()
		if !bound {
			w.WriteHeader(403)
			return
		}
		if invite.Workbench {
			io.WriteString(w, pilot.WorkbenchHost)
			return
		}
		req, _ := http.NewRequestWithContext(r.Context(), "GET", fmt.Sprintf("http://127.0.0.1:%d/api/shared/sessions", g.Port), nil)
		req.Header.Set("Authorization", "Bearer "+g.Token)
		res, e := pilot.Client().Do(req)
		if e != nil {
			w.WriteHeader(502)
			return
		}
		defer res.Body.Close()
		fmt.Fprintln(os.Stderr, "shared sessions status", res.StatusCode)
		if res.StatusCode == 404 {
			w.WriteHeader(403)
			fmt.Println("grant-denied-404")
			return
		}
		var data struct {
			Sessions    []struct{ ID string }
			Permissions []string
		}
		if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&data) != nil || len(data.Sessions) != 1 || data.Sessions[0].ID != g.Session || len(data.Permissions) != 0 {
			w.WriteHeader(502)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		io.WriteString(w, g.Session)
		fmt.Println("session-read")
	})
	if invite.Workbench {
		api.Handle("/", workbench(g.Port, func(r *http.Request) bool {
			who, err := client.WhoIs(r.Context(), r.RemoteAddr)
			mu.Lock()
			defer mu.Unlock()
			return err == nil && who.Node != nil && !peer.IsZero() && who.Node.Key == peer
		}))
	}
	srv := &http.Server{Handler: api, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 10 * time.Second}
	defer srv.Close()
	go srv.Serve(tls.NewListener(ln, &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{leaf}}))
	check(json.NewEncoder(os.Stdout).Encode(invite))
	in.Scan()
}

func same(r *http.Request, value string) bool {
	return subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+value)) == 1
}
