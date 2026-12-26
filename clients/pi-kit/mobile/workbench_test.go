package pilot

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWorkbenchTunnelOnlyDialsInvitedDesktop(t *testing.T) {
	dials := 0
	handler := WorkbenchTunnel("100.64.0.3", func(_ context.Context, network, addr string) (net.Conn, error) {
		dials++
		if network != "tcp" || addr != "100.64.0.3:443" {
			t.Fatal("unexpected target")
		}
		return nil, errors.New("isolated")
	})
	for _, test := range []struct {
		method, target string
		want           int
	}{
		{"GET", "/", 403}, {"CONNECT", "127.0.0.1:443", 403},
		{"CONNECT", "another.fixture.ts.net:443", 403}, {"CONNECT", WorkbenchHost + ":80", 403},
		{"CONNECT", WorkbenchHost + ":443", 502},
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(test.method, test.target, nil)
		handler.ServeHTTP(w, r)
		if w.Code != test.want {
			t.Fatalf("status %d for %s", w.Code, test.target)
		}
	}
	if dials != 1 {
		t.Fatal("unexpected dial count")
	}
}

func TestWorkbenchRejectsSpoofedAuthority(t *testing.T) {
	handler := WorkbenchTunnel("100.64.0.3", func(_ context.Context, _, _ string) (net.Conn, error) {
		t.Fatal("unapproved connection")
		return nil, nil
	})
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodConnect, "wrong.test:443", nil)
	r.Host = WorkbenchHost + ":443"
	handler.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("spoofed authority")
	}
}
