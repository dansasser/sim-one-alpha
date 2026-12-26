package pilot

import (
	"context"
	"io"
	"net"
	"net/http"
	"time"
)

// The test name is never resolved. Only tsnet dials the invited desktop IP.
const WorkbenchHost = "simone.fixture.ts.net"

type Dial func(context.Context, string, string) (net.Conn, error)

// CONNECT preserves the stock Pi Kit WebView's HTTPS, cookies, POST bodies and streams.
// This is a single, fixed destination. There is no direct, public or DNS fallback.
func WorkbenchTunnel(desktop string, dial Dial) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Host != WorkbenchHost+":443" ||
			r.RequestURI != WorkbenchHost+":443" || r.ContentLength != 0 {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		dst, err := dial(ctx, "tcp", net.JoinHostPort(desktop, "443"))
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		defer dst.Close()
		client, buffered, err := http.NewResponseController(w).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		if _, err := io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			return
		}
		done := make(chan struct{}, 2)
		go func() { io.Copy(dst, buffered); done <- struct{}{} }()
		go func() { io.Copy(client, dst); done <- struct{}{} }()
		<-done
	})
}
