# Fitbit (Google Health) MCP connector

A small, read-only MCP server that lets Claude read your Fitbit data: sleep, daily activity, heart and recovery metrics, intraday heart rate and workouts. You add it in Claude as a custom connector and sign in with your Google account.

## Why the Google Health API, not the Fitbit Web API

Google turned off the legacy Fitbit Web API and Fitbit OAuth on **November 2, 2026**. Fitbit data is now served by the **Google Health API** (`https://health.googleapis.com/v4`), with Google OAuth 2.0. Sources:

- Migration guide: https://developers.google.com/health/migration
- Release notes: https://developers.google.com/health/release-notes
- REST reference: https://developers.google.com/health/reference/rest
- Scopes: https://developers.google.com/health/scopes
- Setup: https://developers.google.com/health/setup
- Rate limits: https://developers.google.com/health/rate-limits

## What it does

| Tool | Returns |
|---|---|
| `get_day_summary` | One day: the sleep that ended that morning, activity totals, heart and recovery metrics, workouts. |
| `get_sleep` | Sleep sessions by wake date: start/end, minutes asleep/awake, minutes per stage, efficiency. Optional stage timeline. |
| `get_daily_activity` | Per day: steps, distance, calories burned, active zone minutes by zone, active minutes by level. |
| `get_daily_vitals` | Per day: resting heart rate, heart rate min/avg/max, HRV (RMSSD), SpO2, breathing rate, skin temperature vs baseline. |
| `get_heart_rate_intraday` | Heart rate through one day in 1 to 60 minute buckets, optionally for a time window. |
| `get_exercises` | Workouts: type, time, active minutes, calories, distance, steps, average heart rate, AZM, elevation. |

Ranges are at most 31 days per call. Dates are `YYYY-MM-DD` in your local calendar. All tools are read-only; the server asks Google only for `.readonly` scopes:

- `googlehealth.sleep.readonly`
- `googlehealth.activity_and_fitness.readonly`
- `googlehealth.health_metrics_and_measurements.readonly`
- plus `openid email`, used only to check who signed in.

## How sign-in works

```
Claude ──(OAuth 2.1: register, PKCE)──> this server ──(redirect)──> Google consent screen
Claude <──(tokens sealed by this server)── this server <──(code)──── Google
```

