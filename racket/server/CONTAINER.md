# Staging container / 容器联调

This is an isolated Racket integration image, not a production server replacement.
Linux Docker Engine and Compose v2 are required. No production database, live
WeChat credentials, public proxy or issuer private key may be mounted.

## Build and smoke

From the migration branch root:

```sh
docker compose build publy-fixture
docker compose up -d --wait publy-fixture
curl -fsS http://127.0.0.1:18081/health
docker compose down
```

The fixture binds only to host loopback (Linux host networking). Set
PUBLY_FIXTURE_PORT if 18081 conflicts. It uses in-memory synthetic data;
restarts discard results. /ready intentionally returns 503.

## Commerce integration

Coordinate with the Commerce operator to provide a staging issuer socket,
a public Permit trust store, a pre-provisioned test buyer, and exact service,
product and issuer IDs. Purchasing must be disabled at the staging issuer.
Do not use production buyers. The probe cannot create a local user or publish
to WeChat; the remote issuer may have side effects even for a status query.

Set these environment variables to actual staging values:

- COMMERCE_SOCKET_DIR (absolute host directory, not individual socket)
- COMMERCE_SOCKET_NAME (socket basename)
- COMMERCE_TRUST_FILE (absolute public trust-store file)
- COMMERCE_SERVICE_ID
- COMMERCE_PRODUCT_ID
- COMMERCE_ISSUER
- COMMERCE_TEST_BUYER

```sh
docker compose --profile commerce run --rm commerce-probe
```

The socket directory is mounted read-only to preserve socket replacement.
The probe has no IP network. Its uid/gid 10001 must be granted appropriate
traverse/connect permissions by the staging operator; do not chmod 777 or
mount a privileged Docker socket. If issuer authorization uses peer UID,
coordinate that exact UID with Commerce. Exit 0 means the signed admission
was accepted; exit 2 means not admitted (including transport failures).
No purchase links, credential bodies or key material are printed.
The probe's fence is ephemeral; restart persistence and actual publishing
remain separate acceptance gates.

## Gates

CI must build the image and pass the HTTP smoke. On the server verify actual
Unix socket half-close, signed admission, denial and permission boundaries.
Production traffic, full persistent server runtime, billing UX, renderer,
data migration and rollback remain outside this fixture. No cutover implied.
