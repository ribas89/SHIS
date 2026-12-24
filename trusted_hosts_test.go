package main

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"testing"
)

func TestTrustedHostMatching(t *testing.T) {
	hosts, err := parseTrustedHosts(" Example.COM., media.home.arpa, 192.168.1.12, fd00::1, example.com ")
	if err != nil || len(hosts) != 4 {
		t.Fatalf("hosts=%v err=%v", hosts, err)
	}
	for _, host := range []string{"example.com", "IMG.Example.COM.", "a.b.example.com", "media.home.arpa", "a.media.home.arpa", "192.168.1.12", "fd00::1"} {
		if !hosts.matches(host) {
			t.Errorf("expected match: %s", host)
		}
	}
	for _, host := range []string{"notexample.com", "example.com.evil.test", "home.arpa", "192.168.1.13", "a.192.168.1.12", "fd00::2"} {
		if hosts.matches(host) {
			t.Errorf("unexpected match: %s", host)
		}
	}
	for _, raw := range []string{"*", "*.example.com", "https://example.com", "example.com/path", "example.com:443", "example..com", "example.com,", "fe80::1%eth0"} {
		if _, err := parseTrustedHosts(raw); err == nil {
			t.Errorf("accepted invalid entry %q", raw)
		}
	}
	if hosts, err := parseTrustedHosts("  "); err != nil || len(hosts) != 0 {
		t.Fatalf("empty policy=%v, %v", hosts, err)
	}
}

func TestTrustedHostPrivateAddressPolicy(t *testing.T) {
	hosts, _ := parseTrustedHosts("example.com")
	for _, ip := range []string{"10.0.0.1", "172.16.0.1", "192.168.1.1", "fd00::1", "::ffff:192.168.1.1"} {
		if !hosts.allowsIP("a.example.com", net.ParseIP(ip)) || hosts.allowsIP("notexample.com", net.ParseIP(ip)) {
			t.Errorf("unexpected private address policy: %s", ip)
		}
	}
	for _, ip := range []string{"127.0.0.1", "::1", "169.254.169.254", "fe80::1", "0.0.0.0", "100.64.0.1", "192.0.2.1", "224.0.0.1"} {
		if hosts.allowsIP("a.example.com", net.ParseIP(ip)) {
			t.Errorf("allowed prohibited IP: %s", ip)
		}
	}
	if !hosts.allowsIP("other.test", net.ParseIP("8.8.8.8")) {
		t.Fatal("public address blocked")
	}
}

func TestTrustedHostURLAndRedirectPolicy(t *testing.T) {
	hosts, _ := parseTrustedHosts("192.168.1.12,127.0.0.1,169.254.169.254")
	ctx := context.Background()
	for _, tc := range []struct {
		raw     string
		allowed bool
	}{
		{"http://192.168.1.12/image.png", true},
		{"https://192.168.1.12/image.png", true},
		{"http://192.168.1.13/image.png", false},
		{"http://127.0.0.1/image.png", false},
		{"http://169.254.169.254/image.png", false},
		{"http://192.168.1.12:8080/image.png", false},
		{"http://user@192.168.1.12/image.png", false},
		{"ftp://192.168.1.12/image.png", false},
	} {
		target, _ := url.Parse(tc.raw)
		if err := hosts.validateRemoteURL(ctx, target); (err == nil) != tc.allowed {
			t.Errorf("URL %s: %v", tc.raw, err)
		}
		req, _ := http.NewRequest("GET", tc.raw, nil)
		if err := newSafeMediaClient(hosts).CheckRedirect(req, nil); (err == nil) != tc.allowed {
			t.Errorf("redirect %s: %v", tc.raw, err)
		}
	}
	// Connection-time checks must not allow a rejected destination to be dialed.
	for _, address := range []string{"192.168.1.13:80", "127.0.0.1:80", "169.254.169.254:80", "192.168.1.12:8080"} {
		if c, err := hosts.safeMediaDialContext(ctx, "tcp", address); err == nil {
			c.Close()
			t.Errorf("unexpected connection: %s", address)
		}
	}
}
