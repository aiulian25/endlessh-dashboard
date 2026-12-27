package api

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"endlessh-dashboard/internal/store"
)

func unchanged() uint64 { return 0 }

func (c *readCache) usage() (entries, bytes, flights int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries), c.bytes, len(c.flights)
}

func TestReadCacheExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cache := newReadCache()
		key := readKey{kind: pointRead}
		load := func() (readValue, error) {
			time.Sleep(time.Second)
			return readValue{}, nil
		}
		start := time.Now()
		check := func(state string, at time.Time) {
			t.Helper()
			v, status, err := cache.get(t.Context(), key, unchanged, load)
			if err != nil || status != state || !v.at.Equal(at) {
				t.Fatalf("got %s at %s, %v, want %s at %s", status, v.at, err, state, at)
			}
		}
		check("miss", start)
		time.Sleep(29*time.Second - time.Nanosecond)
		check("hit", start)
		time.Sleep(time.Nanosecond)
		check("miss", time.Now()) // exactly 30 seconds from query start, despite the hit

		slow := readKey{kind: countryRead}
		go func() {
			cache.get(t.Context(), slow, unchanged, func() (readValue, error) {
				time.Sleep(31 * time.Second)
				return readValue{}, nil
			})
		}()
		synctest.Wait()
		waiting := time.Now()
		v, status, err := cache.get(t.Context(), slow, unchanged, load)
		if err != nil || status != "miss" || v.at.Sub(waiting) != 31*time.Second {
			t.Fatalf("waiter reused a query that exhausted its freshness budget: %s %v %v", status, v.at, err)
		}
	})
}

func TestReadCacheSharesAndRecovers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cache := newReadCache()
		key := readKey{kind: countryRead}
		release := make(chan struct{})
		leader, stop := context.WithCancel(t.Context())
		defer stop()
		go func() {
			_, _, err := cache.get(leader, key, unchanged, func() (readValue, error) {
				<-leader.Done()
				return readValue{}, leader.Err()
			})
			if !errors.Is(err, context.Canceled) {
				t.Errorf("leader: %v", err)
			}
		}()
		synctest.Wait()
		var loads int
		load := func() (readValue, error) {
			loads++
			<-release
			return readValue{countries: []store.CountryTotal{{Country: "Spain"}}}, nil
		}
		waiter, cancel := context.WithCancel(t.Context())
		defer cancel()
		go func() {
			if _, _, err := cache.get(waiter, key, unchanged, load); !errors.Is(err, context.Canceled) {
				t.Errorf("canceled waiter: %v", err)
			}
		}()
		statuses := make(chan string, 20)
		for range cap(statuses) {
			go func() {
				v, status, err := cache.get(t.Context(), key, unchanged, load)
				if err != nil || len(v.countries) != 1 || v.countries[0].Country != "Spain" {
					t.Errorf("healthy viewer: %v %v", v, err)
				}
				statuses <- status
			}()
		}
		synctest.Wait()
		cancel()
		synctest.Wait()
		stop()
		synctest.Wait()
		close(release)
		counts := map[string]int{}
		for range cap(statuses) {
			counts[<-statuses]++
		}
		if loads != 1 || counts["miss"] != 1 || counts["shared"] != 19 {
			t.Fatalf("%d retry queries, outcomes %v", loads, counts)
		}
	})
}

func TestReadCacheLateCompletionAndFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cache := newReadCache()
		key := readKey{kind: pointRead}
		var rev uint64
		version := func() uint64 { return rev }
		failed := errors.New("fixture unavailable")
		if _, _, err := cache.get(t.Context(), key, version, func() (readValue, error) {
			return readValue{}, failed
		}); !errors.Is(err, failed) {
			t.Fatal(err)
		}
		release := make(chan struct{})
		go func() {
			if _, status, err := cache.get(t.Context(), key, version, func() (readValue, error) {
				<-release
				return readValue{}, nil
			}); err != nil || status != "miss" {
				t.Errorf("failed read was reused: %s %v", status, err)
			}
		}()
		synctest.Wait()
		rev++
		for _, want := range []string{"miss", "hit"} {
			v, status, err := cache.get(t.Context(), key, version, func() (readValue, error) {
				return readValue{truncated: true}, nil
			})
			if err != nil || !v.truncated || status != want {
				t.Fatalf("old read interfered with new revision: %v %s %v", v, status, err)
			}
			if want == "miss" {
				close(release)
				synctest.Wait()
			}
		}
	})
}

func TestReadCacheBounds(t *testing.T) {
	cache := newReadCache()
	read := func(scope string, size int) string {
		t.Helper()
		v, status, err := cache.get(t.Context(), readKey{kind: countryRead, scope: scope}, unchanged, func() (readValue, error) {
			return readValue{countries: []store.CountryTotal{{Country: strings.Repeat("a", size)}}}, nil
		})
		if err != nil || len(v.countries) != 1 || len(v.countries[0].Country) != size {
			t.Fatalf("response lost on %s: %v", status, err)
		}
		return status
	}
	if read(strings.Repeat("1", maxScopeBytes+1), 1) != "bypass" {
		t.Fatal("unbounded scope retained")
	}
	read("large", maxReadBytes+1)
	cache.get(t.Context(), readKey{kind: pointRead}, unchanged, func() (readValue, error) {
		points := []store.GeoPoint{{}, {Country: strings.Repeat("b", maxReadBytes)}}
		return readValue{points: points[:1], truncated: true}, nil
	})
	if n, size, flights := cache.usage(); n != 0 || size != 0 || flights != 0 {
		t.Fatalf("oversize reads retained %d rows / %d bytes / %d pending", n, size, flights)
	}
	for i := range 2 * maxReadEntries {
		read(strconv.Itoa(i), 10)
	}
	if n, _, _ := cache.usage(); n != maxReadEntries {
		t.Fatalf("entry cap: %d", n)
	}
	for i := range 6 {
		read("large"+strconv.Itoa(i), 1<<20)
	}
	if n, size, _ := cache.usage(); n != 3 || size > maxReadBytes || size < 3<<20 {
		t.Fatalf("byte cap: %d entries, %d bytes", n, size)
	}

	synctest.Test(t, func(t *testing.T) {
		other := newReadCache()
		release := make(chan struct{})
		var wg sync.WaitGroup
		for i := range maxReadFlights {
			wg.Go(func() {
				other.get(t.Context(), readKey{scope: strconv.Itoa(i)}, unchanged, func() (readValue, error) {
					<-release
					return readValue{}, nil
				})
			})
		}
		synctest.Wait()
		_, status, err := other.get(t.Context(), readKey{scope: "overflow"}, unchanged, func() (readValue, error) {
			return readValue{}, nil
		})
		close(release)
		wg.Wait()
		if _, _, flights := other.usage(); flights != 0 || status != "bypass" || err != nil {
			t.Fatalf("overflow read: %s %v, flights left %d", status, err, flights)
		}
	})
}
