// Package registry owns the user-editable list of scrape targets. Because that
// list is edited at runtime rather than fixed at deploy time, every target is
// treated as untrusted input and re-validated on every add, edit and scrape.
package registry

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

const (
	MinPort           = 1
	MaxPort           = 65535
	MaxNameLength     = 64
	MaxHostLength     = 253
	MaxPathLength     = 256
	MaxGroupLength    = 64
	DefaultMetricsPat = "/metrics"
)

var (
	hostnamePattern    = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$`)
	metricsPathPattern = regexp.MustCompile(`^/[A-Za-z0-9._~/-]*$`)
	namePattern        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 ._-]*$`)
)

var (
	// reservedNetworks can never hold a tarpit: "this network", which some
	// kernels deliver to the local host, and the IETF protocol assignments.
	reservedNetworks = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("192.0.0.0/24"),
	}

	// metadataServices are cloud metadata endpoints outside the link-local
	// range, which is blocked whole: Alibaba Cloud's sits in shared address
	// space and AWS's IPv6 endpoint in a unique-local range.
	metadataServices = []netip.Prefix{
		netip.MustParsePrefix("100.100.100.200/32"),
		netip.MustParsePrefix("fd00:ec2::254/128"),
	}

	// internalNetworks are non-public ranges IsPrivate does not cover: shared
	// address space, used by carrier NAT and by overlays such as Tailscale, and
	// the benchmarking range. Like the private ranges, they are refused only
	// when SCRAPE_BLOCK_PRIVATE is on.
	internalNetworks = []netip.Prefix{
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("198.18.0.0/15"),
	}

	// nat64Prefix is where NAT64 gateways map the IPv4 internet into IPv6; the
	// last 32 bits of an address in it are the IPv4 host the gateway reaches.
	// ponytail: only this well-known prefix is decoded. A network-specific NAT64
	// prefix looks like any other IPv6 address; add a setting naming it if a
	// deployment ever relies on one.
	nat64Prefix = netip.MustParsePrefix("64:ff9b::/96")
)

// ValidationError carries a message written for the person typing into the form.
type ValidationError struct {
	Field   string
	Message string
}

func (e *ValidationError) Error() string {
	return e.Message
}

func invalid(field, format string, args ...any) *ValidationError {
	return &ValidationError{Field: field, Message: fmt.Sprintf(format, args...)}
}

type Validator struct {
	allowlist    []*net.IPNet
	blockPrivate bool
	resolver     *net.Resolver
}

func NewValidator(allowlist []*net.IPNet, blockPrivate bool) *Validator {
	return &Validator{
		allowlist:    allowlist,
		blockPrivate: blockPrivate,
		resolver:     net.DefaultResolver,
	}
}

// MachineInput is what the API accepts for a scrape target.
type MachineInput struct {
	Name        string
	Host        string
	Port        int
	MetricsPath string
	GroupLabel  string
	Enabled     bool
	Colour      string
}

// PaletteSize is how many colours a machine can be given. The slots are named
// s-1 .. s-16 and are defined once in web/app.css, with a value per theme, so a
// stored colour stays legible in both. This is why the colour is a slot rather
// than a hex value: a hex chosen against the dark background can be unreadable
// on the light one, and nothing would stop it colliding with the amber that
// means "trapped" or the red that means "down".
const PaletteSize = 16

// ValidColour reports whether a colour is one this app can actually draw. Empty
// is valid and means "choose one for me".
func ValidColour(colour string) bool {
	if colour == "" {
		return true
	}
	rest, found := strings.CutPrefix(colour, "s-")
	if !found {
		return false
	}
	slot, err := strconv.Atoi(rest)
	return err == nil && slot >= 1 && slot <= PaletteSize
}

// Normalize trims the input and fills defaults before validation.
func (input *MachineInput) Normalize() {
	input.Name = strings.TrimSpace(input.Name)
	input.Colour = strings.TrimSpace(input.Colour)
	input.Host = strings.TrimSpace(strings.Trim(strings.TrimSpace(input.Host), "[]"))
	input.GroupLabel = strings.TrimSpace(input.GroupLabel)
	input.MetricsPath = strings.TrimSpace(input.MetricsPath)
	if input.MetricsPath == "" {
		input.MetricsPath = DefaultMetricsPat
	}
	if !strings.HasPrefix(input.MetricsPath, "/") {
		input.MetricsPath = "/" + input.MetricsPath
	}
}

// ValidateSyntax checks the shape of the input without touching the network:
// the label fields and, through ValidateTarget, where the scraper would connect.
// Resolving that address is a separate step, run only when an edit moves it.
func (v *Validator) ValidateSyntax(input MachineInput) error {
	if input.Name == "" {
		return invalid("name", "give the machine a name")
	}
	if len(input.Name) > MaxNameLength {
		return invalid("name", "name must be %d characters or fewer", MaxNameLength)
	}
	if !ValidColour(input.Colour) {
		return invalid("colour", "pick one of the colours offered")
	}
	if !namePattern.MatchString(input.Name) {
		return invalid("name", "name may use letters, numbers, spaces, dots, dashes and underscores")
	}
	if len(input.GroupLabel) > MaxGroupLength {
		return invalid("group_label", "group must be %d characters or fewer", MaxGroupLength)
	}
	return v.ValidateTarget(input)
}