- The server is its own OAuth authorization server toward Claude (dynamic client registration + PKCE S256, as Claude's custom connectors expect) and sends you to Google to consent, asking for offline access.
- It stores **nothing**. Client registrations, sign-in state, authorization codes, access and refresh tokens are all encrypted (AES-256-GCM) with `SERVER_SECRET` and handed to Claude. So it runs on any stateless host and can restart at will. Changing `SERVER_SECRET` signs everyone out.
- `ALLOWED_GOOGLE_EMAILS` limits sign-in to your account. Registration only accepts Claude's callback (`https://claude.ai/api/mcp/auth_callback`) and Claude Code's loopback callbacks, so another app can't use your server to get your data.
- Logs contain only method, path, status and duration. No health data, tokens or query strings are logged.

## Setup

You need: a Google account whose Fitbit data you want (signed in to the Google Health / Fitbit app on your phone), and a Google Cloud project with billing enabled (Cloud Run requires it; one person's use should fit Cloud Run's free tier, see https://cloud.google.com/run/pricing).

### 1. Check your Fitbit is linked to your Google account

The Google Health API reads data only for a Google account that the Google Health mobile app is signed in to (your Fitbit account migrated to Google). If it isn't, the tools return an `ACCOUNT_NOT_LINKED` message.

### 2. Google Cloud project and API

1. Go to https://console.cloud.google.com and create a project, for example `fitbit-mcp`.
2. **APIs & Services > Library**: enable **Google Health API** (`health.googleapis.com`).

### 3. Google Auth Platform (consent screen)

1. **Google Auth Platform > Branding**: app name (e.g. "My Fitbit connector"), your email as support and developer contact.
2. **Audience**: user type **External**, publishing status **Testing**. Under **Test users**, add your own Google address.
3. **Data Access > Add or remove scopes**: filter on "Google Health API" and tick the three `.readonly` scopes listed above. Save.

### 4. OAuth client

**Google Auth Platform > Clients > Create client** (or **APIs & Services > Credentials > Create credentials > OAuth client ID**):

- Application type: **Web application**
- Authorized redirect URI: `https://<your-server>/oauth/google/callback` (you get the host in step 5; add it then)
- Copy the **Client ID** and **Client secret**.

### 5. Deploy (Cloud Run, recommended)

Cloud Run gives you an HTTPS URL, starts in a second or two, and lives in the same Google Cloud project. With the `gcloud` CLI, from this folder:

```bash
gcloud config set project <your-project-id>
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com

# First deploy, to get the URL.
gcloud run deploy fitbit-mcp --source . --region us-central1 --allow-unauthenticated \
  --set-env-vars "PUBLIC_URL=https://placeholder.invalid,GOOGLE_CLIENT_ID=<id>,GOOGLE_CLIENT_SECRET=<secret>,SERVER_SECRET=$(openssl rand -base64 48),ALLOWED_GOOGLE_EMAILS=<you@gmail.com>"

# Set PUBLIC_URL to the service URL it printed (origin only, no trailing path).
gcloud run services update fitbit-mcp --region us-central1 \
  --update-env-vars "PUBLIC_URL=https://fitbit-mcp-xxxxxxxxxx-uc.a.run.app"
```

`--allow-unauthenticated` is required: Claude must reach the server without Google credentials. The server protects `/mcp` with its own OAuth.

For secrets, you can use Secret Manager instead of plain env vars (`--set-secrets GOOGLE_CLIENT_SECRET=...:latest,SERVER_SECRET=...:latest`).

Then go back to step 4 and add `https://<service-url>/oauth/google/callback` as the authorized redirect URI.

Check: `curl https://<service-url>/healthz` returns `{"ok":true}`.

### 5b. Or deploy on your own VPS (Docker + Caddy)

Use this instead of Cloud Run if you have a Linux VPS (for example a Hostinger VPS with Ubuntu). You still need steps 1 to 4 for the Google sign-in. Caddy gets and renews the HTTPS certificate for you.

What you need: a domain or subdomain you control, ports 80 and 443 free on the VPS, and SSH access.

1. **DNS.** At your domain's DNS provider, add an `A` record for a subdomain (for example `fitbit.example.com`) pointing to the VPS's public IPv4 address. Wait until `dig +short fitbit.example.com` prints that IP.
2. **Firewall.** Allow TCP 80 and 443 (and UDP 443, optional). If you use the provider's firewall (Hostinger: hPanel > VPS > Firewall), add the rules there. If `ufw` is active on the server: `sudo ufw allow 80,443/tcp`.
3. **Check nothing else uses 80/443.** `sudo ss -tlnp | grep -E ':(80|443) '` should print nothing. If nginx, Apache or Traefik is already there, stop it, or skip the `caddy` service and point your existing proxy at the container's port 8080.
4. **Install Docker** with the official steps for Ubuntu: https://docs.docker.com/engine/install/ubuntu/ (this includes the `docker compose` plugin). Skip if `docker compose version` already works.
5. **Copy this folder to the VPS**, for example from your computer: `scp -r fitbit-mcp root@<vps-ip>:/opt/` (or upload the zip and `unzip` it).
6. **Fill in `.env`** on the VPS:
   ```bash
   cd /opt/fitbit-mcp
   cp .env.example .env
   nano .env
   ```
   Set `DOMAIN=fitbit.example.com`, `PUBLIC_URL=https://fitbit.example.com`, the Google client ID and secret, `SERVER_SECRET` (from `openssl rand -base64 48`) and `ALLOWED_GOOGLE_EMAILS` (your Google address). Then `chmod 600 .env`.
7. **Google redirect URI.** In the OAuth client from step 4, add `https://fitbit.example.com/oauth/google/callback`.
8. **Start it:**
   ```bash
   docker compose up -d --build
   docker compose logs -f        # Ctrl+C to stop watching
   curl https://fitbit.example.com/healthz   # {"ok":true}
   ```
   The first start takes a minute while Caddy gets the certificate. If it fails, the Caddy logs say why (usually DNS not pointing to the VPS yet, or port 80 blocked).

**Already running Traefik?** (For example Hostinger's Traefik template in the Docker Manager.) Skip Caddy and use `docker-compose.traefik.yml`: it joins the `traefik-proxy` network and sets the Traefik labels, so Traefik routes `DOMAIN` to the app and gets the certificate. Skip step 3, then run `docker compose -f docker-compose.traefik.yml up -d --build`. Check that the network, entrypoint (`websecure`) and cert resolver (`letsencrypt`) names match your Traefik setup. See https://www.hostinger.com/support/connecting-multiple-docker-compose-projects-using-traefik-in-hostinger-docker-manager/

Updating later: copy the new files over, then `docker compose up -d --build`. Both containers restart by themselves after a reboot.

The logs record only method, path, status and timing, never tokens or health data.

**Other hosts.** Anything that serves HTTPS and runs Node 20+ or Docker works (Fly.io, Railway, a VPS). Two cautions: hosts that put free apps to sleep can take longer than Claude's 10-second limit to wake up, and a home machine needs a stable HTTPS URL (for example a Cloudflare Tunnel on your own domain). Claude must be able to reach the server from the internet.

### 6. Add it to Claude

In Claude (Settings > Connectors, or Settings > Plugins / Connections in Claude Duet): **Add custom connector**.

- Name: `Fitbit`
- URL: `https://<service-url>/mcp` (on a VPS: `https://<DOMAIN>/mcp`)
- Leave the advanced OAuth client ID/secret empty (the server supports dynamic registration).

Click **Connect**. Google shows a warning that the app isn't verified (expected for a personal app in Testing): continue, then allow all the Google Health permissions.

### Things to know

- **Weekly re-sign-in in Testing mode.** Google expires refresh tokens after 7 days for apps in "Testing" status (https://developers.google.com/identity/protocols/oauth2/production-readiness/overview). Claude will then ask you to reconnect. To avoid it, you can try **Audience > Publish app** while staying unverified: unverified apps are limited to 100 users (https://developers.google.com/health/app-verification), which is fine for one person, but Google shows an unverified-app warning and may restrict restricted scopes. Not tested here.
- **Rate limits.** 300 requests per minute per user, lower for unverified apps. The server retries 429/503/504 with backoff. `get_day_summary` makes about 13 API calls.
- **Data freshness.** Data appears after your band syncs with the phone app.

## Local development

```bash
npm install
npm test          # unit + end-to-end tests with a fake Google (no network, no real data)
npm run build
cp .env.example .env   # fill it in
set -a; . ./.env; set +a; npm start
```

For a local sign-in test, use `PUBLIC_URL=http://localhost:8080` and add `http://localhost:8080/oauth/google/callback` to the Google client's redirect URIs; connect with an MCP client on the same machine, such as Claude Code (`claude mcp add --transport http fitbit http://localhost:8080/mcp`) or the MCP Inspector.

## Files

- `src/app.ts`: Express app, OAuth routes, `/mcp` endpoint (stateless Streamable HTTP).
- `src/oauth.ts`: OAuth provider toward Claude, Google hand-off.
- `src/seal.ts`: AES-256-GCM sealing of every issued value.
- `src/health-api.ts`: Google Health API client (list, dailyRollUp, paging, retries, error messages).
- `src/tools.ts`: the six tools and how data is shaped.
- `test/`: fake Google endpoints and tests.
- `Dockerfile`, `docker-compose.yml`, `Caddyfile`: container build, and the VPS setup with automatic HTTPS.
- `docker-compose.traefik.yml`: the VPS setup behind an existing Traefik (no Caddy).
