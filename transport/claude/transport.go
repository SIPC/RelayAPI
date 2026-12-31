package main

import (
	"container/list"
	"context"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	tls "github.com/refraction-networking/utls"
	"golang.org/x/net/proxy"
	"relay/claude/httpwire"
)

// CPA's inference defaults: no idle connection reuse, but native keep-alive
// header semantics, 32 TLS sessions per proxy and 64 cached proxy transports.
const transportCapacity = 64

type requestContextKey struct{}
type claudeTransport struct{ *http.Transport }

func (t *claudeTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	// net/http detaches cancellation from dial contexts for pooled connection
	// reuse. These connections are not pooled: retain request cancellation during
	// SOCKS negotiation and TLS handshake as well as while reading the response.
	ctx := context.WithValue(r.Context(), requestContextKey{}, r.Context())
	return t.Transport.RoundTrip(r.WithContext(ctx))
}

func newTransport(dialer proxy.ContextDialer, roots *x509.CertPool) *claudeTransport {
	sessions := tls.NewLRUClientSessionCache(32)
	return &claudeTransport{&http.Transport{
		ForceAttemptHTTP2:   false,
		MaxIdleConnsPerHost: -1,
		DisableCompression:  true, // Never synthesize gzip or decompress a provider response.
		DialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if requestContext, ok := ctx.Value(requestContextKey{}).(context.Context); ok {
				ctx = requestContext
			}
			conn, err := dialer.DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			if tcp, ok := conn.(*net.TCPConn); ok {
				_ = tcp.SetKeepAlive(true)
				_ = tcp.SetKeepAlivePeriod(30 * time.Second)
			}
			host, _, err := net.SplitHostPort(addr)
			if err != nil {
				_ = conn.Close()
				return nil, err
			}
			tc := tls.UClient(conn, &tls.Config{
				ServerName: host, RootCAs: roots, ClientSessionCache: sessions,
				OmitEmptyPsk: true, PreferSkipResumptionOnNilExtension: true,
			}, tls.HelloCustom)
			if err = tc.ApplyPreset(claudeHello()); err == nil {
				err = tc.HandshakeContext(ctx)
			}
			if err != nil {
				_ = tc.Close()
				return nil, err
			}
			return httpwire.NewOrderedRequestConn(tc, func(_, target string) []string {
				if strings.HasPrefix(target, "/v1/messages/count_tokens") {
					return countTokensOrder
				}
				return messagesOrder
			}), nil
		},
	}}
}

// Both SOCKS schemes use proxy-side name resolution, as CPA's proxy.FromURL does.
// Invalid settings fail closed, never falling back to a direct connection.
func proxyDialer(raw string) (proxy.ContextDialer, error) {
	if raw == "" {
		return proxy.Direct, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil {
		return nil, errors.New("invalid proxy")
	}
	if (u.Scheme != "socks5" && u.Scheme != "socks5h") || u.Hostname() == "" ||
		u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		return nil, errors.New("invalid proxy")
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return nil, errors.New("invalid proxy")
		}
	}
	d, err := proxy.FromURL(u, proxy.Direct)
	if err != nil {
		return nil, errors.New("invalid proxy")
	}
	cd, ok := d.(proxy.ContextDialer)
	if !ok {
		return nil, errors.New("proxy lacks cancellation")
	}
	return socksDialer{cd}, nil
}

type socksDialer struct{ proxy.ContextDialer }

func (d socksDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	// Only SOCKS negotiation can be repeated, before TLS or HTTP owns the socket.
	conn, err := d.ContextDialer.DialContext(ctx, network, addr)
	if err != nil && ctx.Err() == nil && (errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EPIPE) ||
		errors.Is(err, syscall.ETIMEDOUT) || errors.Is(err, syscall.EHOSTUNREACH) || errors.Is(err, syscall.ENETUNREACH)) {
		return d.ContextDialer.DialContext(ctx, network, addr)
	}
	return conn, err
}

type cachedTransport struct {
	key       string
	transport *claudeTransport
}
type transportCache struct {
	mu      sync.Mutex
	entries map[string]*list.Element
	lru     list.List
}

func (c *transportCache) get(key string) (*claudeTransport, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.entries[key]; e != nil {
		c.lru.MoveToFront(e)
		return e.Value.(cachedTransport).transport, nil
	}
	d, err := proxyDialer(key)
	if err != nil {
		return nil, err
	}
	t := newTransport(d, nil)
	if c.entries == nil {
		c.entries = make(map[string]*list.Element)
	}
	c.entries[key] = c.lru.PushFront(cachedTransport{key, t})
	if c.lru.Len() > transportCapacity {
		e := c.lru.Back()
		entry := e.Value.(cachedTransport)
		delete(c.entries, entry.key)
		c.lru.Remove(e)
		entry.transport.CloseIdleConnections()
	}
	return t, nil
}

func (c *transportCache) close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, e := range c.entries {
		e.Value.(cachedTransport).transport.CloseIdleConnections()
	}
	c.entries = nil
	c.lru.Init()
}
