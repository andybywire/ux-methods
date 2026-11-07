# UX Methods KG Infrastructure

This document describes the **production** deployment of the UX Methods knowledge graph: where Fuseki lives, how it's exposed, how authentication works, which datasets exist, and the operational backlog. For **local** development (Protégé, IRI conventions, named-graph strategy), see [README.md](README.md). For broader project context, see the root [CLAUDE.md](../CLAUDE.md).

## Topology

```mermaid
flowchart LR
  subgraph Authoring
    Sanity[(Sanity CMS<br/>content lake)]
  end

  subgraph Build["Build pipeline (local / CI)"]
    Exporters["graph/scripts/<br/>io-taxonomy-export.js<br/>method-export.js"]
  end

  subgraph Pi["Raspberry Pi (home)"]
    direction TB
    CF[Cloudflare Tunnel]
    Nginx["nginx reverse proxy<br/>X-API-Token gate on /data + /update"]
    Docker["Apache Jena Fuseki<br/>Docker container"]
    TDB2[("TDB2 store<br/>named graphs")]
    CF --> Nginx --> Docker --> TDB2
  end

  subgraph Site["Frontend"]
    Astro["Astro site<br/>uxmethods.org / preview.uxmethods.org"]
  end

  Sanity -->|GROQ| Exporters
  Exporters -->|GSP PUT<br/>X-API-Token| CF
  Sanity -->|GROQ| Astro
  Astro -->|SPARQL POST<br/>/ds/query| CF
```