// ValidateTarget checks only where the scraper would connect. The connection
// test uses this on its own, because a target is worth testing before the
// record around it has been named.
func (v *Validator) ValidateTarget(input MachineInput) error {
	if input.Host == "" {
		return invalid("host", "give the host or IP address of the endlessh-go instance")
	}
	if len(input.Host) > MaxHostLength {
		return invalid("host", "host must be %d characters or fewer", MaxHostLength)
	}
	if _, err := netip.ParseAddr(input.Host); err != nil && !hostnamePattern.MatchString(input.Host) {
		return invalid("host", "%q is not a valid hostname or IP address", input.Host)
	}
	if input.Port < MinPort || input.Port > MaxPort {
		return invalid("port", "port must be between %d and %d", MinPort, MaxPort)
	}
	if len(input.MetricsPath) > MaxPathLength {
		return invalid("metrics_path", "metrics path must be %d characters or fewer", MaxPathLength)
	}
	if !metricsPathPattern.MatchString(input.MetricsPath) {
		return invalid("metrics_path", "metrics path may only contain letters, numbers and ._~-/ characters")
	}
	if strings.Contains(input.MetricsPath, "..") {
		return invalid("metrics_path", "metrics path may not contain ..")
	}
	return nil
}

// ResolveTarget resolves the host and returns the first address the scraper is
// allowed to dial. The scraper then dials that exact address, so a DNS answer
// that changes after validation cannot redirect the request somewhere else.
func (v *Validator) ResolveTarget(ctx context.Context, host string) (netip.Addr, error) {
	if literal, err := netip.ParseAddr(host); err == nil {
		if blockErr := v.CheckAddress(literal); blockErr != nil {
			return netip.Addr{}, blockErr
		}
		return literal.Unmap(), nil
	}

	addresses, err := v.resolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return netip.Addr{}, invalid("host", "could not resolve %q: %v", host, err)
	}
	if len(addresses) == 0 {
		return netip.Addr{}, invalid("host", "%q did not resolve to any address", host)
	}

	var firstBlocked error
	for _, address := range addresses {
		unmapped := address.Unmap()
		if blockErr := v.CheckAddress(unmapped); blockErr != nil {
			if firstBlocked == nil {
				firstBlocked = blockErr
			}
			continue
		}
		return unmapped, nil
	}
	return netip.Addr{}, firstBlocked
}

// CheckAddress applies the block list. The allowlist wins, so an operator can
// deliberately monitor a tarpit on localhost or a metadata-adjacent range.
func (v *Validator) CheckAddress(address netip.Addr) error {
	destination := address.Unmap()
	if v.isAllowlisted(destination) {
		return nil
	}
	// A NAT64 address is a route to the IPv4 host inside it, so that host is
	// what the rules judge. The allowlist is not asked again: it names hosts
	// this machine reaches directly, and 127.0.0.1 through a gateway is the
	// gateway's own loopback.
	if nat64Prefix.Contains(destination) {
		destination = nat64Destination(destination)
	}
	if !destination.IsValid() || destination.IsUnspecified() || containsAddress(reservedNetworks, destination) {
		return invalid("host", "%s is not a routable address", address)
	}
	if destination.IsLoopback() {
		return invalid("host", "%s is a loopback address, which is blocked; add it to SCRAPE_ALLOWLIST_CIDRS to monitor a tarpit on this host", address)
	}
	if destination.IsLinkLocalUnicast() || destination.IsLinkLocalMulticast() {
		return invalid("host", "%s is a link-local address, which is blocked because it covers the cloud metadata service", address)
	}
	if containsAddress(metadataServices, destination) {
		return invalid("host", "%s is a cloud metadata service address, which is blocked", address)
	}
	if destination.IsInterfaceLocalMulticast() || destination.IsMulticast() {
		return invalid("host", "%s is a multicast address, which cannot serve metrics", address)
	}
	if v.blockPrivate && (destination.IsPrivate() || containsAddress(internalNetworks, destination)) {
		return invalid("host", "%s is a private address and SCRAPE_BLOCK_PRIVATE is on", address)
	}
	return nil
}

func nat64Destination(address netip.Addr) netip.Addr {
	octets := address.As16()
	return netip.AddrFrom4([4]byte(octets[12:]))
}

func containsAddress(networks []netip.Prefix, address netip.Addr) bool {
	for _, network := range networks {
		if network.Contains(address) {
			return true
		}
	}
	return false
}

func (v *Validator) isAllowlisted(address netip.Addr) bool {
	if len(v.allowlist) == 0 {
		return false
	}
	candidate := net.IP(address.AsSlice())
	for _, network := range v.allowlist {
		if network.Contains(candidate) {
			return true
		}
	}
	return false
}
