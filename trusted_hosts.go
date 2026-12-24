package main

import (
	"fmt"
	"net"
	"net/netip"
	"strings"
)

// trustedHosts is an immutable startup policy for private-network media imports.
type trustedHosts []string

func normalizeMediaHost(host string) string {
	host = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if ip, err := netip.ParseAddr(host); err == nil && ip.Zone() == "" {
		return ip.Unmap().String()
	}
	return host
}

func parseTrustedHosts(raw string) (trustedHosts, error) {
	hosts := make(trustedHosts, 0)
	if strings.TrimSpace(raw) == "" {
		return hosts, nil
	}
	seen := make(map[string]bool)
	for _, entry := range strings.Split(raw, ",") {
		host := normalizeMediaHost(entry)
		if !validTrustedHost(host) {
			return nil, fmt.Errorf("TRUSTED_HOSTS: invalid hostname %q (use comma-separated hostnames or IP literals)", entry)
		}
		if !seen[host] {
			hosts = append(hosts, host)
			seen[host] = true
		}
	}
	return hosts, nil
}

func validTrustedHost(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.Zone() == ""
	}
	if len(host) == 0 || len(host) > 253 {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, c := range label {
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
				return false
			}
		}
	}
	return true
}

func (hosts trustedHosts) matches(host string) bool {
	host = normalizeMediaHost(host)
	for _, trusted := range hosts {
		if host == trusted {
			return true
		}
		if net.ParseIP(host) == nil && net.ParseIP(trusted) == nil && strings.HasSuffix(host, "."+trusted) {
			return true
		}
	}
	return false
}

func (hosts trustedHosts) allowsIP(host string, ip net.IP) bool {
	if isPublicIP(ip) {
		return true
	}
	if !hosts.matches(host) {
		return false
	}
	address, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	// Do not exempt localhost, cloud metadata/link-local, or other reserved ranges.
	return address.Unmap().IsPrivate()
}
