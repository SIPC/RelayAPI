package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	gotls "crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	tls "github.com/refraction-networking/utls"
)

type dialFunc func(context.Context, string, string) (net.Conn, error)

func (f dialFunc) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return f(ctx, network, addr)
}

type tripFunc func(*http.Request) (*http.Response, error)

func (f tripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func testCertificate(t *testing.T) (gotls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "api.anthropic.com"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), DNSNames: []string{"api.anthropic.com"},
		KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	return gotls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, roots
}

func localUpstream(t *testing.T, handler http.Handler) (*claudeTransport, *httptest.Server) {
	t.Helper()
	cert, roots := testCertificate(t)
	s := httptest.NewUnstartedServer(handler)
	s.TLS = &gotls.Config{Certificates: []gotls.Certificate{cert}, NextProtos: []string{"http/1.1"}}
	s.StartTLS()
	t.Cleanup(s.Close)
	dial := dialFunc(func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != "api.anthropic.com:443" {
			return nil, fmt.Errorf("unexpected target")
		}
		return (&net.Dialer{}).DialContext(ctx, network, s.Listener.Addr().String())
	})
	tr := newTransport(dial, roots)
	t.Cleanup(tr.CloseIdleConnections)
	return tr, s
}

// Fixture values are CPA's native 2.1.351/Bun 1.5.0 capture, not generated
// from this implementation. Randoms, session IDs and public key bytes are ignored.
func TestClientHelloMatchesCPAFixture(t *testing.T) {
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	tr := newTransport(dialFunc(func(context.Context, string, string) (net.Conn, error) { return client, nil }), nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "POST", "https://api.anthropic.com/v1/messages", strings.NewReader("{}"))
	done := make(chan error, 1)
	go func() { _, err := tr.RoundTrip(req); done <- err }()
	_ = server.SetReadDeadline(time.Now().Add(5 * time.Second))
	header := make([]byte, 5)
	if _, err := io.ReadFull(server, header); err != nil {
		t.Fatal(err)
	}
	record := make([]byte, int(binary.BigEndian.Uint16(header[3:])))
	if _, err := io.ReadFull(server, record); err != nil {
		t.Fatal(err)
	}
	if len(record)-4 != 1505 {
		t.Fatalf("hello length %d", len(record)-4)
	}
	record = append(header, record...)
	spec, err := (&tls.Fingerprinter{}).FingerprintClientHello(record)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(spec.CipherSuites, []uint16{4865, 4866, 4867, 49195, 49199, 49196, 49200, 52393, 52392, 49161, 49171, 49162, 49172, 156, 157, 47, 53}) {
		t.Fatalf("ciphers: %v", spec.CipherSuites)
	}
	var ids []uint16
	var lengths [][2]int
	body := record[9:]
	offset := 34
	offset += 1 + int(body[offset])
	offset += 2 + int(binary.BigEndian.Uint16(body[offset:offset+2]))
	offset += 1 + int(body[offset])
	extLength := int(binary.BigEndian.Uint16(body[offset : offset+2]))
	offset += 2
	end := offset + extLength
	if end != len(body) {
		t.Fatal("invalid extension block")
	}
	for offset+4 <= end {
		id := binary.BigEndian.Uint16(body[offset : offset+2])
		n := int(binary.BigEndian.Uint16(body[offset+2 : offset+4]))
		ids = append(ids, id)
		lengths = append(lengths, [2]int{int(id), n})
		offset += 4 + n
	}
	if offset != end {
		t.Fatal("misaligned extensions")
	}
	for _, ext := range spec.Extensions {
		switch e := ext.(type) {
		case *tls.ALPNExtension:
			if !reflect.DeepEqual(e.AlpnProtocols, []string{"http/1.1"}) {
				t.Fatal(e)
			}
		case *tls.SupportedCurvesExtension:
			if !reflect.DeepEqual(e.Curves, []tls.CurveID{4588, 29, 23, 24}) {
				t.Fatal(e)
			}
		case *tls.SignatureAlgorithmsExtension:
			if !reflect.DeepEqual(e.SupportedSignatureAlgorithms, []tls.SignatureScheme{2309, 2310, 2308, 1027, 2052, 1025, 1283, 2053, 1281, 2054, 1537, 2055, 1539, 513}) {
				t.Fatal(e)
			}
		case *tls.SupportedVersionsExtension:
			if !reflect.DeepEqual(e.Versions, []uint16{772, 771}) {
				t.Fatal(e)
			}
		case *tls.KeyShareExtension:
			if len(e.KeyShares) != 2 || e.KeyShares[0].Group != 4588 || e.KeyShares[1].Group != 29 {
				t.Fatal(e)
			}
		}
	}
	if !reflect.DeepEqual(ids, []uint16{0, 23, 65281, 10, 11, 35, 16, 5, 13, 18, 51, 45, 43}) {
		t.Fatalf("extensions %v", ids)
	}
	if !reflect.DeepEqual(lengths, [][2]int{{0, 22}, {23, 0}, {65281, 1}, {10, 10}, {11, 2}, {35, 0}, {16, 11}, {5, 5}, {13, 30}, {18, 0}, {51, 1258}, {45, 2}, {43, 5}}) {
		t.Fatalf("lengths %v", lengths)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("handshake did not cancel")
	}
	_ = server.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := server.Read(make([]byte, 1)); err != io.EOF {
		t.Fatalf("canceled handshake connection not closed: %v", err)
	}
}

