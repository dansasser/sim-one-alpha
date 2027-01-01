// Package pilot implements only the isolated emulator transport experiment.
package pilot

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

type Invitation struct {
	Control     int
	Relay       int
	Code        string
	Certificate []byte
	Desktop     string
	Workbench   bool `json:",omitempty"`
}

func (i Invitation) Origin() string { return "http://127.0.0.1:" + strconv.Itoa(i.Control) }

func Client() *http.Client {
	return &http.Client{Timeout: 8 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// Use an explicit loopback coordinator, no saved account and no external keys.
func (i Invitation) Start(ctx context.Context, dir, name string, approve func(string) bool) (*tsnet.Server, error) {
	if i.Control < 1 || i.Control > 65535 {
		return nil, errors.New("invalid port")
	}
	node := &tsnet.Server{Hostname: name, Dir: dir, Ephemeral: true, ControlURL: i.Origin(), UserLogf: logger.Discard, Logf: logger.Discard}
	local, err := node.LocalClient()
	if err != nil {
		return nil, errors.New("start")
	}
	for {
		s, err := local.StatusWithoutPeers(ctx)
		if err != nil || ctx.Err() != nil {
			node.Close()
			return nil, errors.New("registration timeout")
		}
		if s.AuthURL != "" {
			if !approve(s.AuthURL) {
				node.Close()
				return nil, errors.New("enrollment refused")
			}
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if _, err = node.Up(ctx); err != nil {
		node.Close()
		return nil, errors.New("connect")
	}
	return node, nil
}