Public hostname: `fuseki.uxmethods.org` (Cloudflare Tunnel terminating to nginx on the Pi). See [Cloudflare Tunnel](#cloudflare-tunnel) for how that connector is installed and upgraded.

## Cloudflare Tunnel

The public hostname is served by a **single `cloudflared` connector** on the Pi (`pi5`, Ubuntu, `arm64`). There is no second replica and no containerized connector — the only container on the host is Fuseki itself.

The tunnel is **locally managed**: ingress rules live on disk, not in the Cloudflare dashboard.

| Thing         | Location                                                                 |
| ------------- | ------------------------------------------------------------------------ |
| Binary        | `/usr/bin/cloudflared` (`/usr/local/bin/cloudflared` is a symlink to it)  |
| systemd unit  | `/etc/systemd/system/cloudflared.service`                                 |
| Tunnel config | `/etc/cloudflared/config.yml`                                             |
| Credentials   | `/home/andy/.cloudflared/<tunnel-uuid>.json` plus `cert.pem`              |

Tunnel name: `fuseki-tunnel`. The unit runs:

```
ExecStart=/usr/bin/cloudflared --no-autoupdate --config /etc/cloudflared/config.yml tunnel run
```

Ingress is deliberately minimal — one hostname to nginx over **plain HTTP**, then a catch-all:

```yaml
ingress:
  - hostname: fuseki.uxmethods.org
    service: http://localhost:80
  - service: http_status:404
```

Because the origin is plain HTTP, advisories about cloudflared's origin-certificate trust store (such as the October 2026 eMudhra weak-key issue) need no origin-side change here — only the connector upgrade itself.

> **Note — credentials path.** The service runs as root but reads its credentials from `/home/andy/.cloudflared/`. It works, but it couples the tunnel to that home directory's continued existence and permissions.

### Upgrading cloudflared

**cloudflared was installed from a downloaded `.deb`, not from Cloudflare's apt repository.** `apt policy cloudflared` lists only `/var/lib/dpkg/status`, and `sources.list.d/` holds only `docker.list` and `ubuntu.sources`. The consequence is easy to trip over: **`apt upgrade` will never update cloudflared** and will cheerfully report nothing to do. Together with `--no-autoupdate` in the unit, upgrades are entirely manual.

The package owns only `/usr/bin/cloudflared`. The systemd unit, `config.yml`, and credentials all sit outside it and survive an upgrade untouched — which also means installing the package does **not** restart the daemon for you.

Download and inspect before installing:

```bash
mkdir -p ~/cloudflared-upgrade && cd ~/cloudflared-upgrade
curl -fsSL -O https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64.deb
dpkg-deb -f cloudflared-linux-arm64.deb Package Version Architecture
```

Install, restart, verify:

```bash
sudo dpkg -i ~/cloudflared-upgrade/cloudflared-linux-arm64.deb
sudo systemctl restart cloudflared
cloudflared --version
journalctl -u cloudflared -n 30 --no-pager   # expect ~4 "Registered tunnel connection"
```

Then confirm the whole path — tunnel → nginx → Fuseki — actually answers:

```bash
curl -s 'https://fuseki.uxmethods.org/ds/query?query=ASK%20%7B%7D' \
  -H 'Accept: application/sparql-results+json'
# {"head":{},"boolean":true}
```

Rollback is the previously installed `.deb`, kept in `~`:

```bash
sudo dpkg -i ~/cloudflared.deb && sudo systemctl restart cloudflared
```

A restart drops in-flight connections and takes seconds. Since `/ds/query` is read-only and consumed by Astro at build time, the only thing worth avoiding is upgrading during a site build or an exporter push.

## Fuseki datasets

### `/ds` — active production dataset

This is the dataset queried by the Astro site and written to by the export scripts. Contains the SKOS IO taxonomy (in its named graph) and method relationship data.

**⚠️ Important: `/ds` was created via the Fuseki web UI, not via a hand-written config.** As a result:

- Fuseki auto-generated `ds.ttl` inside a Docker volume.
- The auto-generated config lives at `/var/lib/docker/volumes/jena-fuseki-inf_fuseki-config/_data/ds.ttl` on the Pi.
- The hand-maintained `config.ttl` in `/home/andy/jena-fuseki-inf/` **does not** define `/ds`.

This is why historically `/ds` worked while `/ds-owl` and `/ds-rdfs` existed but were empty: only `/ds` had data loaded. Promoting `/ds` into version-controlled config is on the cleanup backlog (see below).

### `/ds-owl` — experimental, currently empty

OWL inference dataset configured in the hand-written `config.ttl`. Uses `ja:reasonerURL <http://jena.hpl.hp.com/2003/OWLFBRuleReasoner>`. Backed by `/opt/fuseki/databases/owl`.

### `/ds-rdfs` — experimental, currently empty

RDFS inference dataset, also in `config.ttl`. Uses `ja:reasonerURL <http://jena.hpl.hp.com/2003/RDFSExptRuleReasoner>`. Backed by `/opt/fuseki/databases/rdfs`. Note that plain RDFS inference does **not** apply OWL property chains — for the upstream/downstream entailments defined in `uxmethods-core.ttl`, an OWL-capable regime is required.

## Endpoints

Live conventions on `/ds`:

| Endpoint        | Purpose                                  | Auth required        |
| --------------- | ---------------------------------------- | -------------------- |
| `/ds/query`     | SPARQL read (used by Astro at build time)| No                   |
| `/ds/update`    | SPARQL update                            | Yes (`X-API-Token`)  |
| `/ds/data`      | Graph Store Protocol (PUT/POST/DELETE)   | Yes (`X-API-Token`)  |

Astro currently POSTs to `https://fuseki.uxmethods.org/ds/query` (see `astro/src/pages/method/[slug].astro`). Earlier notes referred to `/ds/sparql`; the live convention is `/ds/query`. Standardizing endpoint naming is on the cleanup backlog.

## Named graphs and the default graph

The IO taxonomy is stored in the **named graph** `https://uxmethods.org/taxonomies/io` — the IRI intentionally matches the SKOS concept-scheme IRI.

The `/ds` dataset does **not** have `tdb2:unionDefaultGraph` enabled. Triples in named graphs are therefore **not** visible from the default graph, and queries that need taxonomy triples must wrap their patterns in `GRAPH <…> { … }`. See [ADR 0003](../docs/decisions/0003-explicit-graph-clauses.md) for the decision rationale.

## Authentication

**Read endpoints (`/ds/query`)** are unauthenticated.

**Write endpoints (`/ds/data`, `/ds/update`)** are gated at the nginx layer by a custom header:

```nginx
if ($http_x_api_token != "<token>") {
    return 403;
}
```

Clients must send:

```
X-API-Token: <token>
```

The `graph/scripts/io-taxonomy-export.js` script reads `FUSEKI_API_TOKEN` from the local environment and sends the header.

> **Historical note — Basic Auth.** Early setup attempted standard HTTP Basic Auth, which silently failed because nginx was not configured with `auth_basic`. The current `X-API-Token` scheme replaced that approach. If you see write requests returning 403 and your client is sending `Authorization: Basic …`, that's the trap — switch to `X-API-Token`.

## Graph Store Protocol (GSP)

GSP — the SPARQL 1.1 Graph Store HTTP Protocol — is used to replace named graphs wholesale by HTTP PUT. The `FUSEKI_GSP_ENDPOINT` environment variable points at `/ds/data` on the live server.

Live pattern used by `io-taxonomy-export.js`:

```
PUT https://fuseki.uxmethods.org/ds/data?graph=https://uxmethods.org/taxonomies/io
Content-Type: text/turtle
X-API-Token: <token>
```

A successful PUT replaces the entire named graph with the request body.

## URI policy

- **Taxonomy (SKOS):** hash URIs — `https://uxmethods.org/taxonomies/io#<conceptId>`
- **Ontology terms:** slash URIs — `https://uxmethods.org/ontologies/uxmethods-core#…` (see live ontology for current namespace; the legacy `…/ontology/…` namespace appears in some places and is part of the cleanup work)
- **Method instances:** slash URIs — `https://uxmethods.org/method/<Slug>`

The mixed hash/slash strategy is intentional. See [ADR 0002](../docs/decisions/0002-uri-policy-hash-vs-slash.md).

## RDF push pipeline

Stack used by the exporter scripts (`graph/scripts/`):

- `@sanity/client` — GROQ queries against Sanity
- `n3` — Turtle serialization
- `dotenv` — local config

The scripts support dry runs (`DRY_RUN=1`), writing Turtle to disk under `graph/build/`, and Graph Store Protocol PUTs to Fuseki. See [README.md](README.md) for invocation.

## Cleanup backlog

Tracked here so it stays visible. Items are ordered roughly by leverage, not urgency.

- [ ] **Promote `/ds` into version-controlled config.** Move dataset config out of the auto-generated `ds.ttl` (Docker volume) and into the hand-maintained `config.ttl` in `/home/andy/jena-fuseki-inf/`. Eliminates the "config invisible in Git" surprise.
- [ ] **Standardize endpoint naming.** Confirm `/ds/query` is the canonical read endpoint and update any drifted references (older notes mention `/ds/sparql`).
- [ ] **Decide `unionDefaultGraph`.** Current stance: keep `false`, require explicit `GRAPH` clauses (see [ADR 0003](../docs/decisions/0003-explicit-graph-clauses.md)). Revisit when query ergonomics start to bite.
- [ ] **Decide the fate of `/ds-owl` and `/ds-rdfs`.** Both are empty today. Options: keep for future inference experiments, remove to simplify, or rebuild later when needed. Default for now: leave alone unless Pi resources get tight.
- [ ] **Harden the security model.** Static shared token in nginx works but is coarse. Candidates: nginx Basic Auth, Cloudflare Access, a dedicated admin hostname, or a per-purpose service token (e.g. a GitHub Actions token separate from local pushes).
- [ ] **Put cloudflared on Cloudflare's apt repository.** The connector was installed from a loose `.deb`, so it is invisible to routine `apt upgrade` patching — which is how it drifted roughly eighteen months behind before a security advisory surfaced it. Adding the repo folds it into normal updates; keep `--no-autoupdate` in the unit either way, so restarts stay deliberate.
- [ ] **Align predicate vocabularies between Astro and the exporter.** The live Astro page queries `uxmo:hasInput`/`uxmo:hasOutput` from `https://uxmethods.org/ontology/`, while the current ontology and exporter use `uxm:usesInput`/`uxm:producesOutput` from `https://uxmethods.org/ontologies/uxmethods-core#`. Either the Astro query needs migrating, or the data currently in Fuseki was loaded by an older exporter.
- [ ] **Scope Astro's KG query.** The query in `astro/src/pages/method/[slug].astro` currently computes all method-to-method relationships globally and filters client-side. There's a `TODO` to narrow it to the current method.
- [ ] **Pick a production inference strategy.** Open decision between Fuseki query-time inference and a materialized derived graph — see [ADR 0004](../docs/decisions/0004-production-inference-strategy.md).