func TestDialCancellationStopsDialer(t *testing.T) {
	started := make(chan struct{})
	stopped := make(chan struct{})
	tr := newTransport(dialFunc(func(ctx context.Context, _, _ string) (net.Conn, error) {
		close(started)
		<-ctx.Done()
		close(stopped)
		return nil, ctx.Err()
	}), nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r, _ := http.NewRequestWithContext(ctx, "POST", "https://api.anthropic.com/v1/messages", strings.NewReader("{}"))
	done := make(chan error, 1)
	go func() { _, err := tr.RoundTrip(r); done <- err }()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("dial not started")
	}
	cancel()
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("dial not canceled")
	}
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("request not canceled")
	}
}

func TestWireOrderBodyAndResumption(t *testing.T) {
	cert, roots := testCertificate(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	type capture struct {
		header  string
		body    string
		resumed bool
		err     error
	}
	captures := make(chan capture, 2)
	config := &gotls.Config{Certificates: []gotls.Certificate{cert}, NextProtos: []string{"http/1.1"}}
	go func() {
		for i := 0; i < 2; i++ {
			conn, err := listener.Accept()
			if err != nil {
				captures <- capture{err: err}
				return
			}
			_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
			tc := gotls.Server(conn, config)
			if err := tc.Handshake(); err != nil {
				captures <- capture{err: err}
				_ = conn.Close()
				return
			}
			reader := bufio.NewReader(tc)
			var raw strings.Builder
			for {
				line, err := reader.ReadString('\n')
				if err != nil {
					captures <- capture{err: err}
					_ = conn.Close()
					return
				}
				raw.WriteString(line)
				if line == "\r\n" {
					break
				}
			}
			r, err := http.ReadRequest(bufio.NewReader(io.MultiReader(strings.NewReader(raw.String()), reader)))
			if err != nil {
				captures <- capture{err: err}
				_ = conn.Close()
				return
			}
			body, err := io.ReadAll(r.Body)
			captures <- capture{raw.String(), string(body), tc.ConnectionState().DidResume, err}
			_, _ = io.WriteString(tc, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
			_ = tc.Close()
		}
	}()
	tr := newTransport(dialFunc(func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, listener.Addr().String())
	}), roots)
	for i, path := range []string{"/v1/messages?beta=true", "/v1/messages/count_tokens?beta=true"} {
		order := messagesOrder
		if i == 1 {
			order = countTokensOrder
		}
		body := "{ \"model\":\"relay-unified\",\"messages\":[] }\n"
		req, _ := http.NewRequest("POST", "https://api.anthropic.com"+path, strings.NewReader(body))
		for _, name := range order {
			if name != "Host" && name != "Content-Length" {
				req.Header.Set(name, "application-value")
			}
		}
		resp, err := tr.RoundTrip(req)
		if err != nil {
			t.Fatal(err)
		}
		_, err = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		got := <-captures
		if got.err != nil {
			t.Fatal(got.err)
		}
		if got.body != body {
			t.Fatalf("body changed: %q", got.body)
		}
		lines := strings.Split(strings.TrimSuffix(got.header, "\r\n\r\n"), "\r\n")
		if lines[0] != "POST "+path+" HTTP/1.1" {
			t.Fatal(lines[0])
		}
		var names []string
		for _, line := range lines[1:] {
			names = append(names, strings.SplitN(line, ":", 2)[0])
		}
		if !reflect.DeepEqual(names, order) {
			t.Fatalf("headers %v; want %v", names, order)
		}
		if got.resumed != (i == 1) {
			t.Fatalf("request %d resumed=%v", i, got.resumed)
		}
	}
}

