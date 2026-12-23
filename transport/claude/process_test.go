package main

import (
	"bufio"
	"context"
	gotls "crypto/tls"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A local SOCKS5 protocol peer, forwarding only the fixed Anthropic authority to
// the local TLS fixture. It requires authentication to exercise URL decoding.
func localSOCKS(t *testing.T, upstream string) (string, <-chan string) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	targets := make(chan string, 16)
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(10 * time.Second))
				r := bufio.NewReader(c)
				version, err := r.ReadByte()
				if err != nil || version != 5 {
					return
				}
				n, err := r.ReadByte()
				if err != nil {
					return
				}
				methods := make([]byte, int(n))
				if _, err = io.ReadFull(r, methods); err != nil {
					return
				}
				if _, err = c.Write([]byte{5, 2}); err != nil {
					return
				}
				version, err = r.ReadByte()
				if err != nil || version != 1 {
					return
				}
				n, err = r.ReadByte()
				if err != nil {
					return
				}
				user := make([]byte, int(n))
				if _, err = io.ReadFull(r, user); err != nil {
					return
				}
				n, err = r.ReadByte()
				if err != nil {
					return
				}
				password := make([]byte, int(n))
				if _, err = io.ReadFull(r, password); err != nil {
					return
				}
				if string(user) != "relay-user" || string(password) != "p@ss:word" {
					_, _ = c.Write([]byte{1, 1})
					return
				}
				if _, err = c.Write([]byte{1, 0}); err != nil {
					return
				}
				header := make([]byte, 4)
				if _, err = io.ReadFull(r, header); err != nil {
					return
				}
				if header[0] != 5 || header[1] != 1 || header[3] != 3 {
					return
				}
				n, err = r.ReadByte()
				if err != nil {
					return
				}
				host := make([]byte, int(n))
				if _, err = io.ReadFull(r, host); err != nil {
					return
				}
				port := make([]byte, 2)
				if _, err = io.ReadFull(r, port); err != nil {
					return
				}
				target := fmt.Sprintf("%s:%d", host, binary.BigEndian.Uint16(port))
				targets <- target
				if target != "api.anthropic.com:443" {
					return
				}
				u, err := net.Dial("tcp", upstream)
				if err != nil {
					return
				}
				defer u.Close()
				if _, err = c.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 0}); err != nil {
					return
				}
				_ = c.SetDeadline(time.Time{})
				done := make(chan struct{})
				go func() { _, _ = io.Copy(u, r); _ = u.Close(); close(done) }()
				_, _ = io.Copy(c, u)
				_ = c.Close()
				<-done
			}(conn)
		}
	}()
	return "relay-user:p%40ss%3Aword@" + l.Addr().String(), targets
}

func TestSOCKSProxyTraversal(t *testing.T) {
	cert, roots := testCertificate(t)
	s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "ok") }))
	s.TLS = &gotls.Config{Certificates: []gotls.Certificate{cert}}
	s.StartTLS()
	defer s.Close()
	addr, targets := localSOCKS(t, s.Listener.Addr().String())
	for _, scheme := range []string{"socks5", "socks5h"} {
		d, err := proxyDialer(scheme + "://" + addr)
		if err != nil {
			t.Fatal(err)
		}
		tr := newTransport(d, roots)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		r, _ := http.NewRequestWithContext(ctx, "POST", "https://api.anthropic.com/v1/messages", strings.NewReader("{}"))
		resp, err := tr.RoundTrip(r)
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		data, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		cancel()
		tr.CloseIdleConnections()
		if err != nil || string(data) != "ok" {
			t.Fatalf("response %q %v", data, err)
		}
		if got := <-targets; got != "api.anthropic.com:443" {
			t.Fatal(got)
		}
	}
}

