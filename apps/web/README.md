# Pact Web (`@pact/web`)

Self-hosted browser client and zero-database authentication server for controlling your [Pact](../../README.md) Desktop workspaces remotely with end-to-end encryption (E2EE) and full Progressive Web App (PWA) support.

Pact does not operate a public hosted web service; `@pact/web` is shipped as an independent, self-hosted package so you can deploy and control your own web entrypoint separately with minimal effort. `@pact/web` is strictly decoupled from [`@pact/remote-relay`](../../packages/remote-relay/README.md): you run your own relay server and your own web server independently (on the same host or different hosts), and Pact Desktop continues to support full Desktop-to-Desktop remote control.

## Architecture & Security Model

- **Zero-Database Web Server**: `@pact/web` serves static browser assets, manages up to 32 active website sessions, and serves the isolated HTML preview sandbox frame (`/__pact_sandbox/frame`). It never stores your projects, code, prompts, or E2EE keys.
- **Browser-Side E2EE in a Dedicated Worker**: All relay transport, SPAKE2 P-256 pairing, Ed25519 identity signing, ephemeral X25519 key agreement, and AES-256-GCM framing run inside a Dedicated Web Worker via `@pact/remote-client`.
- **Two Device Persistence Modes**:
  - **Trusted Browser**: Stores a non-extractable Ed25519 `CryptoKey` and origin-bound AES-GCM wrapped relay token in IndexedDB (`pact-web-keystore-v1`).
  - **Temporary Session**: Keeps ephemeral keys strictly in memory and clears everything on sign-out or tab close.
- **Fail-Closed Auth Modes**:
  - `password` (default): Requires a `scrypt$32768$8$3$...` hash in `PACT_WEB_PASSWORD_HASH`, enforces bounded scrypt concurrency (`<= 2` active, `<= 8` queued) and 3-tier rate limiting (IP, subnet, global), issues `HttpOnly` + `SameSite=Strict` cookies (`__Host-pact_session` on HTTPS), and requires `Origin` + `X-Pact-Csrf` on state-changing endpoints.
  - `trusted-proxy`: Verifies that the socket peer IP matches `PACT_WEB_TRUSTED_PROXY_IPS` and that a single non-empty identity header (`PACT_WEB_TRUSTED_PROXY_HEADER`) is present.
  - `local-only`: Explicit loopback opt-in only (`127.0.0.1`, `::1`, or `localhost`).

## Quick Start (Local)

1. Build `@pact/web` from the repository root:

   ```bash
   pnpm install --frozen-lockfile
   pnpm --filter @pact/web build
   ```

2. Generate a password hash (reads interactively without echo, or from stdin via `--password-stdin`):

   ```bash
   node apps/web/dist/server/cli.js hash-password
   ```

3. Start your [`@pact/remote-relay`](../../packages/remote-relay/README.md) with `PACT_RELAY_ALLOWED_WEB_ORIGINS` allowing your web origin:

   ```bash
   HOST=127.0.0.1 PORT=18787 \
   PACT_RELAY_TOKEN="replace-with-random-token" \
   PACT_RELAY_ALLOWED_WEB_ORIGINS="http://127.0.0.1:18790,http://localhost:18790" \
   node packages/remote-relay/src/cli.ts
   ```

4. Start `@pact/web`:

   ```bash
   PACT_WEB_HOST=127.0.0.1 PACT_WEB_PORT=18790 \
   PACT_WEB_AUTH_MODE=password \
   PACT_WEB_PASSWORD_HASH='<scrypt-hash>' \
   node apps/web/dist/server/cli.js start
   ```

5. Open `http://127.0.0.1:18790` in Chrome, Edge, or Safari, sign in, open **Settings -> Remote control**, enter your relay URL (`ws://127.0.0.1:18787/v1`) and relay token, and pair with Pact Desktop using the single-use pairing code and 6-digit SAS verification.

## Self-Hosting with Docker

Copy `apps/web/.env.example` to `apps/web/.env`, set `PACT_WEB_PUBLIC_ORIGIN=https://pact.example.com` and `PACT_WEB_PASSWORD_HASH='...'`, and run:

```bash
docker compose -f apps/web/docker-compose.yml up -d --build
```

Serve `pact-web` behind an HTTPS reverse proxy (such as Caddy or Nginx) and add `https://pact.example.com` to `PACT_RELAY_ALLOWED_WEB_ORIGINS` on your relay server.

## Website sessions

In password mode, **Trust this browser** keeps you signed in for seven days from login. Activity and restarts do not extend that deadline. Signing out, changing the password hash, or eviction at the 32-session limit ends the session earlier. Temporary sessions stay in memory and expire after two hours of inactivity, twelve hours total, or a server restart, whichever comes first.

The Docker image sets `PACT_WEB_SESSION_FILE=/var/lib/pact-web/sessions.json`. Compose mounts the writable `pact-web-state` volume there while keeping the root filesystem read-only. Keep the same volume and exact `PACT_WEB_PASSWORD_HASH` across rebuilds. Removing the volume or regenerating the hash invalidates saved sessions. Existing memory-only sessions require one new login when upgrading.

Outside Docker, set the optional `PACT_WEB_SESSION_FILE` to a file in a private writable directory outside the static web root. Leave it unset or empty for memory-only authentication. Use one server process per file. The file contains session ID hashes, CSRF tokens, timestamps, and a password hash fingerprint. Startup resets corrupt state and fails if the file cannot be safely replaced.

## PWA Installation

When served over HTTPS (or `localhost`), Pact Web supports installing as a standalone desktop or mobile app with window controls overlay, draft-safe update prompts, app badging, optional background attention notifications, screen wake lock during active runs, and a touch terminal quick-key bar.
