<img src="assets/logo.png" alt="" width="96" align="left" hspace="12" vspace="4">

# endlessh-dashboard

A single-container, self-hosted dashboard for [endlessh-go](https://github.com/shizunge/endlessh-go)
SSH tarpits. It polls the Prometheus `/metrics` endpoint of every machine you register, keeps its
own history in SQLite, and serves an embedded web UI showing sampled connection time, recently active IPs, junk
bytes sent, and per-machine/IP rows across all your machines. Theme defaults to **System**,
following the operating system preference; dark is the stylesheet fallback. There is no individual
attacker detail page.

<br clear="left">

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Platforms: linux/amd64, linux/arm64](https://img.shields.io/badge/platforms-linux%2Famd64%20%7C%20linux%2Farm64-informational)

![The overview page: headline counters, a stacked activity chart, the country breakdown and a world map of attacker origins](docs/screenshots/overview.png)


## What it is

- One statically linked Go binary in one container: API, scraper, datastore, and UI together.
- Its own history in `/data/endlessh.db`, so totals survive tarpit restarts and counter resets.
- Multi-machine: register as many tarpits as you run, view one or several at once.
- Authenticated by default. No outbound traffic except the scrapes to the machines you registered,
  with one exception you have to switch on yourself: online GeoIP lookups, which send attacker
  addresses to the configured provider (ip-api.com over plain HTTP by default). Off unless you set `GEOIP_ONLINE=true`.

## What it is not

- **Not a Prometheus or Grafana replacement, and not a dependency on either.** You do not need to
  run Prometheus, an exporter, or Grafana. This app scrapes the endlessh-go `/metrics` endpoints
  directly. If you already run Prometheus + Grafana, keep them — this is for people who do not want
  a monitoring stack just to watch a tarpit.
- **Not a modification of endlessh-go.** Upstream is treated strictly as a black-box metrics source.
  Nothing is installed on the monitored hosts beyond the flags described below.
- **Not a threat-intelligence product.** It shows only what the six endlessh-go metrics contain.
  There is no reputation lookup, no log ingestion, no remote blocklist.
- **Not a phone-home app — with one opt-in exception, named.** No telemetry, no analytics, no update
  check, no CDN assets, no fonts or scripts fetched at runtime, and no map tiles. By default the only
  addresses this container talks to are the tarpits you registered. The exception is
  `GEOIP_ONLINE=true`: switch it on and unplaced attacker addresses are sent, one per request, to
  the configured provider (ip-api.com over plain HTTP by default). That discloses attacker addresses to that destination, and it never happens unless you ask for it. See
  [Where attacker geography comes from](#where-attacker-geography-comes-from).

## Quick start

The example below uses a published image reference. Verify that your chosen reference exists and
contains your architecture using the manifest command in [Supported platforms](#supported-platforms).
If it does not, use [Building from source](#building-from-source). This checkout does not establish
the availability or compiler provenance of a remotely published tag.

**1. Make a directory and drop in two files.**

```bash
mkdir -p endlessh-dashboard && cd endlessh-dashboard
```

**2. `docker-compose.yml`** — copy this as-is:

```yaml
services:
  dashboard:
    image: ghcr.io/aiulian25/endlessh-dashboard:latest
    container_name: endlessh-dashboard
    restart: unless-stopped
    stop_grace_period: 20s
    env_file: .env
    ports:
      # Plain HTTP on the Docker host. Use HTTPS for remote access.
      - "127.0.0.1:18222:18222"
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    volumes:
      # The only writable path: endlessh.db and backups/ live here.
      - endlessh-data:/data
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=32m
    healthcheck:
      test: ["CMD", "/usr/local/bin/endlessh-dashboard", "-healthcheck"]
      interval: 30s
      timeout: 5s
      start_period: 10s
      retries: 3

volumes:
  endlessh-data:
```

A named volume is used rather than a bind mount, so there is no `chown` step and nothing to get
wrong about permissions — the container runs as uid 65532 and Docker sets the volume up for it. If
you would rather use a host directory, replace the volume with `- ./data:/data` and run
`sudo chown 65532:65532 data` first.

**3. `.env`** — the minimum is one line, but this is the useful starting set:

```ini
# Required on first start. You are forced to change it at first login, after
# which this value is dead and can be deleted.
ADMIN_PASSWORD=change-me-on-first-login

ADMIN_USERNAME=admin
LISTEN_ADDR=:18222
DATA_DIR=/data

# How often each registered tarpit is polled, and how long history is kept.
SCRAPE_INTERVAL=15s
SCRAPE_TIMEOUT=5s
RETENTION_DAYS=365

# Session cookie Secure flag: auto | on | off. auto sets it whenever the request
# arrived over TLS directly, or through a peer in TRUSTED_PROXY_CIDRS that
# overwrites X-Forwarded-Proto with a single https value.
SECURE_COOKIES=auto
TRUSTED_PROXY_CIDRS=

# Log out and ask for the password again this long after signing in.
SESSION_LIFETIME=12h

# Nightly backups into /data/backups, and how many to keep.
BACKUP_DAILY=false
BACKUP_KEEP_LAST=7

# Geography. Both of these are off by default; the second one is the only
# setting in this app that sends anything to a third party.
GEOIP_MMDB_PATH=
GEOIP_ONLINE=false
```

Every variable, with its default and what it does, is in the
[Configuration](#configuration) table below and in
[`.env.example`](.env.example).

**4. Start it and open the UI.**

```bash
docker compose up -d
```

```bash
curl -fsS http://127.0.0.1:18222/healthz   # -> ok
```

On the Docker host, open `http://127.0.0.1:18222`. From another machine, even on your LAN,
[set up HTTPS](#reaching-it-from-another-machine) **before the first login**. The dashboard
itself serves plain HTTP, so a direct network connection would expose passwords and cookies.

Log in with `ADMIN_USERNAME` / `ADMIN_PASSWORD`. The first login forces a password change; the seed
password stops working immediately afterwards, so you can leave it in `.env` or remove it — either
way it is no longer a valid credential. A fresh install shows an empty state prompting you to add
your first machine.

Password changes save the new credential and revoke every existing session in one database
transaction, including the browser making the change. If revocation fails, the password and
sessions remain unchanged. A concurrent login verified against the old credential cannot
create a valid session after rotation; overlapping password changes require fresh verification
if another change wins first. Password hashing runs before the write transaction. This uses
the existing salted credential as a version check, so no schema migration or upgrade sign-out
is required. Backups and full-database restores retain their existing account/session semantics.

Sign-in throttling keeps at most **4,096 records per process**, including pending requests,
keyed by username and the client address selected by the existing trusted-proxy rules, with
IPv6 clients grouped by their /64. Only one request per key is admitted at a time; overlapping
requests receive HTTP 429 before password verification. Five failed attempts in 15 minutes
lock that key for 15 minutes. One client address may hold at most **16** records, so a client
cycling through usernames receives HTTP 429 once its share is used and cannot fill the table
against everybody else; filling it takes at least 256 different addresses.
Active lockouts and unexpired failure history are never evicted to admit a different key.
At capacity, new keys receive HTTP 429 until expired records can be reclaimed or a record
is freed; existing unlocked keys can still sign in. This favors preserving lockouts over
admitting new clients during saturation, so even a valid user on a new key may need to retry.
Users behind the same reported proxy/client address also share its 16-record limit, and users
sharing both an account and that address share the per-key limit. `TRUSTED_PROXY_CIDRS`
behavior is unchanged. Successful login clears its
history; cancellation, internal errors and a busy hashing queue release the reservation
without adding a failed attempt. Password hashing remains limited to two concurrent operations.

**Upgrading an existing installation?** Pulling an image leaves your local port mappings in
place. If you use a LAN address today, set up the HTTPS proxy before switching. Replace the
old mapping with `"127.0.0.1:18222:18222"` for a host proxy or remove it for a container proxy
as described below. Remove extra port mappings from any override files. Run these commands
in the same Compose project to apply the change and reuse the existing data volume.

```bash
docker compose pull && docker compose up -d
```

## Reaching it from another machine

Use an [HTTPS reverse proxy](#tls-and-reverse-proxies) for remote access. Choose the upstream
based on where your proxy runs.

- **On the Docker host**, point the proxy at `127.0.0.1:18222`. Compose and `make docker-run`
  publish only on that address. Keep `LISTEN_ADDR=:18222` inside the container so Docker can
  reach it. Local processes can also reach the published port.
- **In another container on the same host**, remove the dashboard's entire `ports:` section.
  Connect the proxy and dashboard to a dedicated Docker network and use `dashboard:18222`.
  Any container on that network can reach the HTTP listener. Keep untrusted containers off
  all dashboard networks and preserve outbound access to your metrics endpoints.

**Verify the deployment before signing in remotely.**

1. Review all published ports in `docker compose ps dashboard`. For a host proxy, the only
   mapping should be `127.0.0.1:18222->18222/tcp`. For a container proxy, verify that the
   dashboard has no published ports.
2. Check host and network firewall rules, Docker forwarding and direct routes, including IPv6.
   From an authorised remote client, confirm that TCP port 18222 is unreachable on the host
   and any routable container addresses. Docker can [bypass ufw filtering](https://docs.docker.com/engine/network/packet-filtering-firewalls/#docker-and-ufw).
   [Docker Engine versions before 28.0.0](https://docs.docker.com/engine/network/port-publishing/)
   can also expose localhost ports to other machines on the same network segment.
3. Open the proxy's HTTPS URL with a valid certificate. Check that plain HTTP is refused
   or redirected at the proxy without forwarding requests to the dashboard. Always start
   login over HTTPS. After signing in, confirm the session cookie has the `Secure` flag
   in the browser's developer tools.

### If the page loads but signing in does nothing

Check that you used the HTTPS URL and that the browser accepted the session cookie. For
`SECURE_COOKIES=auto`, check the proxy's address and forwarded scheme as described below.
Keep `Secure` enabled for remote use.

## Supported platforms

| | |
| --- | --- |
| **Source build targets** | Linux `amd64` and `arm64`; `GOARCH` selects the target. Verify a published image manifest separately rather than assuming both entries exist. |
| **Docker tooling** | Docker Engine plus the `docker compose` plugin. Compose is a separate prerequisite; no minimum Engine release or complete version matrix is certified here. |
| **Compose file** | No `version:` key — that has been obsolete since Compose v2 and current versions warn about it. |
| **Hardware sizing** | No Raspberry Pi, NAS or fleet-capacity guarantee. Measure your retained rows, scrape workload, authentication and backup operations on the intended host. |
| **Not built for** | 32-bit ARM (`armv7`, e.g. Pi Zero/1/2 or a 32-bit Pi OS install) and 32-bit x86. A 64-bit OS is required even on 64-bit hardware. |

Check what your machine will pull:

```bash
docker manifest inspect ghcr.io/aiulian25/endlessh-dashboard:latest
```

## What it costs to run

No current container-wide idle/loaded/peak memory, CPU, binary-size or OCI-image-size measurement
is claimed here. The retained-row and scraper experiments in [Resource measurements](#resource-measurements)
name their fixtures and commands; they do not establish a universal deployment budget.

| Resource | Contract and sizing considerations |
| --- | --- |
| **Image and binary** | One static binary with embedded assets, packaged on distroless. Executable bytes, compressed registry layers and unpacked local-image bytes are different measurements. CI's image-size threshold is a build gate, not a measured release size. |
| **Memory** | New password hashes use 64 MiB of Argon2 working memory each ([parameters](internal/auth/password.go)); the authentication service admits two concurrent hashes ([limit](internal/auth/service.go)), allowing roughly 128 MiB of workspace for two current-format hashes alone. Add Go/runtime, SQLite, scraper/parser, query and backup/restore memory. Idle RSS is not a peak or a memory-limit recommendation. |
| **CPU** | Work depends on scrape bytes/series, cadence and concurrency, retained history and queries, password hashing, enrichment and backup/restore. No fixed idle or polling CPU percentage is established. |
| **Disk** | Include tables and indexes, retained attacker/IP-port baselines, coverage, SQLite pages/freelist, WAL/SHM, backups and temporary verification/restore copies. Retention is not a fixed database-size cap and freed pages need not shrink files immediately. |
| **Network** | Registered-machine HTTP scrapes at the nominal `SCRAPE_INTERVAL`, with backoff and worker pressure. Optional configured online enrichment adds lookup requests; it is off by default. |

For arithmetic only, an **illustrative, unmeasured** 30 bytes per machine per minute would total
`30 × 60 × 24 × 365 = 15,768,000` bytes per year (15.768 decimal MB, about 15.04 MiB), before
indexes, WAL, backups or any other data. It is neither a measured row cost nor a storage forecast.
Continuously exposed IP/port baselines and preserved legacy archives can outlive the rollup window.
Backup creation needs a snapshot plus a verifier copy before rotation; restore needs candidate and
rollback headroom as described in [Backups and restore](#backups-and-restore).

For new footprint evidence, record the source revision, compiler/build flags, architecture, image
digest, host/storage, machines/IP-port series, payload sizes, retention and operations. Distinguish
idle, sustained scrape/query load, concurrent authentication and backup/restore peaks; record
process RSS and any container-memory measurement separately. `go version -m` plus `wc -c` identify
a specific executable; `docker image inspect --format '{{.Size}}' IMAGE` reports local image size,
not compressed registry transfer bytes. Report compressed layer sizes separately for the chosen
platform manifest. The existing benchmark commands below provide disposable workloads for future
measurements; no new loaded/peak or compressed-image result is implied by this guidance.

## TLS and reverse proxies

The dashboard serves HTTP. Terminate TLS at a reverse proxy and keep the upstream connection
on the host or an isolated Docker network. For HTTPS-only access, set `SECURE_COOKIES=on`
in `.env`. This forces the cookie flag but does not encrypt traffic or enable TLS.

Session cookies are always issued with `HttpOnly` and `SameSite=Strict`. The `Secure` flag follows
`SECURE_COOKIES`, which defaults to `auto`: the flag is set when the request arrived over TLS —
directly, or when the immediate socket peer is in `TRUSTED_PROXY_CIDRS` and supplies one
`X-Forwarded-Proto: https` value. Untrusted forwarded headers do not affect cookies or HSTS.
Local loopback access works with the defaults. Reserve `SECURE_COOKIES=off` for local testing.

**Proxy trust.** Leave `TRUSTED_PROXY_CIDRS` empty unless you can identify the immediate proxy
peer as seen by the dashboard. A host proxy may appear as the Docker bridge gateway. If other
untrusted clients can arrive from that address, leave it untrusted and use `SECURE_COOKIES=on`
for HTTPS. Clients behind an untrusted proxy share a login throttle. To enable per-client
throttling and automatic HTTPS detection, trust only the verified proxy IP (`/32` for IPv4 or
`/128` for IPv6) and ensure it supplies the actual client address in the last `X-Forwarded-For`
entry. Avoid trusting an entire shared subnet.

The immediate trusted proxy must **overwrite** `X-Forwarded-Proto` with exactly one `http` or
`https` value reflecting the external connection. Case and surrounding whitespace are normalized;
duplicate header fields, comma-separated lists and other values are ignored. Only this single-hop
scheme assertion is supported: a multi-proxy deployment must normalize it at the final trusted hop.
`Forwarded: proto=...` is not used. `X-Forwarded-For` keeps its existing last-entry policy for
client throttling and cannot grant trust to an otherwise untrusted socket peer. Restrict direct
backend access; an asserted scheme does not establish encryption. Explicit `on`/`off` modes take
precedence, including over direct TLS. The same decision controls issued/cleared cookies and HSTS.

The UI uses fragment routes such as `/#/machines`; the fragment is not sent to the server. Serve
the dashboard at the origin root and proxy `/api/` plus the root static assets to the same backend.
No SPA path-rewrite fallback is needed for hash navigation. Hosting below a URL subpath has not
been validated and is not a supported contract here; API requests use `/api/` independently of the
page path, while the index loads its assets relative to the document.

For example, run Caddy on the Docker host with your own hostname. This uses Caddy's
[automatic HTTPS](https://caddyserver.com/docs/automatic-https) and
[default forwarded headers](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults).

```caddyfile
tarpit.example.com {
    reverse_proxy 127.0.0.1:18222
}
```

## Configuration

The application reads its **process environment**. It does not load `.env`, mounted secret files,
or `*_FILE` variables. In the quick start, Compose's `env_file: .env` injects the values; Docker's
`--env-file` is another launcher option. A mounted file alone does nothing. If using a secret manager,
arrange for the launcher to inject the value into the process environment; the distroless image has
no shell for an inline wrapper. Do not put real passwords in examples or commit a populated `.env`.

`make run` inherits exported variables and sets `DATA_DIR=./data`; it does not parse `.env`.
For a local loopback-only development run, supply values explicitly (replace the sample password):

```sh
ADMIN_PASSWORD='replace-with-a-new-random-password' LISTEN_ADDR=127.0.0.1:18222 make run
```

Use `make run LOCAL_DATA_DIR=/path/to/disposable-data` to choose a different local data directory.
The actual defaults and validation rules are listed below.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LISTEN_ADDR` | `:18222` | HTTP listener. Keep `:18222` inside Docker and restrict the host binding with Compose `ports:`. When running the binary directly on the host, use `127.0.0.1:18222` for local access. |
| `LOG_LEVEL` | `info` | How much reaches the container log: `debug`, `info`, `warn` or `error`. `debug` adds one line per HTTP request — method, path, status and duration — which is what to reach for when a reverse proxy or a CSRF header is misbehaving. Only the path is logged, never the query string. Noticeable on a busy dashboard, so turn it on to look at something and off again. |
| `DATA_DIR` | `/data` | Directory for `endlessh.db` and `backups/`. The only path the app writes to. |
| `ADMIN_USERNAME` | `admin` | Seed admin account, created on first start only — changing it later does nothing, since it is read only while the account is being created. At most 64 **bytes** (not characters, so accented or non-Latin names reach the limit sooner); longer is refused at startup. Empty or blank falls back to `admin`. |
| `ADMIN_PASSWORD` | *(required on first start)* | Seed password. Must be changed at first login; ignored once a user row exists. |
| `SECURE_COOKIES` | `auto` | `auto` marks the session cookie `Secure` for direct TLS or one `X-Forwarded-Proto: https` value from a peer in `TRUSTED_PROXY_CIDRS`. `on` forces it, `off` disables it for local plain-HTTP testing only. |
| `TRUSTED_PROXY_CIDRS` | *(empty)* | Comma-separated proxy CIDRs trusted for the client address and HTTPS scheme. Leave empty for direct connections. See [TLS and reverse proxies](#tls-and-reverse-proxies) before trusting a peer. |
| `SESSION_LIFETIME` | `12h` | How long a sign-in stays valid before you are logged out and asked for the password again. The clock starts at sign-in and does not slide with activity. Go duration string with no day unit — write `168h`, not `7d`. Minimum `1m`, maximum `720h`. |
| `SCRAPE_INTERVAL` | `15s` | Nominal start interval per enabled target. Worker pressure and backoff can delay starts. Go duration string. |
| `SCRAPE_TIMEOUT` | `5s` | Total per-scrape timeout (2s connect). Redirects are never followed. |
| `SCRAPE_CONCURRENCY` | `4` | Maximum simultaneous metric fetch/parse/persist jobs, including Test connection. Integer `1`–`32`; queued targets hold metadata, not response bodies. A smaller cap can delay starts; inspect last-success age and coverage. |
| `SCRAPE_BLOCK_PRIVATE` | `false` | When `true`, refuse RFC1918 / ULA / shared-address (`100.64.0.0/10`, e.g. Tailscale) / benchmarking (`198.18.0.0/15`) scrape targets as well (see Security posture). |
| `SCRAPE_ALLOWLIST_CIDRS` | *(empty)* | Comma-separated CIDRs exempt from the blocked-range checks, e.g. `127.0.0.1/32` to allow a tarpit on the same host. |
| `RETENTION_DAYS` | `365` | Days of history to keep, from `1` to `36500`. A value outside that range stops the dashboard at startup. Older history is pruned at startup and then once a day. |
| `GEOIP_MMDB_PATH` | *(empty)* | Path to a mounted GeoLite2 `.mmdb`. Unset means local GeoIP is off entirely. |
| `GEOIP_ONLINE` | `false` | Look unplaced attackers up with an online provider. `true` sends attacker IP addresses to the configured provider; the default is ip-api.com over plain HTTP. Off unless you set it. |
| `GEOIP_ONLINE_RATE_PER_MINUTE` | `40` | Cap on lookups per minute. ip-api.com's free tier allows 45 per source address; 45 is the maximum accepted here, 1 the minimum. |
| `GEOIP_ONLINE_ENDPOINT` | ip-api.com's free endpoint | Lookup URL template. Must be `http://` or `https://` and contain `{ip}` where the address goes. |
| `BACKUP_KEEP_LAST` | `7` | How many backup files to retain; older ones are deleted after each new backup. |
| `BACKUP_DAILY` | `false` | Take an automatic backup once every 24 hours. |

**Settings** shows what the running container actually loaded (read-only), so you can check it
without shell access; the runtime image has no shell. It lists the scrape interval, timeout
and concurrency, session lifetime, retention, backup settings, private-range blocking, the
version and the geography sources. It does not show `LISTEN_ADDR`, `LOG_LEVEL`, `DATA_DIR`,
`SECURE_COOKIES`, `TRUSTED_PROXY_CIDRS` or `SCRAPE_ALLOWLIST_CIDRS`; check those in the
environment you start the container with.

### Retention

The default is **365 days**, enough for a full year of history. At startup and then once
a day the app prunes per-minute rollups and attacker aggregates, then reclaims freed pages
with `PRAGMA incremental_vacuum`. Change the window by setting the variable and restarting,
for example to keep less and save disk space:

```ini
RETENTION_DAYS=90
```

Attacker expiry uses **last measured activity**: a positive counter change between known
samples, dated at the dashboard's sample time. This is not an exact session timestamp.
Unchanged exporter labels update **last observed**, but do not extend activity retention.
First lifetime imports have unknown activity dates and expire from their first dashboard
observation if no measured growth follows. Lifetime machine totals survive retention.
Lowering the window prunes the excess history at that restart, so take a backup first.
Raising it cannot bring back history that was already pruned.

The Attackers range defaults to measured activity. Choose **Range: exporter observation**
to inspect retained rows whose labels are still exposed, including undated lifetime imports.
Selecting **Status: activity time unknown** switches the range to exporter observation
because these rows have no measured activity date. Links that combine unknown activity
with a measured or omitted range basis open on the first page of observations.
Change the status to make measured activity available again. The range stays on
exporter observation until you switch it back.
Row totals remain cumulative, even when the list is window-filtered; an asterisk marks
undated imported history. The API retains `first_seen` and `last_seen` as observation
fields and adds `last_observed_at`, nullable `last_measured_activity_at`,
`has_undated_history`, and `first_observation_known`. Use `basis=observed` on the attackers
and attackers/countries endpoints for observation windows. Latest activity and windowed
geography use measured growth. Fleet-new counts use the earliest retained observation
across selected machines; uncertain reappearances are excluded.

Raw per-client baselines expire after they stop being observed for the retention window.
Continuously exposed keys can therefore remain after their attacker aggregates expire;
retention is not complete IP erasure or a strict disk/cardinality cap. Unchanged baselines
do not recreate expired aggregates. After any client history/baseline expiry on a machine,
its persisted policy becomes baseline-only: unseen series establish a baseline without
importing lifetime values, and subsequent growth creates an aggregate. This conservative
policy also applies to newly arriving IPs on that machine, avoiding double imports without
keeping a permanent IP tombstone. Deleting a machine removes its baselines too.

Schema 9 preserves observation timestamps and any prior positive-delta activity timestamps;
it does not infer activity from old `last_seen` values. Legacy totals remain marked as
potentially undated. Take a backup before upgrading. Rolling back requires a pre-upgrade
backup and a compatible older binary; no down-migration is provided.

To stop collecting data while keeping a machine's recorded history, edit the machine and turn off
**Scrape this machine**. Disabling stops scheduled scrapes; its existing history remains subject to retention.
**Delete machine** removes that machine and its stored totals, per-minute rollups, attacker rows
and counter baselines. Deletion cannot be undone directly. To preserve history, disable the machine
instead.

Take a backup through **Settings → Backups** before deleting a machine if you may need its history
later. Recovery requires restoring a backup taken before deletion: this replaces the **whole
dashboard database**, including all machines, history and accounts, with that snapshot. It is not
a per-machine recovery and reverts changes made after the backup. Back up the current database
before restoring; see [Backups and restore](#backups-and-restore).

## The rest of the UI

Every address, every host, one row each, filterable by country, machine and whether they are still
on the hook. The country column appears only when something has resolved an ISO code; with tarpit
labels alone the country is shown in the location column instead.

![The attackers page: a filterable table of every address, with country chips, cumulative connection time and counts, and sampled activity status](docs/screenshots/attackers.png)

Register a machine here. **Test connection** checks the endpoint once without saving history.
After saving, follow [collection progress](#following-collection-progress) to see what the
dashboard has actually recorded.

![The machines page: registered tarpits with host, metrics path, group, health status and how many attackers each is holding](docs/screenshots/machines.png)

## What each monitored endlessh-go host needs

Metrics are **off by default** upstream. Each tarpit you want to monitor must run with
`-prometheus_enabled` (the older `-enable_prometheus` spelling still works):

```bash
endlessh-go -logtostderr -v=1 \
  -prometheus_enabled \
  -prometheus_host=0.0.0.0 \
  -prometheus_port=2112 \
  -prometheus_entry=metrics
```

or in compose:

```yaml
services:
  tarpit:
    image: ghcr.io/shizunge/endlessh-go:latest
    restart: unless-stopped
    command:
      - -logtostderr
      - -v=1
      - -prometheus_enabled
      - -prometheus_port=2112
    ports:
      - "22:2222"      # the tarpit itself
      - "127.0.0.1:2112:2112"   # metrics: reachable by the dashboard, not by the internet
```

Defaults worth knowing: metrics listen on port **2112** at path **`/metrics`**, and the tarpit
itself listens on **2222**. Register the machine in the dashboard with the metrics host, port
`2112`, and path `/metrics`.

Do not expose the metrics port to the internet. It is unauthenticated upstream, and it lists
attacker IPs.

`-geoip_supplier` is **optional**. The dashboard works fine without it — country and location simply
come back empty and the UI leaves those columns out. Turning it on upstream is the cheapest way to
get geography, because the tarpit publishes it in the labels the dashboard already reads; see
[Where attacker geography comes from](#where-attacker-geography-comes-from) for the flag and the two
alternatives.

## Metrics consumed

Six series, all from the endlessh-go `/metrics` endpoint:

| Metric | Labels | Used for |
| --- | --- | --- |
| `endlessh_client_open_count_total` | `local_port` | Connection attempts per tarpit port. |
| `endlessh_client_closed_count_total` | `local_port` | Connections that gave up or dropped. |
| `endlessh_sent_bytes_total` | `local_port` | Junk bytes fed to attackers. |
| `endlessh_trapped_time_seconds_total` | `local_port` | Cumulative attacker time wasted. |
| `endlessh_client_open_count` | `ip`, `local_port`, `geohash`, `country`, `location` | Per-attacker connection count, and the only geography the metrics carry. |
| `endlessh_client_trapped_time_seconds` | `ip`, `local_port` | Per-attacker seconds trapped. |

Two notes that matter more than they look:

- Upstream registers all six as **counters**, including the two per-client series that some
  documentation describes as gauges. Country, geohash, and location live only on
  `endlessh_client_open_count`; the dashboard joins them onto trapped time by IP.
- **Per-client series are ephemeral and counters reset.** A monitored host started with
  `-prometheus_clean_unseen_seconds=N` *deletes* the per-IP series for any attacker not seen for N
  seconds, and every restart of a tarpit resets every counter to zero. A Prometheus + Grafana setup
  absorbs both. A direct scraper cannot — which is exactly why this app keeps its own history: it
  stores deltas with counter-reset detection, and the SQLite database, not the live scrape, is the
  source of truth for totals and for first/last-seen timestamps. An attacker that vanishes from the
  tarpit's metrics stays in your history.
- **Lifetime opens and closes are stored but not displayed.** Each machine's all-time count of
  connections opened and closed is kept in the database and included in backups, but no page
  shows it. Opens appear for the selected time range, and closes appear per port on a machine's
  detail page. Only time wasted and bytes sent are shown as lifetime figures.

## Where attacker geography comes from

An attacker row is only a country, a place name and a point on the map if something turned its IP
address into one. Three things can, and they win in this order — a source never overwrites what an
earlier one already established:

1. **The labels the tarpit itself publishes**, when it runs with `-geoip_supplier`. Recommended.
2. **A MaxMind `.mmdb` mounted on this dashboard**, for attackers the labels left blank. Offline.
3. **An online lookup**, for whatever the first two could not place. Off by default, and the only
   thing in this app that talks to a third party.

### 1. Labels from the tarpit (recommended, nothing leaves this app)

`endlessh_client_open_count` carries `country`, `location` and `geohash` labels whenever the
monitored host runs with `-geoip_supplier`. The dashboard already parses them on every scrape, and
decodes the geohash into the coordinate the map plots. This dashboard fetches nothing extra for it:
the work was already done on the tarpit host and shipped in the metrics you were scraping anyway.

Point the tarpit at a MaxMind database of its own:

```yaml
services:
  tarpit:
    image: ghcr.io/shizunge/endlessh-go:latest
    restart: unless-stopped
    command:
      - -logtostderr
      - -v=1
      - -prometheus_enabled
      - -prometheus_port=2112
      - -geoip_supplier=max-mind-db
      - -max_mind_db=/geoip/GeoLite2-City.mmdb
    volumes:
      - ./GeoLite2-City.mmdb:/geoip/GeoLite2-City.mmdb:ro
    ports:
      - "22:2222"
      - "127.0.0.1:2112:2112"
```

Upstream also offers `-geoip_supplier=ip-api`, which needs no database file: the **tarpit host** then
makes one plain-HTTP call to ip-api.com per attacker it sees. That is a trade the operator of that
host makes, not this dashboard — but the consequence is the same one described in section 3 below,
with the tarpit's IP as the source address instead of the dashboard's.

Geography from the labels appears after the next successful scrape; worker pressure or backoff can delay it.

### 2. A MaxMind database mounted here (offline, accurate)

If the tarpits run without `-geoip_supplier` — or run with a country-only database — the dashboard can
resolve addresses itself from a GeoLite2 `.mmdb` you mount. Download it yourself from MaxMind (a free
GeoLite2 account, `GeoLite2-City.mmdb`); nothing is bundled and nothing is downloaded for you. Mount
it read-only and point `GEOIP_MMDB_PATH` at it:

```yaml
    volumes:
      - ./data:/data
      - ./GeoLite2-City.mmdb:/geoip/GeoLite2-City.mmdb:ro
    environment:
      GEOIP_MMDB_PATH: /geoip/GeoLite2-City.mmdb
```

Lookups are pure-Go reads of that file — no network, no daemon, no CGO. The file must be readable by
uid 65532, and a City database is what gives you coordinates: a Country database carries no position,
and the dashboard stores no coordinate rather than inventing one, so those attackers get a country
but no bubble on the map. Leave `GEOIP_MMDB_PATH` unset and local lookups are off entirely.

### 3. Online lookup (opt-in, off by default)

**This is the one deliberate exception to this project's rule that nothing phones home, and it is off
until you set `GEOIP_ONLINE=true`.**

Switched on, a background worker takes attacker addresses that neither of the sources above could
place and looks them up at `GEOIP_ONLINE_ENDPOINT`, which defaults to ip-api.com's free endpoint:

- **What is sent:** one attacker IP address per request in the configured URL. The default provider
  uses **plain unencrypted HTTP**; custom HTTPS endpoints encrypt transport. Requests also carry
  any credentials you configure in the URL and expose the lookup host’s source address to the provider.
- **To whom:** ip-api.com, unless you point `GEOIP_ONLINE_ENDPOINT` somewhere else. It must be an
  `http://` or `https://` URL containing `{ip}` where the address goes.
- **Safe disclosure:** Settings and startup logs show only the configured host (including port) and
  HTTP/HTTPS transport. Userinfo, path, query and fragment are omitted from logs and Settings;
  lookup errors retain a safe error class rather than the request URL or response text. A custom
  destination can be local/private; it is not automatically described as a third party. Disabled
  mode sends no lookup requests, while Settings still describes the configured destination.
- **What comes back:** country and country code, region and city, coordinates, and the ISP or hosting
  network behind the address — the only source of that last one.
- **How fast:** at most `GEOIP_ONLINE_RATE_PER_MINUTE` requests a minute, evenly spaced, default 40.
  ip-api.com's free tier allows **45 requests per minute per source address** and throttles hosts
  that exceed it, so 45 is the maximum this app will accept and 40 leaves headroom. A large backlog
  therefore takes minutes to hours to clear, which is the intended trade.
- **Retry eligibility is remembered in SQLite**, including provider misses, so restarting does not
  repeatedly query unresolved addresses. Eligible retries refresh cached provider answers.
- **Redirects are not followed**, the response is size-capped, and a request that fails teaches the
  worker nothing — it retries with the bounded delays described below.

Nothing enables this by accident. It is `false` unless set, and when it is on the container logs a
warning at startup naming the endpoint and the rate, so an operator reading the log can see what this
install is doing.

### What has no location, and what is late

- **Private, loopback and link-local addresses have no location.** A tarpit on a LAN sees attackers
  from that LAN; upstream labels them `Unknown` (or `Geohash off` when it has no supplier at all),
  which the dashboard discards rather than showing as data — placeholders are not places. MaxMind has
  no record of them either, and they are never sent to the online provider at all. Those
  rows keep their IP, their times and their counts, and stay off the map and out of the country
  breakdown. Some public addresses are simply absent from GeoLite2 too, and land the same way.
- **Geography is not backfilled instantly.** An attacker recorded before you mounted a database or
  switched the online lookup on has no location until the backfill worker reaches it: it sweeps once
  a minute, up to 100 distinct eligible addresses at a time. Unattempted addresses go first
  (newest first within that group), followed by the least recently attempted eligible addresses.
  Recorded misses let later batches advance; the online rate limit paces requests. A resolved address is written to every machine's copy of that row, since
  where an address is does not depend on which tarpit met it.
- **The map is a country outline compiled into the binary** (Natural Earth 1:110m, public domain),
  not a tile service. Nothing is fetched when you look at it, and no map provider learns that you
  opened the page or what you were looking at.

### Country identity and filters

Country summaries, overview counts, map ranking and attacker filters use a shared country key.
A trimmed two-letter ASCII code is uppercased (`code:DE`); different source spellings with that
code form one group. Its display name is the lexicographically smallest nonempty trimmed source
name (or the code if none exists). Country controls show codes beside names to distinguish conflicting labels. Source names remain
unchanged in attacker rows.

Without a usable code, a trimmed name with ASCII case folded forms a separate `name:` group,
marked “name only” in country views. Names are never guessed into codes: uncoded “Germany” stays
separate from `code:DE`, and rows labeled “Germany” with different codes stay separate. Outer ASCII whitespace is trimmed; non-ASCII
case/whitespace and internal whitespace are preserved. Codes are shape-checked, not validated against an ISO
registry. Rows with neither a usable code nor a name have unknown country and are omitted from
known-country summaries, but remain in the attacker list (and on the map if coordinates exist).
Shared IPs count once within each identity across selected machines; cumulative connections sum
all selected machine/IP rows. A conflicting IP can belong to multiple country groups.

`/api/attackers/countries`, `/api/geo/countries`, `/api/geo/points`, attacker rows and the
Overview `latest_attacker` include `country_key`. An empty key means the country is unknown.
Attacker country summaries also include `country_code`. Use `country_key` to select the entire
group in `/api/attackers`. It takes precedence over the retained legacy `country` name/code filter.
Each country or map bubble must have a connection total between 0 and 9,223,372,036,854,775,807
(signed 64-bit maximum). Map bubbles also require a finite, nonnegative total for connection time.
If a total falls outside these bounds, the query omits that whole group before ranking the
remaining results and applying the limits of 300 countries and 500 map bubbles. The country
breakdown and attacker country filters share the same totals. A time overflow affects only the map.
Other groups and the underlying attacker rows remain available. Narrowing the selection can
bring a total back into range.
These checks run on reads and require no migration or changes to backups.

### Reading geography coverage

Overview counts addresses whose last measured counter growth falls in the selected
time range on the selected machines. **Country known** uses the same country identity
as the country chart. **Coordinates known** requires both latitude and longitude.
A country alone cannot place an IP on the map, and a point can lack a country.

Each line shows how many distinct IPs and how many machine/IP rows have that field
and how many lack it. For example, if two machines report the same IP and only one
has coordinates, the IP counts as located, while just one of the two rows has
coordinates. An IP reported in multiple places still counts once across the selection.
Coverage includes rows before grouping, display limits and exclusions for overflowing
totals. When charts are empty, check the coverage counts and collection health.

`GET /api/overview` returns `geography.country_ips` and `geography.coordinate_ips`
out of `unique_attackers`. The corresponding `country_rows` and `coordinate_rows`
use `geography.rows` as the denominator. All five geography fields come from the
same query as the distinct IP total. Undated imports are excluded until growth is measured.

`GET /api/geo/points` still returns an array. Its `X-Geo-Places-Truncated` header is
`true` only when more than 500 eligible places remain after grouping by rounded
coordinates and country identity. The map then shows the top 500 by retained
cumulative connections. Exactly 500 places returns `false`. Map locations are
approximate. Country totals and map points are independent reads of the same scope.

### Geography read times and refreshes

Overview shows the UTC read time of the displayed country chart and map. Attackers
shows it for the country filters. A **cached** result reuses an earlier read.
A **shared** result waited for another viewer's query. Empty panels keep checking
on the normal refresh schedule, so new coordinates can bring the map back.
If a refresh fails or map keyboard focus delays an update, the time stays with
the data still on screen. This time is separate from the last successful scrape
and the end of the selected range.

`/api/geo/points`, `/api/geo/countries` and `/api/attackers/countries` return
`X-Geo-Read-At` (query start in UTC) and `X-Geo-Cache` (`miss`, `hit`, `shared`
or `bypass`). JSON and range headers are unchanged. Each request still checks
the session. The server shares country totals across the two country views only
for matching machine IDs, effective minute bounds and time basis. Map points
are separate. Selection and identity reads also share the machine registry.
The full sidebar and activity queries still run independently.

Reuse expires 30 seconds after a read starts, even for a busy panel. A relevant
scrape, location update, history prune or machine edit invalidates affected reads
after commit. Machine order and scrape status refresh the registry independently.
Restarting after a restore starts with an empty cache. A query already underway
can return its earlier snapshot. Network delays and failed or paused refreshes
can also leave older data visible.

The process retains up to 64 entries and 4 MiB of accounted keys and row data.
It tracks up to 16 distinct queries in progress for sharing. Oversized results
are served without retaining them. A scope key over 16 KiB or a new query beyond
the sharing limit goes straight to SQLite. These limits exclude active requests,
SQLite memory and Go runtime overhead.

### Backfill retries and upgrades

Backfill records one current attempt per canonical IP across all retained machines, with its source
generation and next retry time. Provider errors retry after one minute, doubling after each failure
up to 24 hours. Unknown addresses and successful but incomplete answers retry after 24 hours.
Addresses ineligible for online lookup are skipped until the source generation changes, after first
trying the local database. No lookup runs when both sources are disabled; online mode remains opt-in.
Existing location fields stay available during retries, and empty answers never erase them.

Restart the dashboard after replacing the mounted local database or changing provider configuration.
The source generation includes a content hash of the loaded database and the online enabled state
and endpoint. A changed generation makes incomplete addresses eligible again without waiting for
old delays. Replacing a database with identical content or restarting unchanged configuration does
not reset retries. Complete addresses are not queued solely because the source changes. Local file
hashing adds one streaming read at startup; no database or provider data is downloaded automatically.

Schema 12 adds the compact progress table, an IP index and last-copy cleanup trigger; it does not
rewrite attacker history. Progress disappears when the final retained copy of an IP is deleted.
Take a backup before upgrading. To roll back, restore a pre-upgrade backup with its matching older
binary, accepting loss of subsequent changes; do not delete migration markers or open schema 12
with an older binary. No down-migration is provided.

## Editing a machine endpoint

Changing a machine's host, metrics port or metrics path preserves its recorded totals, rollups
and attacker history, and starts a new collection generation. Its old raw baselines are cleared;
the replacement endpoint's first readings establish baselines without importing its lifetime
counters. Its client-series policy becomes `baseline_only`, including later unseen ports/families.
Subsequent observed growth is added to the preserved history. Machine detail shows the latest
endpoint-change timestamp and explains how new readings establish a baseline. This is a configuration
boundary, not an exact exporter restart time or session event.

Delayed results from an earlier generation cannot change metrics, health or the new target's retry
schedule. Baseline revisions and sample timestamps prevent competing/out-of-order results from
committing stale deltas. Name, group and colour edits preserve counter continuity. Disabling or
re-enabling also invalidates in-flight work, but retains the same endpoint's baselines and last
known health information. Deletion still removes that machine's history as documented above.

Migration **0008** adds the durable generation, revision and observation timestamps without
rewriting historical values. Back up before upgrading. Restore a pre-upgrade backup with the
matching older binary to roll back; do not edit migration records. If a host/path change is only a
relocation of the same exporter, the conservative rebaseline still applies and may omit the first
uncertain interval rather than combining two potentially unrelated exporters.

## Attacker IP identity and legacy review

New client labels must be valid, unscoped IP addresses. IPv6 uses compressed lowercase text;
IPv4-mapped IPv6 (for example, `::ffff:192.0.2.1`) becomes IPv4 (`192.0.2.1`). Whitespace,
missing/empty IPs, scoped addresses such as `fe80::1%eth0`, hostnames, ports and invalid text
reject the whole scrape without advancing history or baselines. Private/LAN addresses remain
valid attacker identities. Normalization happens before grouping by metric/IP/local port.
Full-address searches and enrichment updates accept equivalent valid spellings. In
`GET /api/attackers`, `q=192.0.2.1` is a prefix and can also match `192.0.2.10`. Use
`ip=192.0.2.1` for an exact match across the selected machines. The API rejects empty,
invalid or repeated `ip` values and combinations with a nonempty `q` with HTTP 400.
IPs identify addresses. Several people can share an address.

The [upstream metric definitions](https://github.com/shizunge/endlessh-go/blob/main/metrics/metrics.go)
use per-client counters with IP and local-port labels, with geography on the opens family.
This change preserves the existing sampled-delta, reset and missing-family rules; no precise
session times or concurrent-person counts are inferred.

Migration **0010** (the next available schema version) normalizes retained history in one
transaction. One-to-one aliases retain all values. Colliding machine/IP rows are **not added**:
connections and trapped seconds use independent maxima, first observation uses the earliest
time, last observation/activity uses the latest known time, and geography/ISP/coordinates come
from the most recently observed source row (lexical original-IP order breaks ties). Existing
unknown-history flags are combined conservatively. These maxima can undercount independent
historical observations; the exact correct repair cannot be inferred automatically. Machine
lifetime totals and rollups are untouched, so they need not match the retained IP aggregates.

Every changed, colliding or invalid source row is retained with its original spelling and full
JSON payload in `attacker_ip_archive`. Invalid IPs leave the active attacker table. Original
raw baseline rows needing transition are kept in `counter_ip_archive`. Unambiguous valid
per-port baselines retain their values/timestamps under canonical keys. Colliding raw keys,
invalid keys and old collapsed keys are removed from active baselines. Affected ambiguous
machines use persisted `baseline_only` behavior for unseen client series, including late/new
IPs: the first uncertain sample establishes continuity and only subsequent growth contributes.
This prevents lifetime reimport after migration/restart; an uncertain interval can be omitted.

Startup reports the number of ambiguous/invalid or collapsed records retained for review,
without logging raw labels. On an **offline copy** of the database, inspect the archive tables:

```sql
SELECT machine_id, original_ip, canonical_ip, reason, row_json FROM attacker_ip_archive;
SELECT machine_id, original_series, canonical_series, reason, row_json FROM counter_ip_archive;
```

Archives are excluded from dashboard counts, geography and enrichment. They remain for review
outside normal activity retention and are included in backups; deleting their machine cascades
to its archives. Keep this extra IP-data retention and disk use in mind. There is no automatic
sum, destructive archive cleanup, or automated repair of ambiguous values. The migration needs
memory proportional to retained attacker/client-baseline rows plus disk for archives and the
transaction. Take a backup before upgrading. Verification upgrades only a disposable copy of
older backups and checks canonical active identities in current-schema files too. To roll back schema 10, restore a pre-upgrade backup with a compatible older
binary; do not edit migration markers or copy archived counters blindly into live tables.

## Selected time ranges

Overview, Attackers and machine detail share the same controls above the results.
Choose **24h**, **7d**, **30d** or **90d**. A **Moving** range advances on refresh
and when someone opens the link. **Freeze range** pins the current preset's cutoff
in the URL as `as_of` and shows both UTC boundaries. Changing the preset while frozen
keeps the same end time. **Use moving range** resumes advancing the window.

**Refresh now** reloads dashboard data using the existing refresh cycle. It does
not trigger an exporter scrape. The controls show when automatic refresh pauses.
Freezing fixes only the time boundaries. Panels read independently, and late writes,
current machine health and cumulative totals can still change.

Windowed API requests use one half-open UTC interval: **start included, end excluded**.
Both requested bounds round **forward** to minute boundaries. For example, a start of
`12:01:30Z` becomes `12:02:00Z`; an end of `13:01:30Z` becomes `13:02:00Z`. This selects
stored minute-start rows consistently and does not interpolate sub-minute events. An
exact-minute end excludes that minute. Equal effective bounds produce zero window sums
and no chart points. The ongoing minute can be included and may still change.

`window=24h|7d|30d|90d` uses source buckets of 5 minutes, 1 hour, 6 hours and 1 day respectively. Related
requests can reuse `as_of=<RFC3339 timestamp>` with the window, or specify both `from` and
`to` directly (RFC3339, offsets accepted). Do not mix an explicit pair with `as_of`.
Malformed, reversed, pre-1970 or longer-than-90-day ranges return HTTP 400; empty ranges
are valid. Invalid window names still fall back to 24h. The overview, timeseries,
attackers, attacker-country chips and geography endpoints all use this contract. Every
response exposes `X-Range-From`, `X-Range-To` and `X-Range-Resolution-Seconds: 60` headers;
overview and timeseries also expose effective `from`/`to` JSON fields.

The overview and machine detail share one cutoff across their related requests; attacker
pagination/filters retain the cutoff until refresh, when table and country chips refresh
together. Chart bins aggregate **only** selected minute rows, even when the first/last
hour/day display bin is clipped. Each point's `t` and `to` describe its included interval;
`partial` marks clipped display bins. Chart labels, selected values and screen-reader
intervals use UTC, including across local daylight-saving transitions. Overview and machine
detail use the recorded subtotals calculated before the chart combines buckets.

A shared cutoff fixes boundaries, not database snapshots. Delayed scrapes or writes to the
current minute can change data between HTTP requests. Lifetime totals, current health/
recent-activity badges and the latest-activity card remain outside the selected historical
window. Per-IP row totals remain cumulative; range filters select retained rows by their
latest measured activity (or explicit observation basis), without reconstructing historical
per-IP events overwritten by later samples. Numeric zero fields remain compatible; observation coverage distinguishes missing data in the chart.
These range rules do not rewrite stored history; earlier releases' edge totals can differ.

### Chart resolution and machine selection

The chart measures its width on each request, including the next refresh after a resize.
Up to 16 selected machines appear individually. Larger selections show one combined series
for **all** selected machines. Expand **View a machine**, choose a member and use **Open
machine** to inspect it with the same window and any frozen cutoff.

`GET /api/timeseries?window=24h&chart_width=640` requests the chart for a 640 CSS pixel
plot. Supply one integer from 1 to 8192. The server combines consecutive source buckets
starting with the first one intersecting the range, targeting at most one bucket per two
pixels with a minimum of one for a nonempty range. All charts are limited to **2,048 points
in total** and **1 MiB of JSON**. Read `bucket_seconds` for the resulting width and each
point's bounds for the actual interval, including partial edges.

With `chart_width`, the response adds `source_bucket_seconds`, `machine_count`, `grouped`,
the selected `port` when applicable and a `headline` with the fields described below.
The combined series uses `machine_id: 0` as a display label. Use `headline.machine_ids`
for its members. Observed seconds sum across machines, as do attempts and successes.
A combined bucket is complete only if every contributing source bucket is complete.
All-unknown history stays unknown. Mixed gaps remain incomplete and recovery markers
retain the earliest and latest bounds. Comparisons use the original per-machine coverage
and recorded opens. A port without observations still has null chart values.

Without `chart_width`, the original response shape remains available for up to 16 machines.
The point limit can still widen buckets. A larger selection returns HTTP 422 so existing
clients never mistake a combined total for an individual machine. Request a smaller
selection or opt into grouping with `chart_width`. A response exceeding the byte limit
also returns 422. Narrow the chart or reduce the selection and retry.

### Compact dashboard reads

Overview requests `GET /api/overview?compact=1&headline=1` alongside the chart. This skips the
retained and first-observed IP counts (`attackers_trapped`, `attackers_trapped_delta`)
and the separate rollup sums (`time_wasted_delta_seconds`, `bytes_sent_delta`).
The optional `headline` object adds `machine_ids`, `opens`, `trapped_seconds`, `bytes_sent`,
`incomplete`, `uncertain` and `comparable`. The server sums the same clipped buckets
in chart order and checks coverage for each selected machine. This costs two grouped
reads per bounded batch of machines and lets the cards display while chart data loads. A scrape between reads can
change a current bucket. The summary still supplies lifetime time and bytes, health,
recent activity, latest IP and geography. Using `compact=1` alone keeps the original
compact response. The UI falls back to the chart for window readings if the headline
is missing or its bounds or machines disagree with the requested scope.

The top five request uses `GET /api/attackers?counts=0` to skip `total` and
`distinct_ips`. The ranking, filters, pagination and row fields stay the same.
For this unfiltered measured-activity list, the matching summary already counts
machine/IP rows in `geography.rows` and distinct IPs in `unique_attackers`.
Rows and **View all** remain usable while counts load. If the summary fails or
the counts conflict with the visible rows, the list leaves the counts out.
Filtered lists should request their own counts. Omit the optional flags for the original
full responses, including explicit zero counts.

## Reading activity and cumulative totals

On Overview, machine detail and Attackers, choose **Most recent measured activity**
to bring newly active IPs to the top even when their totals are small. The default
is **Cumulative connection time**. Both rankings apply before pagination. **View all**
keeps the ranking and range. A repeat observation with unchanged counters leaves the
activity date unchanged. With the exporter observation filter, unknown dates sort
last in the recent ranking. Per-IP history contains cumulative totals and the latest
measured growth date. Earlier per-IP window counts are unavailable.

On Overview and machine detail, **opens/min** divides recorded opens by elapsed
minutes across the whole selection. **Compare previous period** loads the immediately
preceding interval of equal length for the same machines and chart port. It reports
the change in opens and flags a zero baseline. A rate requires continuous coverage
for every selected machine. A comparison requires it in both periods. Missing
observations, counter resets or uncertain timing can leave only recorded subtotals.
The current minute often lacks full coverage. Use **Freeze range** and refresh after
the next observations to check again. Changing the chart port leaves IP rows on all ports.

On narrow screens, each IP row shows the machine, last measured activity and status.
Open **Details** for cumulative totals, available location and ISP information, and
UTC timestamps. On Attackers, use the sort field and direction button above the rows.
Wider screens keep the full table and sortable column headings.

Tap or click a chart to keep a bucket's interval, coverage and recorded values below
the plot. Use **Previous** and **Next** or the arrow keys to step through buckets.
**Home** and **End** jump to the first and last buckets. **Clear**, **Escape** or
leaving the chart ends inspection and lets pending chart updates appear. The accessible
table includes every bucket. Open **How to read this chart** for timing and coverage details.

**Recently active IPs** means distinct IP addresses with positive measured counter growth
within twice the configured scrape interval. It estimates sampled activity, not simultaneous
sessions or people. One IP can represent several clients or appear on several machines;
per-machine counts therefore need not sum to the fleet distinct-IP count. **No recent measured
activity** does not establish a disconnect. First lifetime imports have **Activity time unknown**.
**Settings → Docs** (`#/settings/docs`) explains these terms. Check collection health on
Overview before interpreting a quiet period. Failed or disabled machines can retain old readings.

The Attackers population reports both matching machine/IP rows and distinct IPs across the
entire filtered result, before pagination. Its range selects rows by latest measured growth or
exporter observation; row connection counts and connection time remain **retained cumulative**
values, including undated imports marked `*`. Map bubbles and country shares use
cumulative connection counts among rows selected by the range.
Window cards and charts use sampled counter deltas. Connection time sums **connection-seconds**
across concurrent connections and may exceed elapsed wall-clock time. Displayed absolute
timestamps and half-open range boundaries use **UTC**.

Existing API names (`trapped_now`, `trapped`, `gave_up`) remain compatible and carry these sampled
meanings. Overview/list `activity` metadata exposes `threshold_seconds`, `evaluated_at`, oldest/
newest successful scrape times, and counts of unobserved, failed-latest and disabled machines;
machines expose `activity_threshold_seconds`. Attacker lists add `distinct_ips` alongside the
existing row `total`, plus effective `from`/`to` bounds. Label/population fields do not transform stored counter values; coverage storage is described below.

## Observation coverage and collector health

Overview counts a selected machine as **reporting recently** when it is enabled, its latest
scrape succeeded and that success is between zero and two configured scrape intervals old
at the server's check, inclusive. This uses the same duration as the IP activity threshold
but requires no traffic. Expand **Selected machines** to see each name and state. Counts
can overlap, for example when a machine's first attempt fails. If the machine list is
unavailable or disagrees with the summary, the reporting count is unavailable.

**Oldest success** compares the oldest last success among selected enabled machines with
the server's check time. Machines without a success are counted separately. **Dashboard
updated** uses the browser's last successful summary refresh. A failed summary keeps
that timestamp and the previous readings. Chart errors appear on the chart. Leaving a focused field allows
automatic updates to resume on the next scheduled tick. Searches still work while paused.

Chart zeroes alone do not establish quiet traffic. Timeseries points retain all existing
numeric fields and add `coverage` (`complete`, `incomplete`, `unknown`), `observed_seconds`,
completed `attempts`/`successes`, and nullable `uncertain_from`/`uncertain_to` UTC timestamps.
`complete` means that the whole selected bucket was bracketed by successful samples at the
expected cadence, with all four aggregate counter families present, stable reported series,
no observed reset or intervening recorded failure, and the same endpoint generation and
configured interval. The accepted gap is at most twice the scrape interval, capped at one hour.
This describes sampled exporter observations; it cannot rule out a reset or outage hidden
between samples. First samples, missing families/ports, failures/backoff, long stops and
interval/endpoint changes cannot establish full coverage. Historical coverage is unknown.

Neutral chart shading marks any selected machine's incomplete/unknown coverage or uncertain
recovery timing. Tooltips and accessible tables identify coverage for each displayed series. An unknown
zero is shown as an unknown observation with a recorded subtotal of zero. Known values remain
visible. Sidebar sparklines also shade incomplete buckets. Overview flags incomplete coverage
and uncertain recovery timing beside recorded subtotals. With incomplete coverage, a dash
and “0 recorded” for connections opened means some activity may be missing. Current edge
buckets can be incomplete until a later observation brackets them.

Recovered growth remains in its collection-minute bucket to preserve existing deltas and
range selection. Its uncertainty timestamps enclose the earliest relevant retained baseline
and the recovery sample; they can extend before the selected range. The chart does not spread
that growth across missing minutes or present the collection bucket as exact event timing.
Counters first seen without a baseline still establish a baseline, with the existing client
lifetime-import policy unchanged. Totals are neither discarded nor redistributed by coverage.

Machine status is age-aware: `ok` expires to `stale` once successful-scrape age exceeds twice
the current scrape interval (also exposed as `activity_threshold_seconds`). A future success
timestamp is stale until the clock catches up. `disabled`, `never_scraped`, `degraded` after a
recent failed attempt, and `down` after three consecutive failures remain distinct; disabled
and down take precedence. `never_scraped` means no successful observation, even if an attempt
failed. The UI retains last attempt, last success, errors and recorded history.

`GET /healthz` remains cheap HTTP liveness and still returns `200 ok`. `GET /readyz` returns
`200 ready` only while the collector loop is running and has made scheduler progress within
`2 × SCRAPE_INTERVAL + SCRAPE_TIMEOUT`; before startup, after stop or after stalled progress it
returns `503 collector not ready`. It reads only in-process state, never polls targets, and
reveals no machine details. A reachable collector with unavailable targets can be ready;
readiness is not a promise that every target or the database is healthy. Existing container
liveness configuration is unchanged. To diagnose collector progress locally:

```bash
curl -fsS http://127.0.0.1:18222/readyz
```

Migration **0011** adds coalesced per-machine/minute coverage and one continuity row per machine;
no old numeric history is rewritten or backfilled. Coverage minutes follow normal rollup
retention and machine deletion cascades, and backups include coverage automatically. At most
one minute row per machine is retained for each observed/failed minute, rather than one row
per request; a success can fill at most one hour of observation coverage. Back up before
upgrading. Older binaries must not open schema 11: roll back using the matching older binary
and a pre-upgrade backup, accepting loss of subsequent changes, rather than deleting migration
markers. Restore validation continues to accept supported historical schemas and upgrades them
on a staged copy.

## Client counter continuity across ports

Client connection and time counters are differenced separately for each metric, IP address and
local port before their deltas are added to the existing per-machine/IP history. Missing samples
are not zero readings: only present raw series update baselines. An unchanged series returning
within baseline retention contributes zero; a lower returning value is treated as an observed
reset. Identical duplicate series are counted once; conflicting values for the same identity
reject the whole scrape. Series that differ only in geography are separate counters and are
added: endlessh-go labels each connection with the location it resolved at the time, so an IP
whose lookup failed once is published under `Unknown` and under its country. Raw baseline keys and attacker rows use the same validated, canonical IP identity.

Migration **0007** adds the durable `machines.client_counter_policy` setting and leaves recorded
totals, attacker rows, rollups and old baseline values intact. Existing machines use
`baseline_only`: every previously unseen raw client/port series establishes a baseline without
importing lifetime values, including ports or families absent during the upgrade. Growth after
that reading is counted normally. This policy persists across restarts. A newly registered machine
uses `import_lifetime`, retaining the prior behavior of adopting each client series' first lifetime
reading. First imports and baseline-only observations alone do not establish measured activity.

The old collapsed baselines cannot be split reliably across ports. The upgrade therefore sacrifices
an uncertain first interval rather than importing old lifetime counts again. Already-inaccurate
historical totals are not reconstructed. Back up before upgrading; older binaries must not open a
database migrated by this build. Roll back by restoring a pre-upgrade backup with the matching older
binary, accepting loss of changes after that backup, rather than editing migration markers.

Exporter resets that catch up above the last observed value between scrapes remain undetectable.
Missing series retain their last raw reading only until normal baseline retention prunes it;
reappearance after pruning follows the machine's first-observation policy. These samples do not
provide exact session start/end times or unique-person counts.

## Per-port traffic and sampled time

Machine details include an **All ports** selector beside the chart title. Selecting a port
updates the chart and its recorded connection opens, sampled connection time and bytes sent
from one timeseries request. The URL preserves the choice as `#/machines/ID?window=24h&port=22`.
Machine health, the **Recorded traffic (all ports)** table and cumulative IP rows stay in
place and cover all ports. Aggregate port counters cannot establish per-IP sessions or unique people.

The chart, traffic table and IP rows load independently. **Retry** refreshes just the affected
panel. Retries and port changes reuse the current time cutoff until the next full refresh or
range change. While a new selection loads, any retained results are labelled with their
previous range and port scope. A failed traffic table does not hide a selected port's chart.

The same scrape already provides four aggregate counter families with `local_port`. Deltas are
calculated independently per family and port, including counter resets. Schema **13** stores
forward-only minute rollups keyed by machine, target generation, port and bucket, in the same
transaction as existing machine rollups and raw baselines. Fleet queries retain the merged tables;
no additional exporter polling occurs. Missing labels form an explicit **Unlabelled** group
(`unknown` in the API). Numeric labels must be canonical ports 1–65535; a scrape accepts at most
128 distinct aggregate ports. Invalid labels or excess cardinality reject the whole scrape.

Merged historical rollups cannot be divided retrospectively. The traffic table shows the first
successful collection timestamp; older or absent port intervals are **unavailable**, not measured
zeroes. Coverage is evaluated for each port's four families: first observations, new/missing
families, failures, cadence changes, endpoint generations and resets prevent complete coverage.
Recovery deltas remain recorded subtotals in their collection bucket, with uncertainty spanning
the earlier observations. A quiet interval is distinguished from an unobserved one. Table values
and charts use the same minute-aligned, half-open range rules as existing metrics; time is sampled
connection-seconds, not exact session duration. Retained generations are combined for a port's
historical display, while their baselines and observation continuity remain separate.

Authenticated `GET /api/ports?machines=ID&window=24h` returns effective `from`/`to`, nullable
`collection_started_at`, `available`, and per-port recorded opens/closes/bytes/time, observed seconds,
sample count and retained generation count. Both this summary endpoint and `/api/timeseries` accept
optional `port=22` or `port=unknown`; omitted means all ports. The new summary uses only collected
port rows, whereas the existing unfiltered chart retains legacy merged history. Port-filtered chart
points have `available` and nullable values for absent observations; an unknown/new valid port gives
unavailable data and does not reset the selector. Invalid, empty or repeated port filters return 400.
Supply the same `as_of` or explicit `from`/`to` to compare charts and summaries. Summary values are
window subtotals, not all-time port totals. Existing fleet/IP summary APIs remain all-port metrics.

Port rollups follow history retention and machine deletion cascades; their collection boundary
metadata survives retention. Storage grows with retained port-minute observations, and retired
numeric labels remain bounded by the TCP port domain. Schema verification and backups include the
new tables. Take and download a backup **before upgrading**: the migration adds tables without
rewriting merged history, but older binaries do not accept schema 13. Roll back using a pre-upgrade
backup and matching older binary, accepting loss of subsequent changes; do not delete migration
markers or try to reconstruct ports from merged totals. Verification and restore require the
temporary-copy headroom described under [Backups and restore](#backups-and-restore).

## Numeric metric validation and existing history

The six selected Endlessh families must be counters. Untyped exposition (including samples without
a TYPE declaration) remains supported for compatibility; gauge, histogram and summary declarations
for these families are rejected. Unrelated exporter families are ignored. Connection and byte
readings must be whole numbers from 0 through **2^53−1 (9,007,199,254,740,991)**, including the current
per-IP sums across ports. Time counters may be fractional but must be finite and nonnegative.
Float64 exposition cannot recover precision already lost by an exporter.

Cross-port and persisted connection/byte accumulations must fit a nonnegative signed 64-bit integer;
time sums must remain finite. SQLite and JSON retain accumulated int64 counts, but browser number
rendering can round counts above 2^53−1. Invalid samples, unsafe conversions or overflowing additions reject
the entire scrape, including its new baselines. A failed scrape updates failure status rather than
success status. Existing totals are not silently replaced with zero. JSON serialization failures
return a controlled HTTP 500 and are logged rather than returning an empty HTTP 200.

If an earlier build has already recorded invalid numbers:

1. Turn off **Scrape this machine** for the affected machine (Machines → Edit) and take/download
   a backup before any repair.
   Work on an offline copy, preserving the original database and backup files.
2. Inspect the machine's `machine_totals`, `machine_rollups`, `attackers` and `counter_states` rows.
   Count/byte columns should have SQLite type `integer` and nonnegative values. Time columns and
   raw baseline `value` should be numeric, nonnegative and no greater than the largest finite
   float64 value (`1.7976931348623157e308`); NULL/non-numeric values and infinities are invalid.
   Raw count baselines must also satisfy the 2^53−1 whole-number limit above. The scraper reports
   invalid stored baselines as requiring operator repair. These are diagnostic checks on a copy,
   not instructions to run an update against the live database.
3. Prefer a known-good pre-incident backup after inspecting its numeric history. Restoring replaces
   the whole database and reverts later changes for every machine. Keep a current backup first.
   A compatibility check alone does not establish that historical numbers are trustworthy.
4. Without trustworthy prior values, the lost readings cannot be reconstructed reliably. Keep the
   original evidence and make an explicit recovery decision: repair a separate copy from trusted
   records, or back up and delete/re-register the affected machine to discard its history and start
   fresh. Re-registration establishes new machine-total baselines; initial per-IP rows still adopt
   the exporter's available lifetime values. Do not guess replacement values or merely clear
   baselines, which can reimport cumulative counters and inflate history.

No automatic historical repair or schema migration is performed by this validation change.

Metrics responses are limited to **8 MiB (8,388,608 bytes)**. A response exceeding this limit is
rejected as a failed scrape or connection test, even if its first 8 MiB are valid metrics. The
limit applies to bytes read from the HTTP response body, not the advertised Content-Length.
Rejection preserves the last successful history and baselines; the error states the size limit.


## Backups and restore

Backups are taken with SQLite's own `VACUUM INTO`, never a raw file copy, so a backup taken while
the scraper is writing is still consistent. Files land in `/data/backups/`, so they are on the same
volume as the database — copy them off-host if you want them to survive losing the volume.

New snapshots are written under a hidden temporary name, checked for application compatibility,
secured to mode `0600`, and synced before atomic publication. Incomplete files are never published;
failed or cancelled attempts clean up their temporary output. Rotation runs only after a verified
snapshot is published. Requests in the same second reuse the existing snapshot only after it passes
verification; an unverified collision is rejected and left untouched for operator inspection.

Creation needs disk headroom for the snapshot plus the verifier's temporary full copy before any
older backups are rotated. The backup filesystem must support hard links and directory syncing;
publication fails rather than overwriting an existing destination if those operations are unavailable.


From the **Backups** card on the **Settings** page you can take a backup, download it, restore one,
and delete one. Daily
backups run automatically when `BACKUP_DAILY=true`, keeping the last `BACKUP_KEEP_LAST`
files.

Use the same HTTPS origin you signed in to for authenticated API requests. Replace the
example hostname with your own.

```bash
# take one
curl -fsS -X POST -b cookies.txt -H "X-CSRF-Token: $TOKEN" https://tarpit.example.com/api/backups

# list
curl -fsS -b cookies.txt https://tarpit.example.com/api/backups

# download
curl -fsS -b cookies.txt -o backup.db \
  https://tarpit.example.com/api/backups/endlessh-20260824-030000.db

# the database the last restore replaced: describe (204 when there is none), download, put back
curl -fsS -b cookies.txt https://tarpit.example.com/api/backups/previous
curl -fsS -b cookies.txt -o before-restore.db https://tarpit.example.com/api/backups/previous/download
curl -fsS -X POST -b cookies.txt -H "X-CSRF-Token: $TOKEN" \
  https://tarpit.example.com/api/backups/previous/restore

# restore (verified with PRAGMA integrity_check, then swapped in on restart)
curl -fsS -X POST -b cookies.txt -H "X-CSRF-Token: $TOKEN" \
  https://tarpit.example.com/api/backups/endlessh-20260824-030000.db/restore
```

Before staging a restore, the dashboard checks the migration sequence, application schema,
foreign keys and stored credential format. It tests older supported schemas by upgrading a
throwaway copy and checking startup reads; the uploaded or selected source is not upgraded.
Unexpected schema objects (including custom triggers or indexes), incompatible databases and
unsupported password-hash costs are rejected. Verification allows 30 seconds and needs writable
disk space beside the source for a temporary full database copy, which is removed afterward.
Normal startup also rejects newer or incomplete migration sequences before migration work.

Restore uses a recovery journal on the same data volume; replacing a database and its WAL
files is **not** a single atomic filesystem operation. On restart, before opening the live
database, the app creates and verifies standalone candidate and rollback snapshots with
SQLite `VACUUM INTO`, including committed data from the old WAL. Files and directory entries
are synced before replacement begins. If an installation attempt is interrupted before
startup confirmation, the next start restores the old snapshot. If no old database existed,
it retries the verified candidate. A prepared operation can resume installation; a confirmed
one completes cleanup. Repeated recovery is safe.

Confirmation happens after migrations, application setup and successful listener binding,
before background workers or HTTP requests start. Until then the older `.previous` generation
is preserved. A startup error leaves the journal for recovery on the next start. A corrupt or
ambiguous recovery layout stops startup with an error, rather than creating an empty database.
The candidate must verify before replacement; missing or modified recovery snapshots are
never guessed around.

This protocol assumes **one dashboard process per data volume**, same-filesystem atomic
rename, and working file/directory `fsync` on a local Linux filesystem. Network filesystems,
concurrent containers sharing a volume, failing storage and dishonest storage caches are not
covered. Tests terminate subprocesses and inject filesystem errors; actual power-loss durability
has not been tested. Normal SQLite writes still use `synchronous=NORMAL`; this protocol does
not change the durability of ordinary recent transactions. Allow room for the live DB/WAL,
staged upload, candidate, rollback, retained `.previous`, publication temporaries and verifier
copies. Each SQLite snapshot query and each verifier has a 30-second deadline; slow/large
restores can fail safely and require more headroom or operator recovery.

### Undoing a restore

After startup confirmation, the standalone snapshot of the database immediately before the
restore is kept as `/data/endlessh.db.previous`. It includes committed WAL data. The Backups
card shows it as **Database before the last restore**, with **Download** and **Undo restore**.
Undo restore stages that database through the same checks as any backup and restarts. A copy
downloaded earlier can also be uploaded through **Restore from file**.
The next successfully confirmed restore replaces `.previous`; an undo is also a restore.
Download or copy recovery generations off-host before attempting another restore if needed.

If startup cannot recover automatically, stop the container and any restart loop, then copy
**the entire data directory**, including WAL/SHM, `.restore`, `.restore-journal`,
`.restore-candidate`, `.restore-rollback` and `.previous`, to a safe location. Do not delete
individual WAL files or mix them with another database base file. Correct transient permission,
space or filesystem errors and restart with the same binary to let the journal finish.

For manual recovery, use a **verified standalone** backup, `.previous` or
`.restore-rollback` (check with SQLite/application-compatible tools on a disposable copy).
Keep the untouched directory copy. With all dashboard processes stopped, move the live DB,
its WAL/SHM and all restore-operation files together into a separate recovery directory, then
copy the chosen standalone file to `endlessh.db` and start a compatible binary. Do not copy a
WAL-dependent base file alone. Manual selection of an older snapshot loses newer data in the
chosen live history, so preserve all generations first. Avoid downgrading during a pending
restore: older binaries do not understand this journal. No database schema migration is added
by this change.

## Scrape scheduling and limits

`SCRAPE_CONCURRENCY` defaults to **4**, with a validated range of **1–32**. One fixed worker
pool dispatches the oldest due enabled target first, with one scheduled scrape per machine
at a time across endpoint generations. Dispatch is unbuffered: registry metadata is retained
for the fleet, while fetches, parsers, snapshots and database work are limited by the shared
budget. Test connection shares the same budget and its timeout includes waiting for a slot.
The online geography worker keeps its separate existing rate limit.

`SCRAPE_INTERVAL` is a nominal start interval. A healthy peer can be scheduled again while
another target is still slow; there is no whole-fleet completion barrier. Failed targets retain
1/2/4/8-interval backoff and HTTP timeouts; slots and per-machine ownership release on failure
or cancellation. A cap of one necessarily waits for a slow request's timeout before serving the
next target. Overloaded pools can miss the nominal cadence: last successful scrape times,
stale health and chart coverage remain visible, and their thresholds are not silently relaxed.

The scheduler refreshes enabled-target metadata each interval. Removed/disabled targets lose
retry state at the next successful refresh; late results cannot recreate it. Generation changes
clear obsolete backoff. Jobs recheck current enable/generation state after waiting for a slot,
and existing transaction fences still reject edits/deletions that race an in-flight scrape.
Cancellation stops dispatch, abandons queued metadata, and joins the fixed pool before the
scraper worker exits. The HTTP client remains shared so connection reuse is preserved.

The focused benchmark in `internal/scrape/poller_benchmark_test.go` compares 1/10/100 synthetic
targets and caps 1/2/4, using small counter responses and an approximately 8 MiB padded response.
The initial collection experiment favored four workers for completion latency with similar
total allocations. Run the actual scheduler benchmark in separate processes per case to compare
process peak RSS; `VmHWM` is cumulative within a process. First-success measurements include
2ms database observation intervals; reported age is observation age at sweep completion.
Timing and allocation figures include the success observer.
These padded, low-cardinality fixtures and local SQLite writes do not establish production
fleet capacity or worst-case metric-label/parser memory. A concurrency cap bounds overlapping
jobs, not heap bytes, registry cardinality, total retained history or kernel I/O duration.

## Shutdown and restore restarts

SIGINT, SIGTERM, an accepted restore restart, and unexpected HTTP listener failure all
use the same shutdown sequence. The application rejects new HTTP requests (including on
existing keep-alive connections), stops accepting connections, cancels its scraper,
maintenance and geography workers, and waits for both workers and admitted HTTP handlers.
Only after they have exited does it close the online resolver, local GeoIP database and
SQLite store. Existing restore staging and startup confirmation rules are unchanged.

After an accepted restore the dashboard starts itself again **in the same process**, applies
the staged database and resumes listening, usually within a few seconds. No restart policy or
supervisor is needed for that, so it behaves the same under Compose, `make docker-run`,
`make run` and a bare binary. If the shutdown before it times out, or a stop signal arrives
at the same moment, the process exits instead and the staged database is applied at the next
start. A startup failure after the swap also exits, leaving the recovery journal for that
next start.

**Working files and scratch space.** SQLite's temporary files for large sorts and groupings
go to `sqlite-tmp` inside the data directory, so they are limited by the volume and not by the
container's 32 MiB `/tmp`. With `/tmp` alone, the map, the overview and the year in review
failed with "database or disk is full" at about a million stored attacker rows. Set
`SQLITE_TMPDIR` to use another directory. At startup the dashboard empties `sqlite-tmp` and
removes working copies an interrupted backup, upload or verification left behind
(`.snapshot-*`, `upload-*.db` and `.endlessh-verify-*` under `backups/`, and
`endlessh.db.restore.partial-*`), which can each be as large as the database. Stored backups,
`.restore`, `.previous` and `.rejected` files are never touched.

Only **one restore can be staged at a time**. While one waits to be applied, another restore
request (a stored backup, an upload, or undoing the last restore) is refused with `409` and
changes nothing, so the recovery point you chose is the one applied. If a restore request
fails, nothing is left staged. The one exception says so in its message: when the file could
be neither made durable nor removed, check the data directory for a `.restore` file before
restarting.

One **15-second budget** covers HTTP draining and worker completion together. Shutdown logs
`background workers and HTTP handlers stopped` when they have joined. If work has not
finished by the deadline, it names pending workers/handlers, logs a timeout and exits with
an error. Shared resources are left open for process termination rather than closed beneath
unfinished work; this is a forced exit, not a successful graceful shutdown. SQLite/file
recovery on the next start still applies. Individual filesystem operations can be
uninterruptible, so a deadline cannot guarantee completion of an in-flight disk operation.

Workers check cancellation before starting another phase or target. Pending HTTP scrapes
and online lookups use their cancelled contexts; backup creation can leave a contended
publication lock and cancels SQLite verification as well as snapshot work. Unpublished
backup files are removed when cancellation unwinds; previously published snapshots remain
subject to the existing atomic publication/durability rules.

Give the container runtime at least **20 seconds** before forcing a stop. The supplied
Compose file and quick-start example set `stop_grace_period: 20s`; `make docker-run` sets
`--stop-timeout 20`. Apply the same allowance in other supervisors. These source settings do
not change an already running deployment until it is recreated with the updated settings.

## Browser refresh lifecycle and regression tests

After sign-in the dashboard loads the page module alongside a shared
`GET /api/machines?view=identity` request. This returns the ordered registry,
including disabled machines and scrape status, without `trapped_now`, `activity`,
`activity_coverage` or `collection`. Each refresh reconciles selection with these
IDs before requesting page data. The usual `GET /api/machines` runs alongside the
panels to fill in recent counts, sparklines and collection progress. An unfinished
activity request can serve another refresh without holding up the page. The dashboard
shows a dash until a count is available. Late activity cannot change the selected IDs.

Each page load captures its selected machines, range and filters. A newer load cancels and
invalidates the previous one; results and labels paint only for the accepted request. Navigation
and sign-out dispose route loads, refresh subscriptions and pending search debounces. The shared
machine cache also rejects superseded loads. Aborted work does not display a server error or
redirect a later login. Refresh rounds wait for their page callbacks, isolate individual failures,
and skip overlapping ticks; range/filter actions can still start immediately.

This does not create a server-side snapshot across API calls or change pagination or metrics.
Panel failures retain data as described below; keyboard continuity is described below. There is no runtime
dependency or database migration.
The lifecycle module is embedded with the existing JavaScript assets.

The test-only browser harness uses Node.js 20+ with exactly pinned Playwright and its lockfile:

```sh
cd e2e
npm ci --ignore-scripts
npx playwright install chromium
npm run test:ui
```

From the repository root, `make test-ui` runs the same suite. The frontend unit tests under
`web/*_test.mjs` need no installed packages:

```sh
make test-web
```

That runs `node --experimental-vm-modules --test web/*_test.mjs`. The flag is required: several
tests load the page modules through `vm.SourceTextModule`, which Node provides only with it, and
they fail without it. CI runs both suites on every push and pull request in its **Frontend tests**
job.

Tests run Chromium in dark and light modes with reduced motion, serve the real frontend from a temporary
loopback mock server, allow no external browser requests, and deliberately reverse old/new responses. They cover range and machine selection,
filters, sorting, pagination, country time bases, debounce, route disposal, logout/new login, and
serialized refresh with rejected callbacks. The simulated transport ignores cancellation so stale
result guards must work independently of the network. Every test closes its server and browser,
including failed runs; no dashboard backend, registered endpoint, real credentials, Docker resource
or user database is used. The suite's built-in Node runner needs no Playwright configuration file.

For offline environments with the same cached Playwright version, set `UI_PLAYWRIGHT_MODULE` to
that package directory. `UI_WEB_ROOT` can select an isolated frontend snapshot for a before/after
regression; the default is this checkout's `web/`. JavaScript syntax checks remain useful but do
not substitute for these browser interleaving tests.

### Partial refresh failures and last-known data

Overview and machine detail panels, the machine sidebar, attacker rows and country choices keep their last successful
response separately from the newest request error. A failure displays a compact warning with the
last successful refresh time in UTC, its age, the retained range/filter context and a local retry.
These timestamps describe successful UI fetches; the existing scrape/activity timestamps still
describe collection freshness. A failed first load says there is no successful data yet. Healthy
panels remain usable and continue refreshing; recovery clears the warning.

Map and country failures display a retry. Only two successful empty results show the message
that there are no country totals or points to display. Geography coverage comes from Overview
and remains available if the chart fails. A failed summary refresh labels prior coverage for
the same scope, and a range change clears those counts. Settings shows which sources are active.
Known empty machine lists are distinguished from unavailable
metadata, so a failed machine refresh does not hide otherwise available overview data.

Retry controls issue reads only. Map, country, attacker-list, summary, chart and sidebar
activity retries target their own endpoint. With an older server a summary retry also
fetches the chart for its totals. Machine list retry uses the existing serialized refresh round. The selected
country/search/status filters survive failures and retries, including a selected country absent
from a later successful choice list. Each panel still uses FIX-022 cancellation and generation
checks. There is no extra refresh scheduler or unbounded response history.

The local browser suite also tests individual endpoint failures, repeated transport failures,
first-load failures, stale values/timestamps, empty success, targeted recovery, filter retention
and machine-cache failure/recovery. Chromium may transparently retry a failed GET connection;
the harness distinguishes that from another logical application request. Optional
`UI_SCREENSHOT_PATH` captures the first-load map-failure view for visual review.

### Machine scope and attacker navigation

The sidebar defaults to all registered machines. **Choose machines** focuses the checkboxes
or opens the mobile drawer. Choosing a group selects its current members. Links save those
IDs, so later group edits do not silently add machines to a shared investigation.
**All** includes disabled machines' retained history. The controls flag this explicitly.
Disabled machines stay unscheduled. Direct API clients that omit `machines` still receive
enabled machines only.

**None** records `machines=0` in the link and skips fleet panel requests. **No machines
selected** offers **Select all** and **Choose machines**. Unknown or deleted IDs are
pruned when the machine list is available. A selection that loses its last member stays
empty. A fleet with no registrations offers to add the first machine.

Overview and Attackers links include the machine IDs and time preset. Attacker links also
preserve search, country, status, time basis, sort direction and page. Changing the preset
or machine set keeps filters and returns to page 1. Browser Back and Forward restore prior
scopes. Editing filters or paging updates the current history entry. Machine detail follows
the machine in its URL independently of the checked fleet. Its machine picker retains the
port and time range. **View all** opens the machine's all-port IP rows for the same range.

The dashboard uses URL state and the existing local selection preference. It needs no saved
profiles or schema migration. Sorting by the selected value, IP and machine ID keeps tied
rows stable on an unchanged dataset.

**Prev** and **Next** move from the page still on screen, including after a failed
request. If a saved page has disappeared, use **Go to page** to reach the last
remaining page with the same filters, or page 1 when the list is empty.
Freezing a range fixes its time boundaries. Each page reads its rows and exact
counts together. Scrapes can change retained totals, status or ordering between
requests, so a row can appear again or be missed while paging. Retention can
remove rows. Browser Back restores the numbered query and reads its current results.

### Investigating an address

Select a country in the chart, map or table to filter Attackers by that country. A map
bubble opens the whole country. Unknown locations and the combined **Other** slice have
no country link. Choose an IP to replace the prefix search with an exact match on page 1.
The other filters and sort order stay in effect. Choose a machine name for its details.
Use **Back** to return to the exact match and again to return to the previous list.
**Clear exact IP** or start a prefix search to look up other addresses.

**Recently active IPs** opens the list with the recently active status. The count reflects
current sampled activity. The list also applies your selected time range, so a frozen
range can show fewer results. **Latest measured activity** marks a reading outside the
selected range. Its IP link keeps that range and may lead to an empty list.

Use **Copy IP** beside an address or **Copy investigation link** on Attackers. The link
includes the selected machines, range, filters, sort and page. Share it only with people
who should see those details. If the browser blocks clipboard access, copy the value from
the prompt. A link preserves the query, and its results can change as data arrives.

### Year in review

**Review** in the top navigation (`#/review`, or `#/review/2026` for a given year) shows one
calendar year in UTC as a row of cards: connections opened, connection time, the busiest and
quietest recorded days, the busiest month, the peak hour, ports and machines. It follows the
machines ticked in the sidebar. Step through the cards with **Previous** and **Next**, by
swiping, or with the arrow keys while the row has focus.

Day, month, hour, port and machine figures are recorded counter changes from the minute
rollups, so they reach back only as far as `RETENTION_DAYS` kept them. The default of 365
days covers a full year. When history starts after 1 January the page says so. Days with
nothing recorded are left out of the quietest-day card, because a silent day and a collection
gap look the same.

Address, country and network cards cover addresses with measured activity in that year. The
top-address and network cards show each address's **all-time** totals, since per-address
history by period is not stored. The network card appears only when network names are known,
which needs online lookups. Cards without data are left out.

`GET /api/review?year=2026&machines=1,2` returns the figures. `year` defaults to the current
UTC year and must be a whole number from 1970 to 9999; anything else returns HTTP 400.

## Isolated real-exporter smoke tests

Run `make e2e` on Linux with Docker Compose, Bash, GNU `timeout`/`setsid`, and the repository's
Go toolchain. This opt-in test builds the dashboard and starts a fresh, uniquely named Compose
project. Dashboard, SSH tarpit and fixture-metrics ports use ephemeral **127.0.0.1-only** bindings,
so repeated and concurrent runs do not share ports, containers or data. Both dashboard enrichment
sources and exporter geography are explicitly disabled; no registered machine or live database is used.

`e2e/run.sh` installs EXIT/INT/TERM cleanup before creation, waits for its foreground process group,
then captures container logs, tears down project volumes/networks, removes remaining project-labelled
resources and checks that the project's container/volume/network inventories are empty. It never
runs a global prune. Cleanup verification failure makes an otherwise successful run fail. SIGKILL,
host power loss or an unavailable Docker daemon cannot be repaired by a shell trap; the printed
project name and retained inventory logs identify any resources requiring recovery.

Each invocation prints its log directory (a unique directory under `/tmp` by default). Set
`E2E_ARTIFACT_DIR` to choose the parent directory. Build/startup/test/container/cleanup logs,
`remaining.log`, the exporter image identity and `exporter.prom` survive teardown. Built images and
Docker build cache are retained; containers, volumes and networks are removed. For an intentionally
prebuilt test image, set `E2E_DASHBOARD_IMAGE` and `E2E_SKIP_BUILD=1`. `E2E_COMPOSE_OVERRIDE` accepts
a test-only override file; `./e2e/run.sh false` deliberately exercises assertion-failure cleanup.
All these paths keep fresh project ownership and loopback-port checks.

The daemon-free `go test ./e2e` lifecycle regression covers startup/assertion failures, INT/TERM,
teardown fallback, success and concurrent runs while preserving unrelated inventory. The optional
GitHub Actions **Run workflow → run_e2e** job runs the real harness with a 35-minute limit (including cleanup headroom) and
uploads retained logs even on failure. Normal CI continues running the daemon-free regression.

| Exporter evidence | Version / fixture | Verified scope |
| --- | --- | --- |
| [Upstream release](https://github.com/shizunge/endlessh-go/releases/tag/2026.0730.0), pinned in `e2e/exporter.env` | `2026.0730.0`, manifest `sha256:8826dad32623c503ec862f9266c1374da3f4a2821e8f9356bda5463a335b6225` | Linux amd64 real-image login/password change, scrape/attacker growth, disabled geography, and six counter-family types after connect/disconnect; exact observed metrics retained as `exporter.prom` |
| Existing parser fixtures under `internal/scrape/testdata/` | Synthetic/legacy data; upstream release unidentified | Parser regressions only; these do not establish support for another exporter release |

This is a one-release compatibility matrix, not an all-version or multi-architecture claim. When
changing the pin, update the explicit identity assertion in `e2e/smoke_test.go`, run the real stack,
and record the observed contract before extending this table. The new release flag is
`-prometheus_enabled`; the test uses that flag and `-geoip_supplier=off` explicitly.

## Resource measurements

The datastore has one SQLite writer. Retained row counts, query windows, scrape batch size and
cadence, concurrent readers, and storage affect responsiveness. No fixed machine/IP capacity or
idle-memory budget is established by the query measurements below. Reproduce the relevant
workload on your host before relying on a particular refresh or collection interval.

### Overview HTTP measurements

The [HTTP and SQLite samples](docs/benchmarks/dashboard-20261227-http.txt) compare
the default full responses with the compact requests on the same build. Each row
shows p50 / p95 in milliseconds, using nearest ranks. The top five rank by cumulative
connection time. The scrape column measures a separate concurrent write workload.

| Retained rows | Requests | Overview | Top five | 100-row scrape |
| ---: | --- | ---: | ---: | ---: |
| 10,000 | Full | 47.6 / 63.7 | 5.3 / 9.7 | 27.0 / 43.4 |
| 10,000 | Compact | 10.4 / 12.0 | 3.4 / 4.1 | 20.0 / 26.0 |
| 100,000 | Full | 567.4 / 623.3 | 60.8 / 95.1 | 26.5 / 82.4 |
| 100,000 | Compact | 111.9 / 155.0 | 27.8 / 41.4 | 22.2 / 32.2 |
| 1,000,000 | Full | 4,871.6 / 5,763.3 | 445.3 / 558.2 | 14.1 / 39.8 |
| 1,000,000 | Compact | 822.3 / 1,206.8 | 201.7 / 282.0 | 16.6 / 20.9 |

The test counts SELECTs through the SQLite driver, including session and machine
lookups. Overview went from nine to six and the top five from four to three.
At one million rows, the omitted retained-IP count, rollup sums and grouped
first-observation count took median times of 2,103, 3.8 and 1,847 ms respectively.
The redundant top-five count took 233 ms. The combined window and geography query
still took 325 ms on the compact path. Recent status and latest activity use
different time bounds. They remain separate. Median summary and top-five bodies
went from 772 and 2,573 bytes to 652 and 2,538. No database pool wait was recorded.

Run the opt-in profile with temporary disk space and loopback access. It seeds
ten machines, shared IPv4 and IPv6 addresses, undated imports, missing geography,
90 days of activity and a day of gapped rollups. No exporter is contacted.

```sh
GOMAXPROCS=4 go test -tags dashboardbench -run '^TestDashboardReadProfile$' \
  -v -count=1 -timeout=45m ./internal/api > dashboard-http.txt
```

The run used Linux/amd64, an i7-10750H, Go 1.26.11, SQLite 3.53.3 and tmpfs.
After one warmup, 20 interleaved samples per endpoint and mode cover authenticated
loopback HTTP through reading the full response body at one frozen 24h cutoff.
Query timings include reading and closing the rows. The writer test runs two
continuous HTTP readers while timing 100 `ApplyScrape` transactions per mode in
alternating 50-write blocks. Write p95 was lower at all three sizes, though the
one-million-row median rose by 2.5 ms. Results depend on workload and storage.

The [browser samples](docs/benchmarks/dashboard-20261227-browser.ndjson) separately
compare 20 pairs of Chromium runs with identical simulated network delays. They
track fetch, decoding, accepted data, DOM updates and the next paint opportunity
using two animation frames. Displayed values matched. Median first visible reading
on navigation went from 230 to 218 ms, while p95 went from 289 to 311 ms. Median
time to paint all panels was 240 ms for both versions. These measurements isolate
browser behavior and do not establish a whole-page speedup. To repeat with the
pre-change web directory saved separately and the UI test dependencies installed, run
`node e2e/dashboard-profile.mjs /path/to/previous/web web 20 > dashboard-browser.ndjson`.

### Startup and refresh measurements

The [startup browser log](docs/benchmarks/startup-20261227-browser.ndjson) compares
20 alternating pairs in Chromium at 1280 × 800. Both versions used the same frozen
fixture with 260 ms for sidebar activity, 200 ms for the chart and 65 ms for the
summary. The additional identity request took 15 ms of simulated latency.
The probe waits two animation frames after a visible reading updates. All pairs
matched on final cards, health, geography and rankings.

| First visible reading, median / p95 in ms | Previous | With independent loads |
| --- | ---: | ---: |
| Session JSON decoded to first reading | 860 / 1,084 | 385 / 973 |
| Automatic refresh on tab return | 624 / 761 | 154 / 242 |
| Machines to Overview, starting at pointer down | 346 / 488 | 150 / 225 |

Median time to paint **all** panels on the warm route rose from 347 to 366 ms.
The browser log records 87 vs 97 long tasks. These mock delays isolate sequencing.
They cannot predict performance on a particular server.

The separate [HTTP profile](docs/benchmarks/startup-20261227-http.txt) uses the
same temporary fixture and sampling method as the compact-read benchmark above.
The initial machine read now uses two SELECTs including session lookup. The five-SELECT
full list still runs in the background. Summary reads rose from six to eight SELECTs
to calculate coverage and totals independently of chart delivery. At 10k rows,
summary median / p95 rose from 26.6 / 57.0 to 163.2 / 225.1 ms. At 1m rows,
selection went from 110.4 / 151.2 to 0.6 / 0.8 ms and summary from 844.6 / 1,020.9
to 838.4 / 1,171.3 ms. The two concurrent readers cycle through selection, summary,
chart and any separate activity request. Scrape-write p95 was lower at each size.

To reproduce with the previous compact UI saved separately, run

```sh
node e2e/dashboard-profile.mjs /path/to/previous/web web 20 --startup > startup-browser.ndjson
GOMAXPROCS=4 go test -tags dashboardbench -run '^TestDashboardStartupProfile$' \
  -v -count=1 -timeout=45m ./internal/api > startup-http.txt
```

### Sharing identical geography reads

The [HTTP measurements](docs/benchmarks/geography-20261227-http.txt) compare the
same handlers with sharing off and on. Each viewer requests both geography
endpoints together for machines 2 and 3 over 24 hours. IDs change order and raw
cutoffs vary within one effective minute. One cold burst and immediate repeats
give 20 responses per endpoint at 1 and 5 viewers, 40 at 20 viewers. Every
response matched the reference JSON and map truncation flag. SELECT counts
include a session check on every request. Pool wait is summed across requests.

Each arrow runs from sharing off to on. All times are milliseconds. The hit and
shared columns show percentages of geography responses served from completed
reads and from queries already running. The last column measures a separate
phase of 20 scrapes of 100 IPs each under continuous alternating reads. These
commits invalidate the aggregates even though they fall beyond the measured range.

| Rows | Viewers | SELECTs | Hit / shared % | Countries p95 | Map p95 | Pool wait | Write p95 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10k | 1 | 120 → 43 | 95 / 0 | 9.7 → 2.5 | 7.9 → 2.5 | 0 → 0 | 53.5 → 31.9 |
| 10k | 5 | 120 → 43 | 75 / 20 | 43.6 → 8.8 | 32.9 → 5.9 | 424.2 → 5.6 | 55.6 → 40.2 |
| 10k | 20 | 240 → 83 | 50 / 47.5 | 178.5 → 15.3 | 152.0 → 12.8 | 4,961.8 → 21.8 | 105.4 → 73.5 |
| 100k | 1 | 120 → 43 | 95 / 0 | 53.5 → 3.2 | 21.0 → 3.3 | 0 → 0 | 47.1 → 59.7 |
| 100k | 5 | 120 → 43 | 75 / 20 | 242.9 → 55.2 | 232.3 → 27.0 | 2,434.3 → 33.4 | 76.2 → 46.5 |
| 100k | 20 | 240 → 83 | 50 / 47.5 | 702.5 → 46.0 | 608.1 → 17.5 | 26,499.3 → 125.5 | 217.0 → 152.9 |
| 1m | 1 | 120 → 43 | 95 / 0 | 492.7 → 1.3 | 134.3 → 9.8 | 0 → 0 | 44.2 → 59.1 |
| 1m | 5 | 120 → 43 | 75 / 20 | 1,888.8 → 369.4 | 1,575.2 → 108.2 | 19,955.8 → 5.7 | 839.4 → 144.9 |
| 1m | 20 | 240 → 83 | 50 / 47.5 | 6,631.3 → 371.7 | 6,680.4 → 96.6 | 253,260.5 → 88.6 | 3,325.8 → 47.4 |

The three entries used 5,916 accounted bytes. The responses contain just one
country and one place. The query work comes from scanning and grouping a subset
of a ten-machine fixture. Frequent writes or different selections can leave
few reusable results. The byte cap is tested separately with oversized strings
and a truncated map. These figures describe local loopback and temporary storage.
At 1m rows and 20 viewers, total measured SELECT time fell from 53.06 to
0.50 seconds across requests. The single-viewer write p95 rose at 100k and
1m rows. Part of the profile overlapped with API race tests. Three separate
100k single-viewer repeats gave 32.4 → 31.7, 22.0 → 28.7 and 24.2 → 22.2 ms.
These small samples do not establish a consistent single-viewer write benefit.

The [browser measurements](docs/benchmarks/geography-20261227-browser.txt) use
20 alternating pairs in Chromium at 1280 × 800. Both versions received the same
mock delays and one location. Only the new client received simulated hit headers.
Geography paint p95 went from 355 to 237 ms on a cold start, 78 to 76 ms on
automatic refresh and 73 to 70 ms on return from Machines. On that last route
the time to paint all panels rose from 283 to 286 ms. Request counts and JSON
sizes stayed the same. These estimates use two animation frames after an update
and measure UI work independently of SQLite.

To reproduce with the previous UI saved separately, run

```sh
GOMAXPROCS=4 go test -tags dashboardbench -run '^TestGeographyReadProfile$' \
  -v -count=1 -timeout=30m ./internal/api > geography-http.txt
GOMAXPROCS=4 go test -tags dashboardbench -run '^TestGeographyReadProfile$/^rows=100000$/^viewers=1$' \
  -v -count=3 -timeout=5m ./internal/api >> geography-http.txt
node e2e/dashboard-profile.mjs /path/to/previous/web web 20 --geography > geography-browser.txt
```

### Numbered pages and cursor evaluation

`GET /api/attackers` keeps `page` and `per_page`. A single read transaction
supplies the exact row count, distinct IP count and page details. For a deep
page, SQLite can skip fewer rows by starting at the other end of the ordering.
The inner query reverses the chosen sort and both tie-breakers, including the
placement of unknown activity dates. The outer query restores the requested
order. An expired page returns current counts and an empty array. Requests with
`counts=0` still use a single forward query. No extra index, stored cursor or
independent count refresh is required.

The [HTTP profile](docs/benchmarks/pagination-20261227-http.txt) used local,
authenticated requests on a temporary ten-machine database over 90 days,
ordered by cumulative connection time descending. Deep pages start at 75% of
the seeded rows. For each size, 20 interleaved samples per strategy include
session lookup, exact counts, detail joins, 50 rows, HTTP transfer and JSON
decoding. The test substitutes the old forward selection or a seek predicate
in the driver for comparison. The transaction and HTTP handler are common to
all three strategies. Every deep result matched, excluding the evaluation clock.

| Seed rows | First page | Deep, forward | Deep, nearer end | Deep, known cursor | Count alone, nearer end |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10k | 24 / 38 | 46 / 57 | 34 / 53 | 22 / 25 | 17 / 26 |
| 100k | 240 / 337 | 506 / 735 | 390 / 485 | 218 / 362 | 194 / 238 |
| 1m | 3,068 / 7,373 | 6,801 / 16,190 | 5,800 / 11,767 | 3,007 / 7,286 | 2,561 / 4,547 |

Values are p50 / p95 in milliseconds. On the million-row fixture the deep
page skipped 222,922 keys instead of 750,000. The response was about 23.7 kB.
The profile recorded three SELECTs per request, four on registry misses, and
zero connection-pool wait. Local CPU load varied during sampling. The last
million-row requests overlapped other checks, so tail estimates are noisy.

The cursor trial used the previous page's final sort value, IP and machine ID.
It was fastest for an adjacent deep page with an available boundary. The count
alone still took a median 2,626 ms at 1m rows. Reading the previous page to
obtain the boundary took another 5,142 ms once. A direct link has no such
boundary, and later changes to a cumulative value can move it across pages.
The production query uses the nearer end for both direct and sequential
navigation. The cursor experiment is limited to the default ranking.

The [index trial](docs/benchmarks/pagination-20261227-index.txt) added
`(trapped_seconds DESC, ip_address ASC, machine_id ASC, last_measured_activity_at)`
only to checkpointed fixture copies. It added 286,720 / 3,002,368 / 30,945,280
bytes at 10k / 100k / 1m rows. SQLite 3.53.3 chose the machine primary key and a
temporary sort in both directions with and without this index. At 1m rows,
100-IP scrape p95 changed from 64.2 to 59.4 ms for existing IPs and 50.5 to
48.9 ms for new ones. Write costs varied across sizes. The extra 10.79% storage
at 1m rows bought no change to the tested plan.

In a separate [write comparison](docs/benchmarks/pagination-20261227-writer.txt),
two viewers repeatedly opened page 1,501 at 100k rows during 40 scrapes of 100
IPs per run. Write p95 was 40.2 and 47.4 ms before, 33.9 and 42.8 ms after.
No reader returned different rows or counts for this fixed historical range.
Separate regression tests commit a scrape and a prune inside the range between
the two queries to check snapshot consistency.

The [Chromium profile](docs/benchmarks/pagination-20261227-browser.ndjson)
used 20 alternating pairs at 1280 × 800 with identical mock responses.
Table paint p95 changed from 211 to 228 ms for Next, 213 to 194 ms for Prev
and 216 to 222 ms for Back from an exact-IP view. Long tasks went from 85
to 91. The browser test estimates paint with two animation frames, with no
SQLite work. These results show mixed UI timing and unchanged request counts.

To reproduce, save the previous web directory and run

```sh
GOMAXPROCS=4 go test -tags dashboardbench -run '^TestPaginationProfile$' \
  -v -count=1 -timeout=45m ./internal/api
GOMAXPROCS=4 go test -tags dashboardbench -run '^TestPaginationIndexProfile$' \
  -v -count=1 -timeout=30m ./internal/store
GOMAXPROCS=4 go test -tags dashboardbench -run '^TestPaginationWriterProfile$' \
  -v -count=1 -timeout=8m ./internal/api
node e2e/dashboard-profile.mjs /path/to/previous/web web 20 --pagination
```

For the writer comparison, use the same `internal/api/pagination_writer_test.go`
in both source trees and run in before, after, after, before order.

### Overview rendering and pointer measurements

The sidebar keeps cards by machine ID. The attacker tables keep rows by
machine ID and IP while their layout stays the same. Refreshes still update
ages, links, colours and status labels. Chart and map frames stay mounted
while their data changes. Chart hover uses the last mouse position per
animation frame and reuses the series labels. Keyboard and tap selection
remain immediate. Resizing or scrolling invalidates the cached plot bounds.

The [Chromium measurements](docs/benchmarks/rendering-20261227-browser.ndjson)
compare six alternating pairs per fleet size on an i7-10750H with Chromium
151.0.7922.34, 1280 × 800, dark theme and reduced motion. All machines were
selected for a frozen 90-day range with 90 daily buckets. Each run refreshed
identical data, then changed the first machine’s final bucket, activity,
summary, top row and geography totals. Each refresh read the same seven
endpoints from local mock responses. No database, network or scrape timing
is included. The 1,000-machine chart response alone was 15.8 MB.

Times in milliseconds show before → after. Script and layout are medians
from the Chromium main thread. Script includes callbacks, events and promise
continuations, which can include synchronous layout. The durations overlap.
Paint estimates run from Refresh now through panel and activity completion
and two animation frames. Each six-run p95 is the largest sample. Long tasks
are browser-reported tasks of at least 50 ms across the six refreshes. A dash
means there was no such task.

| Machines | Data | Script | Layout | Paint p50 | Paint p95 | Long tasks | Longest (ms) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | unchanged | 19.8 → 7.1 | 16.1 → 1.1 | 44.8 → 27.4 | 73.7 → 29.5 | 0 → 0 | – → – |
| 10 | changed | 16.8 → 10.5 | 16.4 → 2.9 | 43.4 → 30.9 | 56.5 → 36.1 | 0 → 0 | – → – |
| 100 | unchanged | 121.5 → 18.7 | 126.3 → 2.1 | 308.5 → 44.7 | 339.6 → 45.0 | 11 → 0 | 186 → – |
| 100 | changed | 118.6 → 33.2 | 142.2 → 12.8 | 321.2 → 71.8 | 338.2 → 95.9 | 11 → 0 | 207 → – |
| 1,000 | unchanged | 967.8 → 147.7 | 1,149.9 → 15.4 | 2,629.4 → 184.1 | 3,018.7 → 218.3 | 18 → 6 | 599 → 131 |
| 1,000 | changed | 1,142.5 → 248.7 | 1,071.3 → 109.0 | 2,756.0 → 531.0 | 3,281.2 → 575.9 | 18 → 18 | 661 → 276 |

In every updated run the sidebar kept all its cards, the top table kept all
five rows and the chart slider and map outline stayed mounted. The proposed
50 ms task target remains unmet at 1,000 machines. Updating the first series
changes every stacked layer above it. Even identical responses require
decoding and checking 90,000 samples.

Each pointer run dispatched 24 synthetic mouse moves in six bursts. Two
bursts repeated the previous bucket. Plot bounds reads fell from 24 to 1
and cursor updates from 13 to 4. The test checks the final bucket and
tooltip value after every burst. The table covers the 24 changed bursts
per version and size, from dispatch to the final cursor mutation and to a
two-frame estimate of paint.

| Machines | Update p50 | Update p95 | Paint p50 | Paint p95 |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 3.2 → 16.8 | 6.1 → 19.7 | 33.3 → 33.3 | 33.4 → 33.6 |
| 100 | 14.2 → 16.9 | 15.9 → 19.0 | 33.1 → 33.1 | 33.2 → 35.8 |
| 1,000 | 155.7 → 17.2 | 186.3 → 22.2 | 181.2 → 131.6 | 214.4 → 183.1 |

At small sizes, scheduling the update can add a frame before the DOM changes.
At 1,000 machines, the full tooltip still lays out all series. Browser tracing,
machine load and synthetic event timing limit generalisation to real devices.

To reproduce with a saved copy of the earlier web directory and the pinned
Playwright installation, run

```sh
node e2e/render-profile.mjs /path/to/previous/web web 6 > rendering.ndjson
```

### Chart and port collection measurements

The [paired refresh traces](docs/benchmarks/cardinality-20261227-chart.txt) use Chromium
151 at 1280 × 800 on a Linux i7-10750H with four Go processors. One viewer refreshed
128 machines over 90 days with one covered minute per machine per day. A concurrent
writer applied 100-IP scrapes to a temporary SQLite database with a 10 ms pause between
writes. Two fresh processes per version ran in opposite order, each with one warmup and
20 measured refreshes. The chart used 862 CSS pixels. Median and nearest-rank p95
below pool 40 refreshes per version. Paint is estimated two frames after the view and
sidebar update. The chart element count includes its accessible table.

| Measurement | Previous | Bounded chart |
| --- | ---: | ---: |
| Series / displayed points | 128 / 11,520 | 1 / 90 |
| Median chart JSON bytes | 2,726,009 | 23,093 |
| Chart card elements | 12,564 | 505 |
| Fetch to decoded text, ms (median / p95) | 161.2 / 190.6 | 101.7 / 110.2 |
| JSON parse, ms | 4.4 / 7.3 | 0.1 / 0.1 |
| Refresh to paint, ms | 229.1 / 252.6 | 148.0 / 164.4 |
| Renderer task time, ms | 90.1 / 152.3 | 26.9 / 34.7 |
| Go process CPU per refresh interval, ms | 394.8 / 444.8 | 295.5 / 329.4 |
| Go process RSS, KiB | 46,606 / 50,444 | 39,924 / 213,800 |
| SQLite pool wait per interval, ms | 8.6 / 14.2 | 9.3 / 19.4 |

CPU includes overlapping writes. Shorter intervals include fewer writes. Peak RSS with
setup was 221,164 / 220,304 KiB across the two versions. Early samples raised the new
RSS p95. Write p95 rose from 16.9 to 20.9 ms and from 18.3 to 18.8 ms in the two pairs.
These measurements show a smaller chart and faster browser updates on this fixture.
They do not establish lower peak memory or faster writes. Exact readings still require
processing source data. A read snapshot covers all batches, each sized for at most
512 machines and 32,768 source points for the supported API ranges.

The [collection samples](docs/benchmarks/cardinality-20261227-ports.txt) use 4,096
synthetic IPv6 addresses and 8,192 parsed client counters plus four aggregate families
per port. Each sample advances the counters. Collection includes parsing, applying the
snapshot and recording success on temporary SQLite storage. Process CPU and peak RSS
also include fixture generation and warmup. Each pair ran twice in opposite order.
The isolated coverage figures are medians of five trials.

| Ports | Coverage only, µs before → after | Full collection median, ms (pass 1) | Full collection median, ms (pass 2) |
| ---: | ---: | ---: | ---: |
| 1 | 141.6 → 3.2 | 619.3 → 642.7 | 676.2 → 754.2 |
| 16 | 2,512.7 → 65.8 | 654.5 → 654.6 | 716.6 → 741.5 |
| 128 | 29,182.1 → 420.6 | 751.9 → 794.6 | 739.5 → 729.1 |

Grouping avoids repeated scans of client state. Full collection showed no consistent
speedup. Peak process RSS ranged from 38,736 to 40,828 KiB. Worker counts and the
SQLite connection pool are unchanged.

Run on Linux with the UI test dependencies and Chromium installed. To compare with
the earlier source, copy only `internal/api/chart_profile_test.go`, `e2e/chart-profile.mjs`
and `internal/scrape/port_cardinality_test.go` into that checkout. Run the first two
profiles on both versions. The final benchmark includes both coverage strategies.

```sh
export GOMAXPROCS=4
go test -tags dashboardbench,browserbench -run '^TestChartRefreshProfile$' -v -count=1 -timeout=5m ./internal/api
go test -c -o /tmp/endlessh-ports.test ./internal/scrape
for ports in 1 16 128; do
  /usr/bin/time -f 'user=%Us system=%Ss wall=%es peak_rss=%MKiB' \
    /tmp/endlessh-ports.test -test.run '^$' -test.bench "^BenchmarkClientSeriesCollection$/^ports=$ports$" \
    -test.benchtime=21x -test.benchmem
done
go test ./internal/scrape -run '^$' -bench '^BenchmarkPortCoverage$' -benchmem -benchtime=300ms -count=5
```

### Reproducing retained-row query measurements

`internal/store/queries_benchmark_test.go` generates disposable 10k/100k/1m attacker-row
fixtures without polling machines. Each has ten machines, half its rows on one machine, 20% of
rows sharing IPs in pairs, country aliases, missing geography, and activity spread over 90 days.
The generated age/machine pattern concentrates the 24-hour population on machine 1; the 90-day
page cases span all ten. This is one skewed workload, not a sample of every fleet distribution.
Enrichment progress starts empty (a fresh backfill backlog). The fixture focuses on attacker
queries; it does not seed a full historical rollup/counter archive.
It compares the existing schema-12 IP index with a temporary test-only index removal. No migration
is added by this performance change, and no production index is removed.

Run on an otherwise quiet host, retaining output outside temporary databases:

```sh
GOMAXPROCS=4 go test ./internal/store -run '^$' \
  -bench '^BenchmarkDashboardQueries$' -benchtime=20x -count=1 -v -timeout=45m \
  > query-bench.log 2>&1
```

Use `/rows=100000$/ipindex=true$/page-` after the benchmark name to select just the indexed
100k page cases. Set `DASHBOARD_BENCH_WIDE_PAGE=1` to compare the former wide-row sorting strategy
against current narrow-key page selection. Both include total/distinct counts and
full detail decoding. Page order is sort value (requested direction), canonical IP text ascending,
then machine ID ascending. The numbered endpoint now uses the nearer end as
described above. The historical measurements below use forward OFFSET.
Narrow-key selection fetches full details after sorting keys. It improves the measured million-row
deep-page workload, with a small-dataset latency tradeoff described below. API fields and page numbers are
unchanged. A complete order stabilizes ties in an unchanged dataset;
it does not freeze pages while scrapes or retention change the data.

Output includes SQLite query plans, first-operation latency after reopening SQLite connections,
warm p50/p95 operation latency, Go allocations, database bytes and WAL file growth. Reopening does
not evict OS caches, so “first” is not a physical cold-disk measurement. WAL file growth is an
allocated-file high-water change, not total bytes written; automatic checkpoints can make growth
zero. Explicit final truncating checkpoints are outside timed operations. Go allocations exclude
fixture setup and are not RSS or SQLite page counts; concurrent-case allocations include the writer.
Twenty samples give a rough percentile, not a stable tail-latency or capacity guarantee.

Scrape cases use real `ApplyScrape` transactions for 100 existing or new attacker rows and one
aggregate counter baseline (no network/parser work or full client-series baseline load). A separate
stress case runs overview reads with a 100-row writer paused one millisecond
between commits and reports read and write percentiles. This is deliberately more frequent than
typical polling. The keyset probe returns keys only, has a supplied cursor and omits counts, detail
fetches and cursor discovery; it evaluates sequential navigation, not an equivalent page-number API.
Shared/as-of reads across browser requests would require a separate consistency contract; this change adds
no cache or cross-request snapshot and preserves current independent-read semantics.

### Observed query results (2026-11-06)

These observations used Go 1.26.10, modernc SQLite 3.53.3, an Intel i7-10750H with
`GOMAXPROCS=4`, WAL / `synchronous=NORMAL`, and `/tmp` on tmpfs. They are not persistent-disk,
HTTP response-time or low-memory-host guarantees. Setup was excluded; timed benchmark runs were
serial. Raw measurements, allocations, first-read times and plans are retained in the
[baseline log](docs/benchmarks/queries-20261106-baseline.txt) and
[narrow-key log](docs/benchmarks/queries-20261106-narrow.txt).

Page results below include counts, 50 returned rows, and detail decoding; deep pages start at
75% of the fixture. All times are **median / p95 in milliseconds**, with the existing IP index.
The baseline predates explicit machine-ID tie-breaking; the final query and wide-row reference
both specify it. Sample percentiles are observations, not statistical confidence bounds.

| Rows | First page: before | First page: narrow keys | Deep page: before | Deep page: narrow keys |
| --- | ---: | ---: | ---: | ---: |
| 10,000 | 18.9 / 20.3 | 29.7 / 31.2 | 47.0 / 48.9 | 59.7 / 79.4 |
| 100,000 | 188.9 / 214.2 | 224.3 / 305.9 | 626.4 / 748.1 | 645.5 / 919.2 |
| 1,000,000 | 2,335.0 / 2,723.0 | 2,268.0 / 2,841.0 | 10,867.0 / 12,363.0 | 5,929.0 / 7,041.0 |

Narrow-key selection reduced the million-row deep-page median by about 45% and p95 by about 43%.
It is not universally faster: at 10k rows the deep-page median increased by about 13 ms; at 100k
rows it was roughly flat, with a worse observed p95. First-page results also varied. The retained
change targets the costly million-row deep page without a new index or write path. OFFSET and
exact counts still scale with retained rows; no cursor API, cache or cross-request snapshot is added.

The full IP index was already delivered by schema 12 (FIX-019). This task measured its value
rather than adding a duplicate. The following compares temporary fixtures with that index removed
against the same schema with it present. IP-update and 100-new-row write times are median / p95 ms.

| Rows | IP update: no index → indexed | Extra database bytes (MiB / %) | 100 new rows: no index → indexed |
| --- | ---: | ---: | ---: |
| 10,000 | 10.6 / 12.0 → 0.068 / 0.166 | 0.22 / 9.2% | 13.9 / 14.9 → 14.8 / 19.8 |
| 100,000 | 200.1 / 280.9 → 0.076 / 0.117 | 2.32 / 9.5% | 15.3 / 16.5 → 16.6 / 19.3 |
| 1,000,000 | 4,537.0 / 4,838.0 → 0.101 / 0.157 | 24.22 / 9.6% | 21.6 / 25.2 → 18.8 / 21.6 |

Plans change from a full attacker-index scan to a search using `idx_attackers_enrichment_ip`
with `ip_address=?`. This measured lookup benefit supports retaining the index despite its roughly
9–10% fixture-size overhead. Write latency did not show a uniform direction across sizes;
20 samples do not establish an insert-throughput guarantee. This task adds no DDL or write changes.
At 1m rows, the 100-existing-row write series grew the allocated WAL file by about 1.87 MiB in both
index modes; the subsequent new-row series grew it by zero because the file was already allocated.
Final truncating checkpoints returned WAL size to zero. These are file-growth figures, not write volume.

The indexed million-row overview and country summary remained slow (medians about 4.8 s and
2.0 s). Narrow-key pagination does not improve those queries. Go allocation size for the million-row
deep page stayed near 87 KiB/op with 1,492 allocations/op; SQLite work and temporary sorter storage
are not measured by that figure. Use the full logs and your own workload before choosing refresh
intervals or storage. Physical cold-cache/durable-disk tests and broader fleet distributions remain
unmeasured; no universal machine/IP capacity is asserted.

## Security posture

- **Authentication required by default.** No unauthenticated access to attacker data or machine
  configuration. Argon2id password hashing, server-side sessions, forced password change on first
  login, login rate limiting, CSRF tokens on every mutating request, and a `'self'`-only CSP.
- **Scrape targets are SSRF-vetted** on every add and edit, and again at scrape time. Host syntax,
  port range, and path are validated; DNS is resolved and the result checked before dialing, and the
  vetted IP is the one actually dialed, so a DNS answer that changes afterwards cannot redirect the
  request. Loopback, link-local (`169.254.0.0/16` and `fe80::/10`, which covers cloud metadata at
  `169.254.169.254`), multicast, and unspecified addresses are rejected, as are `0.0.0.0/8`,
  `192.0.0.0/24` and the metadata endpoints outside link-local (`100.100.100.200`,
  `fd00:ec2::254`). A NAT64 address (`64:ff9b::/96`) is judged by the IPv4 address inside it, so
  it cannot reach anything that address would be refused. Redirects are never followed; response
  size and time are capped.
- **Documented deviation: RFC1918 private ranges are allowed by default.** The original security
  requirement said to block "arbitrary internal addresses", but home-lab and single-host tarpits on
  private LANs are the primary use case for this tool, and blocking private ranges would break it.
  Shared address space (`100.64.0.0/10`, where Tailscale puts its nodes) and the benchmarking range
  (`198.18.0.0/15`) are treated the same way.
  Set `SCRAPE_BLOCK_PRIVATE=true` if all your targets are public and you want the tighter posture.
  Anything you genuinely need — including loopback for a tarpit on the same host — can be permitted
  precisely with `SCRAPE_ALLOWLIST_CIDRS` instead of relaxing the rule globally.
- **Container hardening**: `gcr.io/distroless/static-debian12:nonroot` pinned by digest, no shell and
  no package manager in the image, runs as uid 65532, `read_only: true` root filesystem,
  `cap_drop: [ALL]`, `no-new-privileges`, and `/data` as the only writable path.
- **No phone-home by default, one opt-in exception**: out of the box the only outbound connections
  the container makes are the scrapes to the machines you registered. Setting `GEOIP_ONLINE=true`
  adds one more — unplaced attacker addresses sent to the configured provider (HTTP by default), rate-limited, with
  private and loopback addresses never sent and redirects never followed. It is off unless set, and
  when it is on the container says so in a startup warning naming only the host and transport. There is no
  telemetry, no update check, and no external asset; the `'self'`-only CSP is the runtime tripwire if
  that ever regresses.
- **SQL safety**: parameterized statements only; machine names and labels are user-supplied.
- **Dependency hygiene**: a short, justified dependency list, with `govulncheck` in CI.

## Testing a machine before you add it

The **Add machine** and **Edit machine** dialogs carry a **Test connection** button. It runs one
bounded read against the typed host using the scheduled scraper's address policy, redirect refusal,
response-size limit and parser. It does not save a machine or poll registered targets as part of this test.

The response separates `reachable` (an HTTP response arrived), `exposition_valid` (the complete
bounded response was accepted by the dashboard, including supported type/value checks) and
`endlessh_evidence`. Valid metrics with no supported samples are **inconclusive**: an unrelated
runtime metrics service and a fresh, childless Endlessh exporter can look identical. Saving remains
available; check the target rather than treating the result as verified product identity.

One to five supported sample families give **partial** evidence; all six give **compatible** evidence
for the supported metric contract. Missing families can be normal before traffic or a disconnect.
These states do not authenticate product/version identity or infer a tarpit version from `go_info`.
Family diagnostics include only the six known names, observed counter/untyped types and sample
counts, without raw labels. The pinned exporter compatibility evidence is described in
[Isolated real-exporter smoke tests](#isolated-real-exporter-smoke-tests).

The legacy address, counts, reported ports and `geoip_enabled` fields remain; that last field means
usable country labels were observed, not that exporter GeoIP configuration was verified. Per-IP
samples are cumulative and do not establish active sessions. Wrong types, malformed/oversized
responses and transport failures still fail the test; reached-but-invalid responses are distinguished
from connection failures. Registration remains independent of testing.

### Following collection progress

The Machines page shows progress for the machine you just saved or the only registered
machine. Open any machine to see the same steps. They cover the current endpoint across all
ports and retained history, independent of the chart range. The list refreshes automatically.

1. **Saved** confirms registration. Enable scraping in Edit to start scheduled collection.
2. **Scrape attempted** means a scheduled attempt was recorded. If it failed, review the
   error and check the host, Prometheus port and metrics path in Edit.
3. **Successful observation** means a scheduled scrape succeeded. An empty response can
   still parse successfully. If traffic is expected, use **Test connection** in Edit and
   check the reported families. Aggregate counters supply machine totals. Per-IP counters
   supply client details. An unrelated metrics service can also return a valid response.
4. **Baseline stored** means there is a counter reading to compare against, even if zero.
   Initial per-IP totals can include imported history with an unknown activity time.
   Find those rows in Attackers under **Activity time unknown**.
5. **Measured growth** means a later scrape recorded a positive change in a machine or
   per-IP counter. A successful baseline with no later growth is normal. A missing sample,
   failed scrape or stale reading cannot confirm that traffic stopped.

The existing `GET /api/machines` list adds a `collection` object per machine. `baseline` reports
a retained raw counter. `sampled` checks for a counter updated in the last successful scrape's
second. `undated_ips` flags imported or legacy rows still awaiting measured activity.
`measured_growth` uses retained positive rollups or measured client activity. An endpoint
edit resets progress while preserving older history. In the edit minute the dashboard uses
per-generation port records for aggregate growth and ignores IP timestamps in the exact
second of the edit because they cannot distinguish endpoints. Retention can remove evidence.
The connection test never advances these steps.

## Troubleshooting

### A machine shows "down"

Three consecutive scrape failures produce `down` for an enabled machine. An earlier failure
can show as `degraded`, `stale` or no successful scrape yet. Check **Latest scrape failed**
and read the machine's error first. Then, from a host that can reach the
target:

```bash
curl -fsS http://TARPIT_HOST:2112/metrics | head -20
```

- Empty or connection refused: the tarpit is not running with `-prometheus_enabled`, or it is bound
  to `127.0.0.1` on its own host, or the port is not published from its container.
- Works from your laptop but not from the dashboard: it is a network path or firewall issue between
  the two containers or hosts, not a dashboard problem. Two containers on the same Docker network
  can address each other by service name.
- Error text mentions a blocked address: your target resolves to loopback, link-local, or (with
  `SCRAPE_BLOCK_PRIVATE=true`) a private range. Allow exactly what you need with
  `SCRAPE_ALLOWLIST_CIDRS`.

History is never discarded because a machine went down. When it comes back, scraping resumes and the
status returns to `ok`; the gap stays visible in the charts.

### No data appearing

- Check [collection progress](#following-collection-progress). The first reading of each
  counter establishes a baseline. A fresh exporter can have no supported samples yet.
  A later reading of the same counter is needed to measure growth.
- Check that the machine is scraped (**Scrape this machine** in Machines → Edit) and ticked in
  the **Machines** sidebar. On a narrow screen the sidebar opens from the button beside the logo.
  Nothing ticked means no machine is reported on, and the page offers **Select all**. A fresh
  browser starts with every registered machine ticked, disabled ones included.
- Check the selected time window. A 24h window on a tarpit that was down all day looks identical to
  a broken dashboard.

### Forgotten password

The runtime image has no shell, so recovery is done against the database file with a throwaway
container. Clearing the user rows makes the app re-seed from `ADMIN_PASSWORD` at the next start,
with the forced-password-change flow active again:

Set a new `ADMIN_PASSWORD` in `.env` first, then find your data volume and clear the user rows:

```bash
docker volume ls --filter name=endlessh-data
```

```bash
docker compose stop dashboard
```

```bash
docker run --rm -v endlessh-dashboard_endlessh-data:/data alpine sh -lc \
  'apk add --no-cache sqlite >/dev/null && sqlite3 /data/endlessh.db "DELETE FROM sessions; DELETE FROM users;"'
```

```bash
docker compose up -d dashboard
```

The volume is named after the directory you ran `docker compose up` in, so substitute whatever
`docker volume ls` reported above. If you swapped the named volume for a bind mount, use
`-v "$PWD/data:/data"` instead.

Take a backup before doing this if the data matters to you — **Settings → Backups** has a
**Back up now** button, and the file can be downloaded from there.

### GeoIP labels are empty

Blank country and location are a supported, normal state, not an error — the UI hides those columns
rather than showing placeholder text. Causes, in order of likelihood:

- The monitored host runs without `-geoip_supplier` (the upstream default is `off`) and you have not
  set `GEOIP_MMDB_PATH` here. Do one or the other.
- `GEOIP_MMDB_PATH` is set but the file is not actually mounted, is not readable by uid 65532, or is
  a Country database where a City database is expected — the file must be a MaxMind GeoLite2
  `.mmdb`. Check the startup logs and the GeoIP status shown on the Settings page.
- Rows recorded before you mounted the database are filled in by the backfill worker, not instantly:
  it sweeps once a minute, up to 100 eligible addresses at a time; recorded misses do not block older IPs.
- The address is private, loopback or link-local. Nothing can place those, by design.
- Some public IPs are genuinely absent from GeoLite2. That is a gap in the database; only the opt-in
  online lookup (`GEOIP_ONLINE=true`) will fill it, and nothing is fetched online while it is off.

## Building from source

Source builds require **Go 1.26.12** on the 1.26 line, or a newer release line at a patch
level that carries the same security fixes. CI and the digest-pinned Docker builder use
**Go 1.26.12** and disable automatic toolchain switching so the compiler is explicit. The
`go.mod` minimum refuses older 1.26 compilers; when choosing another release line, check its
corresponding security patch level rather than relying only on that minimum.

```bash
go version
make build
go version -m bin/endlessh-dashboard
```

The last command reports the compiler embedded in the binary. CI checks this metadata for both
the local build and the binary extracted from the container image, alongside the existing tests
and image-size gate. `make docker-build` uses the pinned builder without requiring a local Go
installation.

Go 1.26.12 includes the fixes referenced in
[GO-2026-6609](https://pkg.go.dev/vuln/GO-2026-6609),
[GO-2026-6608](https://pkg.go.dev/vuln/GO-2026-6608),
[GO-2026-6809](https://pkg.go.dev/vuln/GO-2026-6809),
[GO-2026-6859](https://pkg.go.dev/vuln/GO-2026-6859), an HTTP/1 server crash that is reachable
from this server's request path, and
[GO-2026-7039](https://pkg.go.dev/vuln/GO-2026-7039), a multipart header memory issue on the
path the signed-in backup upload uses. Four more standard-library advisories fixed in the same
release were also reachable from this code: GO-2026-7037, GO-2026-7049, GO-2026-7051 and
GO-2026-7052. Go's standard library is compiled into this
static binary: updating the host's Go installation or only the runtime base image does not patch
an existing binary. Rebuild and redeploy the dashboard, or install a release verified to contain
the patched compiler. This compiler update changes no database schema or configuration.

## Versions and upgrading

The versioned reference for this release is `ghcr.io/aiulian25/endlessh-dashboard:1.7.0`:

```yaml
image: ghcr.io/aiulian25/endlessh-dashboard:1.7.0
```

The quick start references `ghcr.io/aiulian25/endlessh-dashboard:latest`, a mutable tag. Verify
its platform manifest and compiler provenance before deployment; this checkout's CI builds and
tests an image but contains no release-publishing workflow. A version-looking tag is not proof of
immutability: for reproducible deployment, choose and record a verified platform/index digest, and
use `image: ghcr.io/aiulian25/endlessh-dashboard@sha256:<verified-digest>` in Compose after replacing
the placeholder with that digest. Do not infer image size or architecture support from a tag name.

Startup migrates the database forward automatically. Migrations are **not all additive**:
`0002_drop_distinct_ips.sql` drops a column, and later migrations transform identities and metadata.
There are no down-migrations. Take and download a verified backup **before every upgrade**, including
patch upgrades that contain schema changes, and retain the matching previous image/binary plus its
configuration. Backups are stored on the data volume, so copy them off-host.

Before upgrading, read the relevant migration and restore notes and budget for temporary database
copies. Replacing the image with an older version does not reverse schema or data transformations;
newer/unsupported schemas are rejected. A downgrade requires an appropriate **pre-upgrade backup**
and compatible older binary. Restore replaces the entire database, including accounts and all
machines' history, reverting later changes; it is not a per-machine merge. The restore verifier
checks compatibility and upgrades disposable copies of supported older schemas. Follow
[Backups and restore](#backups-and-restore) for the journaled replacement/recovery protocol and its
filesystem limits. Disable a machine to preserve history; deleting it cascades its stored data.

## Credits

This dashboard watches somebody else's tarpit. The tarpits deserve the credit:

- **[endlessh](https://github.com/skeeto/endlessh)** by Chris Wellons (skeeto) — the original SSH
  tarpit, and the idea this whole thing rests on: answer a scanner with an endless SSH banner and
  let it sit there.
- **[endlessh-go](https://github.com/shizunge/endlessh-go)** by shizunge — the Go implementation
  that adds the Prometheus metrics this dashboard reads. Without its `/metrics` endpoint there
  would be nothing to show. It is treated strictly as a black-box source; nothing here modifies or
  redistributes it.

The world map outline is derived from [Natural Earth](https://www.naturalearthdata.com/) public
domain vector data, projected once and embedded, so the map needs no tile server and no request
that could tell anyone who is looking at your dashboard.

## Licence

MIT — see [LICENSE](LICENSE).

### Keyboard focus and mobile navigation

Background redraws restore the same sidebar link, table sort/pagination control or machine action
when it still exists; otherwise focus moves to the region heading or the region itself. A focused chart or map keeps its
inspected content until focus leaves that region, while other panels continue updating. Editing
fields, dialogs and machine reordering retain their existing refresh pause. Route navigation focuses
the main heading; changing the selected machines keeps focus on the selection control. Search has a
visible container focus ring. A successful retry moves focus to a heading before hiding its button.

The layout uses the full width of the window. Once a page is scrolled 400px down, a Back to top
button appears in the bottom-right corner; it returns to the top (instantly under reduced motion)
and focuses the main heading, as route navigation does.

At widths up to 900px the Machines drawer is modal: opening focuses Close machines, Tab stays
inside, and Escape, Close or the scrim returns focus to the opener. Following a machine link closes
it and focuses the route heading. Background controls are inert while it is open. Desktop sidebar
navigation remains nonmodal. Tables retain their columns and horizontal scrolling at narrow widths.

The local Chromium suite covers desktop, 900px and 520px keyboard paths, 200% CSS zoom with long
IPv6/country/organisation content, long errors, chart/map text alternatives and reduced motion.
Rendered dark/light focus-to-card contrast is 5.40/5.35:1; main text is 13.30/16.42:1 and muted
text is 5.60/5.59:1. These representative measurements are not a complete WCAG conformance audit.
Manual screen-reader testing, other browser engines and browser-toolbar zoom remain unverified.