// This test-only parent process reproduces Node's ignored stdin/stderr and
// closed stdout after READY. The outer test SIGKILLs it to check orphan cleanup.
func TestHelperParentProcess(t *testing.T) {
	if os.Getenv("RELAY_TEST_PARENT") != "1" {
		return
	}
	cmd := exec.Command(os.Getenv("RELAY_TEST_BINARY"), "--socket", os.Getenv("RELAY_TEST_SOCKET"))
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		os.Exit(2)
	}
	if err = cmd.Start(); err != nil {
		os.Exit(3)
	}
	line, err := bufio.NewReader(stdout).ReadString('\n')
	_ = stdout.Close()
	if err != nil || line != "READY\n" {
		os.Exit(4)
	}
	fmt.Printf("%d\n", cmd.Process.Pid)
	_ = cmd.Wait()
	os.Exit(0)
}

func waitSocketRemoved(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Lstat(path); os.IsNotExist(err) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("helper did not remove socket within 5s")
}

func TestExecutableLifecycle(t *testing.T) {
	// Build only this independent helper, never the application's other code.
	binary := filepath.Join(t.TempDir(), "claude-helper")
	build := exec.Command(filepath.Join(runtime.GOROOT(), "bin", "go"), "build", "-o", binary, ".")
	if data, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v %s", err, data)
	}
	cert, _ := testCertificate(t)
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Certificate[0]}), 0600); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"SIGTERM", "SIGINT", "parent-SIGKILL"} {
		t.Run(mode, func(t *testing.T) {
			canceled := make(chan struct{})
			s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				for name := range r.Header {
					if strings.HasPrefix(strings.ToLower(name), "x-relay-transport-") {
						t.Errorf("internal header leaked")
					}
				}
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: ready\n\n")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				close(canceled)
			}))
			s.TLS = &gotls.Config{Certificates: []gotls.Certificate{cert}}
			s.StartTLS()
			defer s.Close()
			proxyAddr, targets := localSOCKS(t, s.Listener.Addr().String())
			path := filepath.Join(t.TempDir(), "relay.sock")
			var cmd *exec.Cmd
			if mode == "parent-SIGKILL" {
				exe, err := os.Executable()
				if err != nil {
					t.Fatal(err)
				}
				cmd = exec.Command(exe, "-test.run=^TestHelperParentProcess$")
				cmd.Env = append(os.Environ(), "RELAY_TEST_PARENT=1", "RELAY_TEST_BINARY="+binary, "RELAY_TEST_SOCKET="+path, "SSL_CERT_FILE="+ca)
			} else {
				cmd = exec.Command(binary, "--socket", path)
				cmd.Env = append(os.Environ(), "SSL_CERT_FILE="+ca)
			}
			stdout, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err = cmd.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = cmd.Process.Kill() })
			line, err := bufio.NewReader(stdout).ReadString('\n')
			_ = stdout.Close()
			if err != nil {
				t.Fatal(err)
			}
			if mode != "parent-SIGKILL" && line != "READY\n" {
				t.Fatalf("stdout %q", line)
			}
			if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0600 {
				t.Fatalf("socket mode %v %v", info, err)
			}
			tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", path)
			}}
			defer tr.CloseIdleConnections()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			r, _ := http.NewRequestWithContext(ctx, "POST", "http://unix/v1/messages", strings.NewReader("{}"))
			r.Header.Set("X-Relay-Transport-Proxy", "socks5h://"+proxyAddr)
			resp, err := (&http.Client{Transport: tr}).Do(r)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			data := make([]byte, len("data: ready\n\n"))
			if _, err = io.ReadFull(resp.Body, data); err != nil {
				t.Fatal(err)
			}
			if string(data) != "data: ready\n\n" {
				t.Fatalf("SSE %q", data)
			}
			if got := <-targets; got != "api.anthropic.com:443" {
				t.Fatal(got)
			}
			switch mode {
			case "SIGTERM":
				err = cmd.Process.Signal(syscall.SIGTERM)
			case "SIGINT":
				err = cmd.Process.Signal(syscall.SIGINT)
			default:
				err = cmd.Process.Kill()
			}
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- cmd.Wait() }()
			select {
			case err = <-done:
				if mode != "parent-SIGKILL" && err != nil {
					t.Fatal(err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("shutdown hung on SSE")
			}
			waitSocketRemoved(t, path)
			select {
			case <-canceled:
			case <-time.After(3 * time.Second):
				t.Fatal("shutdown did not cancel upstream")
			}
		})
	}
}
