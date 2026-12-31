# Pact Remote Relay (MIT Self-Hosted E2EE Relay)

A zero-dependency Node.js 24+ WebSocket relay for Pact Remote Control with desktop and browser client authentication.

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

# Required for non-loopback HOST unless PACT_RELAY_ALLOW_OPEN=true is explicitly set.
# Generate a 32-byte random access token: openssl rand -hex 32
PACT_RELAY_TOKEN=<generated-64-hex-token>

# Optional exact origins of the web apps that may connect
PACT_RELAY_ALLOWED_WEB_ORIGINS=https://app.example.com

# Optional: comma-separated 32-char hex Host Device IDs shown in Pact Settings -> Remote control
PACT_ALLOWED_HOST_IDS=

# Hard monthly egress cap (auto-resets on UTC month boundary)
PACT_RELAY_MAX_MONTHLY_BYTES=20GiB
```

Start the relay and Caddy TLS reverse proxy:

```bash
docker compose up -d
```

Verify health (when `PACT_RELAY_TOKEN` is configured, unauthenticated `/healthz` returns only `ok` and `version`; pass `X-Pact-Relay-Token` or `Authorization: Bearer` to include room count and monthly usage):

```bash
curl -fsS https://<RELAY_DOMAIN>/healthz
```

Then open **Pact -> Settings -> Remote control** and enter:

- **Relay URL**: `wss://<RELAY_DOMAIN>/v1`
- **Access token**: your `PACT_RELAY_TOKEN`

## Environment Variables

| Variable                         | Default                                                | Description                                                                                                                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`                           | `127.0.0.1` (`0.0.0.0` in Docker)                      | Listen interface for the Node.js relay server.                                                                                                                                                                                                                   |
| `PORT`                           | `8787`                                                 | Listen port behind TLS proxy or loopback.                                                                                                                                                                                                                        |
| `TRUST_PROXY`                    | `false` (`true` in Docker)                             | Trust `X-Forwarded-For` / `X-Forwarded-Proto` from Caddy.                                                                                                                                                                                                        |
| `RELAY_ORIGIN`                   | Derived from request                                   | Canonical `wss://<domain>/v1` origin signed in handshakes.                                                                                                                                                                                                       |
| `PACT_RELAY_TOKEN`               | _(empty)_                                              | Shared access token checked during the desktop upgrade or in the first browser message. Required when binding to a non-loopback `HOST` unless `PACT_RELAY_ALLOW_OPEN=true` is set. When configured, unauthenticated `/healthz` omits room and bandwidth metrics. |
| `PACT_RELAY_ALLOW_OPEN`          | `false`                                                | Set to `true` or `1` to explicitly allow starting the CLI without `PACT_RELAY_TOKEN` on a non-loopback `HOST`.                                                                                                                                                   |
| `PACT_RELAY_ALLOWED_WEB_ORIGINS` | _(empty)_                                              | Comma-separated list of exact web origins allowed to connect.                                                                                                                                                                                                    |
| `PACT_ALLOWED_HOST_IDS`          | _(empty)_                                              | Comma-separated Host Device ID allowlist (32-char lowercase hex).                                                                                                                                                                                                |
| `PACT_RELAY_MAX_MONTHLY_BYTES`   | `unlimited` (`20GiB` in Docker / `.env.example`)       | Monthly forwarded egress circuit breaker (`MiB` / `GiB` / bytes). Returns HTTP `503` on `/healthz` and WS close `4029` when reached; pair with a cloud billing budget alert.                                                                                     |
| `PACT_RELAY_USAGE_STATE_FILE`    | _(empty)_ (`/var/lib/pact-relay/usage.json` in Docker) | Optional JSON state file persisting monthly egress usage across restarts. Docker Compose mounts the `relay_state` volume at `/var/lib/pact-relay` while keeping the container root filesystem `read_only: true`.                                                 |

## WebSocket authentication

Desktop clients connect without a subprotocol. When a token is configured, send it in
`Authorization: Bearer <token>` or `X-Pact-Relay-Token` during the upgrade. The relay sends
`relay.challenge` immediately after the upgrade.

Browser clients request only `pact-relay.v2.auth` and omit both token headers. After the
upgrade, send one UTF-8 JSON text message within five seconds (at most 1,024 bytes).

```json
{ "type": "relay.auth", "version": 3, "token": "<access-token>" }
```

An open relay accepts an empty token in this message. Wait for `relay.challenge` before pairing
or connecting to a host. Invalid authentication messages and timeouts produce `UNAUTHORIZED`
and close code `4001`. Authenticated version mismatches close with `4002`. Oversized messages close with `1009`. Keep tokens out of URLs and
subprotocol names. Only desktop connections can register a host.

Set `PACT_RELAY_ALLOWED_WEB_ORIGINS` to the origins serving the web app, for example
`https://app.example.com,http://localhost:5173`. Use HTTPS except for loopback development
(`localhost`, `127.0.0.1` or `[::1]`). Omit paths, trailing slashes and wildcards. Scheme and
host comparisons ignore case. A non-default port must match. The separate `RELAY_ORIGIN`
identifies the WebSocket endpoint used in signed handshakes and includes the path, such as
`wss://relay.example.com/v1`.

The relay always rejects `Origin: null`. With an allowlist, an unlisted origin receives HTTP
`403`. An empty setting disables allowlist filtering. Requests without an Origin header still
follow the token policy, so configure a strong token even with an allowlist.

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
