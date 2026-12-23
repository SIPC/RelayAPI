package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

type bridge struct {
	transport func(string) (http.RoundTripper, error)
}

func failure(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Relay-Transport-Failure", "1")
	w.WriteHeader(http.StatusBadGateway)
	_, _ = io.WriteString(w, `{"error":{"type":"transport_error","message":"Claude transport unavailable"}}`)
}

func stripHopHeaders(h http.Header) {
	for _, value := range h.Values("Connection") {
		for _, name := range strings.Split(value, ",") {
			h.Del(strings.TrimSpace(name))
		}
	}
	for _, name := range []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "TE", "Trailer", "Transfer-Encoding", "Upgrade"} {
		h.Del(name)
	}
}

func (b bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost || (r.URL.Path != "/v1/messages" && r.URL.Path != "/v1/messages/count_tokens") {
		http.NotFound(w, r)
		return
	}
	if r.ContentLength < 0 {
		http.Error(w, "Content-Length required", http.StatusLengthRequired)
		return
	}
	proxyURL := r.Header.Get("X-Relay-Transport-Proxy")
	tr, err := b.transport(proxyURL)
	if err != nil {
		failure(w)
		return
	}
	up := r.Clone(r.Context())
	up.URL = &url.URL{Scheme: "https", Host: "api.anthropic.com", Path: r.URL.Path, RawQuery: r.URL.RawQuery, ForceQuery: r.URL.ForceQuery}
	up.Host = "api.anthropic.com"
	up.RequestURI = ""
	up.Close = false
	up.TransferEncoding = nil
	up.Trailer = nil
	for name := range up.Header {
		if strings.HasPrefix(strings.ToLower(name), "x-relay-transport-") {
			delete(up.Header, name)
		}
	}
	stripHopHeaders(up.Header)
	up.Header.Del("Host")
	up.Header.Set("Connection", "keep-alive")
	// Suppress net/http's synthesized User-Agent when the application omitted it.
	if _, ok := up.Header["User-Agent"]; !ok {
		up.Header["User-Agent"] = []string{""}
	}
	resp, err := tr.RoundTrip(up) // Exactly one trip; redirects are provider responses.
	if err != nil {
		failure(w)
		return
	}
	defer resp.Body.Close()
	stripHopHeaders(resp.Header)
	resp.Header.Del("X-Relay-Transport-Failure")
	for name, values := range resp.Header {
		w.Header()[name] = values
	}
	w.WriteHeader(resp.StatusCode)
	controller := http.NewResponseController(w)
	_ = controller.Flush()
	buf := make([]byte, 32*1024)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, err := w.Write(buf[:n]); err != nil {
				return
			}
			if err := controller.Flush(); err != nil {
				return
			}
		}
		if readErr != nil {
			if readErr != io.EOF {
				panic(http.ErrAbortHandler)
			}
			return
		}
	}
}

// Never unlink a pre-existing socket or a replacement created by another process.
func listenSocket(path string) (net.Listener, func(), error) {
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, nil, err
	}
	l.SetUnlinkOnClose(false)
	info, err := os.Lstat(path)
	if err != nil {
		_ = l.Close()
		return nil, nil, err
	}
	cleanup := func() {
		_ = l.Close()
		if current, err := os.Lstat(path); err == nil && os.SameFile(info, current) {
			_ = os.Remove(path)
		}
	}
	if err := os.Chmod(path, 0600); err != nil {
		cleanup()
		return nil, nil, err
	}
	return l, cleanup, nil
}

func run(path string) error {
	if path == "" {
		return errors.New("socket required")
	}
	parent := os.Getppid()
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	go watchParent(ctx, parent, cancel)
	listener, cleanup, err := listenSocket(path)
	if err != nil {
		return err
	}
	defer cleanup()
	cache := &transportCache{}
	defer cache.close()
	server := &http.Server{
		Handler:           bridge{transport: func(raw string) (http.RoundTripper, error) { return cache.get(raw) }},
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ReadHeaderTimeout: 10 * time.Second,
		ErrorLog:          log.New(io.Discard, "", 0),
	}
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = server.Close()
		case <-done:
		}
	}()
	fmt.Println("READY")
	err = server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// Node ignores stdin and closes stdout after READY, so monitor parent identity
// rather than either stream. Reparenting after SIGKILL is detected within 1s.
func watchParent(ctx context.Context, parent int, cancel context.CancelFunc) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		if os.Getppid() != parent {
			cancel()
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func main() {
	socket := flag.String("socket", "", "Unix socket path")
	flag.Parse()
	if err := run(*socket); err != nil {
		// Never print potentially credential-bearing transport errors.
		fmt.Fprintln(os.Stderr, "Claude transport failed")
		os.Exit(1)
	}
}
