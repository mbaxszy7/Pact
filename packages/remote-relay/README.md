# Pact Remote Relay (MIT Self-Hosted E2EE Relay)

A zero-dependency Node.js 24+ end-to-end encrypted WebSocket relay for Pact Desktop Remote Control.

- **Zero plaintext visibility**: All workspace messages, files, diffs, approvals, and images are end-to-end encrypted between paired Pact desktop instances using ephemeral X25519 key exchange, Ed25519 mutual authentication, and AES-256-GCM AEAD framing. The relay only forwards opaque frames and pairing handshakes.
- **Single pairing flow**: `XXXX-NNNNNN` one-time pairing codes with 3-choice 6-digit SAS visual confirmation on the Host (a single wrong selection burns the pairing slot).
- **Zero-trust hardening**: Optional bearer access token (`PACT_RELAY_TOKEN`), optional Host Ed25519 device ID allowlist (`PACT_ALLOWED_HOST_IDS`), per-room rate limiting (`1 MiB/s` steady, `12 MiB` burst), and an application-level monthly egress circuit breaker (`PACT_RELAY_MAX_MONTHLY_BYTES=20GiB` by default in Docker Compose / `.env.example`).

## Quick Start (Docker Compose + Automatic Let's Encrypt TLS)

Requires Docker and ports `80` / `443` reachable on your server.

```bash
git clone https://github.com/mbaxszy7/Pact.git && cd Pact/packages/remote-relay
cp .env.example .env
```

Edit `.env` on your server (never commit `.env`):

```dotenv
# Custom domain or nip/sslip wildcard pointing to your server IP (e.g. 203.0.113.10.sslip.io)
RELAY_DOMAIN=relay.example.com

# Strongly recommended 32-byte random access token: openssl rand -hex 32
PACT_RELAY_TOKEN=<generated-64-hex-token>

# Optional: comma-separated 32-char hex Host Device IDs shown in Pact Settings -> Remote control
PACT_ALLOWED_HOST_IDS=

# Hard monthly egress cap (auto-resets on UTC month boundary)
PACT_RELAY_MAX_MONTHLY_BYTES=20GiB
```

Start the relay and Caddy TLS reverse proxy:

```bash
docker compose up -d
```

Verify health:

```bash
curl -fsS https://<RELAY_DOMAIN>/healthz
```

Then open **Pact -> Settings -> Remote control** and enter:

- **Relay URL**: `wss://<RELAY_DOMAIN>/v1`
- **Access token**: your `PACT_RELAY_TOKEN`

## Environment Variables

| Variable                       | Default                                          | Description                                                                                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`                         | `127.0.0.1` (`0.0.0.0` in Docker)                | Listen interface for the Node.js relay server.                                                                                                                                                                                      |
| `PORT`                         | `8787`                                           | Listen port behind TLS proxy or loopback.                                                                                                                                                                                           |
| `TRUST_PROXY`                  | `false` (`true` in Docker)                       | Trust `X-Forwarded-For` / `X-Forwarded-Proto` from Caddy.                                                                                                                                                                           |
| `RELAY_ORIGIN`                 | Derived from request                             | Canonical `wss://<domain>/v1` origin signed in handshakes.                                                                                                                                                                          |
| `PACT_RELAY_TOKEN`             | _(empty)_                                        | Bearer token required on every WebSocket upgrade (`Authorization: Bearer ...`).                                                                                                                                                     |
| `PACT_ALLOWED_HOST_IDS`        | _(empty)_                                        | Comma-separated Host Device ID allowlist (32-char lowercase hex).                                                                                                                                                                   |
| `PACT_RELAY_MAX_MONTHLY_BYTES` | `unlimited` (`20GiB` in Docker / `.env.example`) | In-memory per-process monthly forwarded egress circuit breaker (`MiB` / `GiB` / bytes; stateless `read_only` container). Returns HTTP `503` on `/healthz` and WS close `4029` when reached; pair with a cloud billing budget alert. |

## Recommended Personal Production Baseline (Google Cloud)

For a low-cost, always-on personal relay without serverless WebSocket disconnect limits:

- **Region**: `asia-southeast1` (Singapore)
- **VM**: Compute Engine `e2-small` (2 shared vCPU, 2 GB RAM — Relay + Caddy use < 80 MB RAM)
- **Disk**: `20 GB pd-balanced`
- **Network**: 1 static external IPv4 + **Premium Tier**
- **Domain**: Your own DNS A record, or `<STATIC_IP>.sslip.io` for automatic Let's Encrypt TLS via Caddy without buying a domain
- **Budget guardrails**: Keep `PACT_RELAY_MAX_MONTHLY_BYTES=20GiB` enabled alongside a cloud billing budget alert.

## Zero-Public-Cloud Alternatives (LAN / Tailscale)

- **Tailscale**: Run the relay bound to loopback with `TRUST_PROXY=true` (so TLS-terminated `X-Forwarded-Proto: https` resolves to `wss://`) and a strong access token:

  ```bash
  HOST=127.0.0.1 TRUST_PROXY=true PACT_RELAY_TOKEN=<token> node src/cli.ts
  tailscale serve --bg 8787
  ```

  Then configure `wss://<machine>.<tailnet>.ts.net/v1` and your token in Pact.

- **Localhost development**: `node src/cli.ts` defaults to `HOST=127.0.0.1`. Pact accepts `ws://127.0.0.1:<port>/v1` or `ws://localhost:<port>/v1` strictly on loopback addresses; all non-loopback endpoints must use `wss://`.
