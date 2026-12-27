package api

import (
	"context"
	"errors"
	"net/http"
	"reflect"
	"slices"
	"strconv"
	"sync"
	"time"

	"endlessh-dashboard/internal/store"
)

// One cache per server. Only immutable store rows are shared, after the
// caller has authenticated. Never retain requests, sessions or encoded responses.
const (
	maxReadAge     = 30 * time.Second
	maxReadEntries = 64
	maxReadBytes   = 4 << 20
	maxReadFlights = 16
	maxScopeBytes  = 16 << 10

	registryRead = "registry"
	countryRead  = "countries"
	pointRead    = "points"
)

type readKey struct {
	kind     string
	scope    string
	span     store.TimeRange
	observed bool
	revision uint64
}

type readValue struct {
	at        time.Time
	machines  []store.Machine
	countries []store.CountryTotal
	points    []store.GeoPoint
	truncated bool
}

// Charge backing arrays at capacity, strings by length and the optional
// registry timestamps. Map/runtime overhead is separately bounded by count.
func (v readValue) size(key readKey) int {
	n := len(key.scope) + int(reflect.TypeFor[readKey]().Size()+reflect.TypeFor[readEntry]().Size())
	n += cap(v.machines) * int(reflect.TypeFor[store.Machine]().Size())
	n += cap(v.countries) * int(reflect.TypeFor[store.CountryTotal]().Size())
	n += cap(v.points) * int(reflect.TypeFor[store.GeoPoint]().Size())
	for _, m := range v.machines {
		n += len(m.Name) + len(m.Host) + len(m.MetricsPath) + len(m.GroupLabel) + len(m.LastError) + len(m.Colour) + 3*int(reflect.TypeFor[time.Time]().Size())
	}
	for _, row := range v.countries {
		n += len(row.CountryKey) + len(row.CountryCode) + len(row.Country)
	}
	// Truncated maps can keep the 501st row alive in the backing array.
	for _, row := range v.points[:cap(v.points)] {
		n += len(row.CountryKey) + len(row.CountryCode) + len(row.Country)
	}
	return n
}

type readEntry struct {
	value readValue
	size  int
}

type readFlight struct {
	start time.Time
	done  chan struct{}
	value readValue
	err   error
}

type readCache struct {
	mu      sync.Mutex
	entries map[readKey]readEntry
	bytes   int
	flights map[readKey]*readFlight
}

func newReadCache() *readCache {
	return &readCache{entries: make(map[readKey]readEntry), flights: make(map[readKey]*readFlight)}
}

// Keep the oldest read time through every hit. A slow query spends its own
// reuse budget. Never hold the mutex across SQL or wait for unrelated keys.
func (c *readCache) get(ctx context.Context, key readKey, revision func() uint64, load func() (readValue, error)) (readValue, string, error) {
	for {
		if err := ctx.Err(); err != nil {
			return readValue{}, "", err
		}
		if c == nil || len(key.scope) > maxScopeBytes {
			return uncachedRead(load)
		}
		c.mu.Lock()
		key.revision = revision()
		now := time.Now()
		if e, ok := c.entries[key]; ok && now.Sub(e.value.at) < maxReadAge {
			c.mu.Unlock()
			return e.value, "hit", nil
		}
		f := c.flights[key]
		if f != nil && now.Sub(f.start) < maxReadAge {
			c.mu.Unlock()
			select {
			case <-ctx.Done():
				return readValue{}, "", ctx.Err()
			case <-f.done:
				// A departing leader must not cancel other viewers' reads.
				if errors.Is(f.err, context.Canceled) || errors.Is(f.err, context.DeadlineExceeded) {
					continue
				}
				if f.err == nil && time.Since(f.start) >= maxReadAge {
					continue
				}
				return f.value, "shared", f.err
			}
		}
		if f != nil || len(c.flights) >= maxReadFlights {
			c.mu.Unlock()
			return uncachedRead(load)
		}
		f = &readFlight{start: now, done: make(chan struct{}), err: errors.New("read interrupted")}
		c.flights[key] = f
		c.mu.Unlock()

		// Also release waiters if the handler unwinds through panic recovery.
		defer func() {
			c.mu.Lock()
			delete(c.flights, key)
			close(f.done)
			c.mu.Unlock()
		}()
		f.value, f.err = load()
		f.value.at = now
		if f.err == nil {
			size := f.value.size(key)
			c.mu.Lock()
			if size <= maxReadBytes && revision() == key.revision && time.Since(now) < maxReadAge {
				c.put(key, readEntry{f.value, size})
			}
			c.mu.Unlock()
		}
		return f.value, "miss", f.err
	}
}

func uncachedRead(load func() (readValue, error)) (readValue, string, error) {
	start := time.Now()
	v, err := load()
	v.at = start
	return v, "bypass", err
}

// Called with mu held. Discard obsolete revisions on insertion, then evict
// oldest first. The scan is bounded even for many distinct custom ranges.
func (c *readCache) put(key readKey, entry readEntry) {
	for k, e := range c.entries {
		sameSource := (k.kind == registryRead) == (key.kind == registryRead)
		if k == key || (sameSource && k.revision != key.revision) || time.Since(e.value.at) >= maxReadAge {
			c.bytes -= e.size
			delete(c.entries, k)
		}
	}
	for len(c.entries) >= maxReadEntries || c.bytes+entry.size > maxReadBytes {
		var oldest readKey
		var at time.Time
		for k, e := range c.entries {
			if at.IsZero() || e.value.at.Before(at) {
				oldest, at = k, e.value.at
			}
		}
		c.bytes -= c.entries[oldest].size
		delete(c.entries, oldest)
	}
	c.entries[key] = entry
	c.bytes += entry.size
}

func (s *Server) listMachines(ctx context.Context) ([]store.Machine, error) {
	v, _, err := s.reads.get(ctx, readKey{kind: registryRead}, s.store.RegistryRevision, func() (readValue, error) {
		rows, err := s.registry.List(ctx)
		return readValue{machines: rows}, err
	})
	return v.machines, err
}

func (s *Server) readGeography(w http.ResponseWriter, r *http.Request, machines []store.Machine, span store.TimeRange, kind string, observed bool) (readValue, error) {
	// resolveMachines has already applied defaults and removed duplicates and
	// unknown IDs. The store uses minute boundaries, not the raw as_of string.
	ids := machineIDs(machines)
	slices.Sort(ids)
	var scope []byte
	for _, id := range ids {
		scope = append(strconv.AppendInt(scope, id, 10), ',')
		if len(scope) > maxScopeBytes {
			break // the full ID list still goes to SQL on bypass
		}
	}
	key := readKey{kind: kind, scope: string(scope), span: span, observed: observed}
	v, state, err := s.reads.get(r.Context(), key, s.store.GeographyRevision, func() (readValue, error) {
		if kind == pointRead {
			points, truncated, err := s.store.GeoPointsWithTruncation(r.Context(), ids, span.From, span.To)
			return readValue{points: points, truncated: truncated}, err
		}
		rows, err := s.store.CountryTotalsInRange(r.Context(), ids, span, observed)
		return readValue{countries: rows}, err
	})
	if err == nil {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Geo-Read-At", v.at.UTC().Format(time.RFC3339Nano))
		w.Header().Set("X-Geo-Cache", state)
	}
	return v, err
}