func TestCertificateVerificationDefault(t *testing.T) {
	_, s := localUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("untrusted request reached handler") }))
	tr := newTransport(dialFunc(func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, s.Listener.Addr().String())
	}), nil)
	req, _ := http.NewRequest("POST", "https://api.anthropic.com/v1/messages", strings.NewReader("{}"))
	resp, err := tr.RoundTrip(req)
	if resp != nil {
		resp.Body.Close()
	}
	if err == nil {
		t.Fatal("untrusted certificate accepted")
	}
	var unknown x509.UnknownAuthorityError
	if !errors.As(err, &unknown) {
		t.Fatalf("expected unknown CA, got %v", err)
	}
}

func TestBridgeCompressedResponseAndHeaders(t *testing.T) {
	var compressed bytes.Buffer
	gz := gzip.NewWriter(&compressed)
	_, _ = gz.Write([]byte("provider error body"))
	_ = gz.Close()
	tr, _ := localUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "api.anthropic.com" || r.URL.RequestURI() != "/v1/messages?beta=true&z=%2F" {
			t.Errorf("target %s %s", r.Host, r.URL)
		}
		for name := range r.Header {
			if strings.HasPrefix(strings.ToLower(name), "x-relay-transport-") {
				t.Errorf("leaked %s", name)
			}
		}
		if r.Header.Get("Authorization") != "Bearer test" || r.Header.Get("User-Agent") != "relay-unified" {
			t.Error("application headers changed")
		}
		body, _ := io.ReadAll(r.Body)
		if string(body) != "{ \"x\":1 }" {
			t.Error("body changed")
		}
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("X-Provider", "kept")
		w.WriteHeader(429)
		_, _ = w.Write(compressed.Bytes())
	}))
	b := bridge{transport: func(raw string) (http.RoundTripper, error) {
		if raw != "socks5h://user:p%40ss@localhost:1080" {
			t.Error("proxy changed")
		}
		return tr, nil
	}}
	r := httptest.NewRequest("POST", "http://untrusted/v1/messages?beta=true&z=%2F", strings.NewReader("{ \"x\":1 }"))
	r.Header.Set("Authorization", "Bearer test")
	r.Header.Set("User-Agent", "relay-unified")
	r.Header.Set("X-Relay-Transport-Proxy", "socks5h://user:p%40ss@localhost:1080")
	r.Header.Set("X-Relay-Transport-Host", "evil.invalid")
	w := httptest.NewRecorder()
	b.ServeHTTP(w, r)
	if w.Code != 429 || w.Header().Get("Content-Encoding") != "gzip" || w.Header().Get("X-Provider") != "kept" || w.Header().Get("X-Relay-Transport-Failure") != "" || !bytes.Equal(w.Body.Bytes(), compressed.Bytes()) {
		t.Fatalf("response %d %v %q", w.Code, w.Header(), w.Body.Bytes())
	}
}

func TestBridgeStreamingCancellation(t *testing.T) {
	canceled := make(chan struct{})
	tr, _ := localUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: first\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(canceled)
	}))
	s := httptest.NewServer(bridge{transport: func(string) (http.RoundTripper, error) { return tr, nil }})
	defer s.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	r, _ := http.NewRequestWithContext(ctx, "POST", s.URL+"/v1/messages", strings.NewReader("{}"))
	resp, err := s.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	buf := make([]byte, len("data: first\n\n"))
	if _, err = io.ReadFull(resp.Body, buf); err != nil {
		t.Fatal(err)
	}
	if string(buf) != "data: first\n\n" {
		t.Fatal(string(buf))
	}
	cancel()
	select {
	case <-canceled:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream stream not canceled")
	}
}

func TestBridgeErrorsAndSingleTrip(t *testing.T) {
	for _, status := range []int{302, 400, 500} {
		n := 0
		b := bridge{transport: func(string) (http.RoundTripper, error) {
			return tripFunc(func(r *http.Request) (*http.Response, error) {
				n++
				return &http.Response{StatusCode: status, Header: http.Header{"Location": []string{"https://evil.invalid"}}, Body: io.NopCloser(strings.NewReader("provider"))}, nil
			}), nil
		}}
		w := httptest.NewRecorder()
		b.ServeHTTP(w, httptest.NewRequest("POST", "/v1/messages", strings.NewReader("{}")))
		if n != 1 || w.Code != status || w.Body.String() != "provider" || w.Header().Get("X-Relay-Transport-Failure") != "" {
			t.Fatal(w)
		}
	}
	b := bridge{transport: func(string) (http.RoundTripper, error) {
		return tripFunc(func(*http.Request) (*http.Response, error) {
			return nil, errors.New("socks5://secret:password@host provider-body")
		}), nil
	}}
	w := httptest.NewRecorder()
	b.ServeHTTP(w, httptest.NewRequest("POST", "/v1/messages", strings.NewReader("{}")))
	if w.Code != 502 || w.Header().Get("X-Relay-Transport-Failure") != "1" || strings.Contains(w.Body.String(), "secret") || strings.Contains(w.Body.String(), "provider-body") {
		t.Fatal(w)
	}
	for _, target := range []string{"/", "/v1/messages/other", "/v1/messages/count_tokens/other"} {
		w := httptest.NewRecorder()
		b.ServeHTTP(w, httptest.NewRequest("POST", target, strings.NewReader("{}")))
		if w.Code != 404 {
			t.Fatal(w.Code)
		}
	}
}

func TestCacheAndProxyValidation(t *testing.T) {
	c := &transportCache{}
	defer c.close()
	a, err := c.get("")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := c.get("")
	if a != b {
		t.Fatal("not reused")
	}
	for i := 0; i < 65; i++ {
		if _, err := c.get(fmt.Sprintf("socks5h://localhost:%d", 1000+i)); err != nil {
			t.Fatal(err)
		}
	}
	if len(c.entries) != 64 || c.entries[""] != nil {
		t.Fatal("cache unbounded or not LRU")
	}
	for _, raw := range []string{"http://localhost:8080", "https://localhost", "direct", "socks5://", "socks5://localhost:0", "socks5://localhost:65536", "socks5://localhost/path", "socks5://u:%zz@host"} {
		if _, err := c.get(raw); err == nil {
			t.Fatalf("accepted %s", raw)
		}
	}
}

func TestSocketOwnershipAndParentWatch(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bridge.sock")
	l, cleanup, err := listenSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("socket mode %v %v", info, err)
	}
	if _, _, err := listenSocket(path); err == nil {
		t.Fatal("replaced live socket")
	}
	_ = l.Close()
	cleanup()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("socket not removed")
	}
	l, cleanup, err = listenSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(path)
	if err := os.WriteFile(path, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	cleanup()
	if data, err := os.ReadFile(path); err != nil || string(data) != "replacement" {
		t.Fatal("removed replacement")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go watchParent(ctx, os.Getppid()+100000, cancel)
	select {
	case <-ctx.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("parent loss not detected")
	}
}
