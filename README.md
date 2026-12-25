# evcharge

Personal solar-aware EV charging controller. Polls a GoodWe inverter (via the
SEMS cloud portal) for spare solar production and tells a Tesla to charge
only from that excess, with a small web dashboard to watch status and
manually override.

## How it works

```
GoodWe SEMS portal  --poll-->  controller  --OAuth token-->  Tesla Fleet API
                                    |
                                    v
                            Express + WebSocket API  -->  dashboard (web/public)
```

- **src/goodwe/client.ts** — logs into the SEMS cloud portal and reads PV
  production, household load, and grid import/export.
- **src/tesla/client.ts** — calls Tesla's Fleet API directly using an OAuth
  refresh token (auto-refreshing short-lived access tokens as needed) for
  reads (charge state, wake-up, listing vehicles) - these work for any
  vehicle. Commands (start/stop charging, set amps) are tried directly
  first, then automatically retried through a local `tesla-http-proxy`
  (when `TESLA_COMMAND_PROXY_URL` is set) if Tesla rejects them as
  requiring its signed "vehicle command protocol" - every vehicle except
  pre-2021 Model S/X. This means the same app instance works with either
  kind of vehicle without configuration per car.
- **src/controller/index.ts** — every `POLL_INTERVAL_MS`, computes
  `surplus = pvPower - householdLoad - buffer`, converts it to an amp
  target, and starts/stops/adjusts the car's charge rate. Uses
  hysteresis (separate start/stop thresholds) and a stable-cycle counter
  so it doesn't flap when a cloud passes over. Vehicle state comes from
  **src/tesla/telemetry.ts** (pushed, free) rather than polling
  `vehicle_data` (billed) whenever `TESLA_TELEMETRY_LOG_PATH` is set - see
  "Setting up Fleet Telemetry" below.
- **src/server/index.ts** — serves the dashboard, `GET /api/status`, and
  `POST /api/enabled` to turn solar charging on/off. Pushes live updates
  over WebSocket at `/ws`.

## Setup

1. `npm install`
2. Copy `.env.example` to `.env` and fill in:
   - Your SEMS portal account/password and power station ID.
   - A Tesla developer app (from developer.tesla.com) Client ID/Secret,
     an OAuth refresh token (from the authorization-code exchange, scoped
     to at least `vehicle_device_data` and `vehicle_charging_cmds`), and
     your target vehicle's ID/VIN.
3. `npm run dev` (or `npm run build && npm start`).
4. Open `http://localhost:3000`.
5. To find a vehicle's id/VIN, call `GET /api/vehicles` once the server
   is running - it lists every vehicle on the account (also available as
   a dropdown in the dashboard).

## Setting up the signed-command proxy (non-exempt vehicles)

Only needed if your target vehicle isn't a pre-2021 Model S/X - you'll
know because commands fail with "Tesla Vehicle Command Protocol required."

1. Clone and build Tesla's proxy: `git clone https://github.com/teslamotors/vehicle-command.git && cd vehicle-command && go build ./cmd/tesla-http-proxy && go build ./cmd/tesla-keygen`
2. Generate a key pair: `./tesla-keygen -key-file private-key.pem -output public-key.pem create`
3. Host `public-key.pem`'s contents at
   `https://yourdomain/.well-known/appspecific/com.tesla.3p.public-key.pem`
   (a free GitHub Pages **user** site - a repo named exactly
   `yourusername.github.io` - works; make sure to add an empty `.nojekyll`
   file at the repo root or Jekyll will silently exclude the dotfile
   path). This domain must match what you registered as your developer
   app's Allowed Origin/Redirect URLs.
4. Register your app with Tesla's Fleet API for your region (one-time, using
   an app-level `client_credentials` token, not your personal login):
   ```
   curl -s -X POST https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token -d "grant_type=client_credentials&client_id=YOUR_CLIENT_ID&client_secret=YOUR_CLIENT_SECRET&scope=vehicle_device_data%20vehicle_cmds%20vehicle_charging_cmds&audience=YOUR_FLEET_API_BASE_URL" > app_token.json
   curl -s -X POST YOUR_FLEET_API_BASE_URL/api/1/partner_accounts -H "Authorization: Bearer $(python3 -c "import json;print(json.load(open('app_token.json'))['access_token'])")" -H "Content-Type: application/json" -d '{"domain":"yourdomain"}'
   ```
5. Pair the virtual key: on your phone, visit `https://tesla.com/_ak/yourdomain`
   and approve it for the specific vehicle that needs it.
6. Generate a local TLS cert for the proxy (LibreSSL/macOS-safe method):
   ```
   openssl ecparam -genkey -name prime256v1 -noout -out server-key.pem
   openssl req -new -x509 -key server-key.pem -out server-cert.pem -days 365 -subj "/CN=localhost"
   ```
7. Run the proxy: `./tesla-http-proxy -tls-key server-key.pem -cert server-cert.pem -key-file private-key.pem -port 4443`
8. Set `TESLA_COMMAND_PROXY_URL=https://localhost:4443` in `.env` and keep
   the proxy running alongside this app.

## Setting up Fleet Telemetry (avoids Tesla API billing)

Since Feb 2025, Tesla's Fleet API is pay-per-use - `vehicle_data` polling
every `POLL_INTERVAL_MS` all day is exactly the kind of usage that runs up
a bill (ChargeHQ hit the same wall and migrated off polling entirely -
see [their Fleet Telemetry FAQ](https://chargehq.net/kb/tesla-fleet-telemetry-faq)).
Fleet Telemetry flips the model: the car pushes state to a server you
run, only when something changes, instead of you asking for it on a
timer. This app uses telemetry as a free, always-on "is it plugged in /
charging / how many amps / how many watts" signal and can run the
solar-following ramp loop entirely off it, including during an active
charging session - it only falls back to a real (billed) `vehicle_data`
poll when telemetry has no fresh reading yet (e.g. right after a session
starts, before the first push arrives) - see the comments in
`src/controller/index.ts` and `src/tesla/telemetry.ts`.

You already have everything Fleet Telemetry needs if you set up the
signed-command proxy above: a registered developer domain, a hosted
public key, and a paired virtual key on the vehicle. Note that the
`ashtonchan01.github.io` domain used for the public-key/virtual-key steps
can't be used here - GitHub Pages only serves static files and GitHub
controls its DNS zone, so there's no way to add a record for it pointing
at the Oracle box. This deployment instead uses
[sslip.io](https://sslip.io) (`161-33-228-226.sslip.io`), a free wildcard
DNS service that resolves any `<anything>.<ip-with-dashes>.sslip.io`
straight to that IP with no registrar/DNS account needed - Let's Encrypt
can issue a normal cert for it via the ordinary HTTP-01 challenge. Swap
in a real domain later if you get one; nothing else about this setup
depends on it being sslip.io specifically.

1. Clone and build Tesla's telemetry server (separate repo from
   `vehicle-command`, needs Go 1.26+, newer than what Ubuntu 22.04's apt
   repo ships - install from https://go.dev/dl/ if `go version` shows
   something older): `git clone https://github.com/teslamotors/fleet-telemetry.git && cd fleet-telemetry && go build -o fleet-telemetry ./cmd/`
2. Point a real hostname at the box this app runs on - see the sslip.io
   note above, or a subdomain of a real domain you control as an A record
   to the Oracle instance's public IP - and get a **real CA-signed TLS
   cert** for it, e.g. via `certbot certonly --standalone -d
   your-hostname`. Unlike the local `tesla-http-proxy`, the car validates
   this cert over the public internet like a browser would, so a
   self-signed cert won't work here.
3. Write a `config.json` for the server - at minimum a TLS cert/key path,
   a port (open it the same way port 3000 was opened - see
   `oracle_cloud_evcharge_infra` notes on iptables), and a `logger`
   dispatcher so readings land in a plain JSON-lines file this app can
   tail:
   ```json
   {
     "host": "0.0.0.0",
     "port": 443,
     "tls": { "server_cert": "/path/to/fullchain.pem", "server_key": "/path/to/privkey.pem" },
     "records": { "V": ["logger"], "alerts": ["logger"], "errors": ["logger"] }
   }
   ```
   `src/tesla/telemetry.ts`'s field names (`Soc`, `DetailedChargeState`,
   `ChargePortDoorOpen`, `ChargeAmps`, `ACChargingPower`, `ChargeLimitSoc`)
   and its parsing of the logger dispatcher's output shape were both
   confirmed directly against a real `teslamotors/fleet-telemetry` checkout
   (`protos/vehicle_data.proto` and
   `datastore/simple/logger.go`/`transformers/payload.go`) - if a future
   version of that repo changes either, that's where to look first. Run
   the server under pm2 like `tesla-http-proxy`, and redirect its stdout
   to a file (pm2 does this automatically under `~/.pm2/logs/`).
4. Push the streaming config to the vehicle (one-time). Two gotchas found
   the hard way, both undocumented by Tesla's own error messages:
   - This needs a **user-context OAuth token** (the same one used for
     `vehicle_data`/commands), not the app-level `client_credentials` token
     from the proxy setup above - using the app token returns a misleading
     `"<VIN> not_found"` error that looks like a VIN/registration problem.
   - As of mid-2026 this endpoint **must be called through the signed
     Vehicle Command HTTP Proxy** (`tesla-http-proxy`, `TESLA_COMMAND_PROXY_URL`)
     rather than Tesla's Fleet API directly - calling it directly now
     returns `400 "This endpoint must be called through the Vehicle
     Command HTTP Proxy"`. Since the proxy only binds to localhost, run
     this `curl` from the same box the proxy runs on.
   - Refresh the user token against **fleet-auth**, not `auth.tesla.com`.
     The app posts to `https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token`
     (`TESLA_AUTH_URL`). `auth.tesla.com` is the consumer login edge; from
     the Oracle VM it returns an Akamai HTML 403 in tens of milliseconds.
     That is an auth denial, not a vehicle rate limit. The browser login
     page can still be `auth.tesla.com`; only the token POST moves.
   ```
   curl -sk -X POST https://localhost:PROXY_PORT/api/1/vehicles/fleet_telemetry_config \
     -H "Authorization: Bearer $USER_OAUTH_ACCESS_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{
       "vins": ["YOUR_VIN"],
       "config": {
         "hostname": "telemetry.yourdomain",
         "port": 443,
         "ca": "'"$(cat /path/to/fullchain.pem | sed ':a;N;$!ba;s/\n/\\n/g')"'",
         "fields": {
           "Soc": { "interval_seconds": 60 },
           "DetailedChargeState": { "interval_seconds": 10 },
           "ChargePortDoorOpen": { "interval_seconds": 30 },
           "ChargeAmps": { "interval_seconds": 10 },
           "ACChargingPower": { "interval_seconds": 10 },
           "ChargeLimitSoc": { "interval_seconds": 300 }
         }
       }
     }'
   ```
5. Set `TESLA_TELEMETRY_LOG_PATH` in `.env` to the pm2 log file from step
   3 and restart. `TESLA_VEHICLE_TAG` needs to be the VIN (not the
   numeric vehicle id) in this mode, since telemetry records key by VIN.
   Also set `TESLA_TELEMETRY_ERROR_LOG_PATH` to the same process's pm2
   *error* log - fleet-telemetry's Go logger has been observed writing its
   actual `record_payload` data to stderr rather than stdout, so tailing
   only the "out" log can silently receive nothing while telemetry is
   working fine. The app tails both if both are set.
6. Watch the log for a minute after plugging in / unplugging to confirm
   readings are arriving, then check the dashboard's telemetry-last-seen
   timestamp updates.

Model S/X with an Intel Atom infotainment computer need "Allow
Third-Party App Data Streaming" enabled manually on the car's touchscreen
first - everything else should Just Work once the config push succeeds.

If any of this doesn't match what you see (wrong field names, no data
arriving), the app falls back to a direct poll at
`TESLA_TELEMETRY_RECOVERY_POLL_MS` rather than every control cycle.
That fallback is billed — see "Tesla API cost" below.

## Tesla API cost

Fleet API calls are billed. Streaming telemetry is the cheap signal;
`vehicle_data` (Data), `wake_up` (Wakes), and charge commands (Commands)
are not. As of the October 2026 bill the $16 monthly discount was used up
(about $9.96 of that was Commands). The controller therefore:

- Trusts a fresh telemetry hint and does **not** poll `vehicle_data` on
  every loop, including when charging-power fields are only briefly stale.
  A direct poll runs at most every `TESLA_TELEMETRY_RECOVERY_POLL_MS`
  (5 minutes) while telemetry is stale, plus **one** poll when solar
  charging is turned on and telemetry has nothing fresh.
- While solar charging is On, sends `wake_up` when the car is asleep and
  surplus can sustain 5 A. The same path runs on the On toggle and on later
  ticks. It tries at most `TESLA_WAKE_MAX_ATTEMPTS` times (default 3), with
  at least `TESLA_WAKE_RETRY_GAP_MS` (default 30 seconds) between attempts.
  After the last failed attempt it stops calling `wake_up` and the dashboard
  shows: "Car didn't wake after 3 attempts — check car signal or Tesla app,
  then toggle Solar Off/On to retry."
- Sends `charge_start`, `charge_stop`, and `set_charging_amps` only when
  the integer amp target or the start/stop request actually differs from
  what the car already reports. Start/stop and identical amp repeats (same
  target Tesla already accepted) respect `TESLA_COMMAND_MIN_INTERVAL_MS`.
  A new *higher* amp target while charging may be sent at most once per
  `TESLA_AMP_CHANGE_MIN_INTERVAL_MS` (from the last accepted command;
  default 30 s). Lowering amps is applied on the next control tick.
  Failed commands retry after `TESLA_COMMAND_FAILURE_BACKOFF_MS`.
- On a non-billing HTTP 403, pauses **all** Tesla calls for
  `TESLA_RATE_LIMIT_COOLDOWN_MS` (30 minutes). A plain 429 pauses for
  `TESLA_TRANSIENT_RATE_LIMIT_COOLDOWN_MS` (5 minutes). Neither window is
  shortened by a later call, and both are written to `.tesla-holds.json`
  so a pm2 restart cannot clear them and send another `wake_up`.
- `EXCEEDED_LIMIT` and HTTP 402 are the billing cap, not a 30-minute rate
  limit. The dashboard shows **Billing limit** and does not wake.
- Turning solar on reads `vehicle_data` once when telemetry is stale. If
  the car is asleep (or that read / `charge_start` fails because it is
  offline or asleep) and surplus can sustain 5 A, it sends `wake_up`,
  polls `vehicle_data`, and starts charging. Later ticks retry while
  solar stays On, up to 3 attempts 30 seconds apart. After 3 failures,
  automatic wakes stop until Solar is toggled Off then On, the active
  vehicle is switched, or the car comes online. A hold still blocks the wake.
- On a billing-cap response (HTTP 402, or an error body about billing /
  payment / quota), `TESLA_API_BUDGET_MODE=auto` pauses paid calls for
  `TESLA_API_BUDGET_COOLDOWN_MS` (6 hours). Set the mode to `on` for the
  rest of a month that is already over the discount: the dashboard shows
  **Billing limit**, and turning solar off and on allows one session
  attempt (telemetry if it is fresh, otherwise one wake and one poll,
  then at most one start and one amp change).

The dashboard says **Waking car** / **Car asleep** with the real time
until the next try, **Rate limited** with the 403/429 countdown, or
**Billing limit** while paid calls are paused. After 3 failed wake
attempts it also shows a notice to check the car and toggle Solar Off/On.
It does not poll Tesla faster to make those messages update.

## Dashboard TLS (ev.ashtonchan.com)

Checked 30 Oct 2026 from outside the VM:

- `https://ev.ashtonchan.com` presents a Let's Encrypt cert with
  **CN `key.ashtonchan.com`** and SAN **`ev.ashtonchan.com`**,
  **`key.ashtonchan.com`**. The name coverage is fine. The cert **expired
  22 Oct 2026** (`notAfter=Oct 22 05:10:15 2026 GMT`).
- Port 443 then asks for a **client certificate** and closes the
  connection (`tlsv13 alert certificate required`). That is fleet-telemetry
  (mTLS), not the dashboard. A phone cannot load the app there even after
  the cert is renewed.
- Port 80 is the default nginx welcome page (`nginx/1.18.0`). The app
  itself is plain HTTP on **port 3000**.

Renew the existing cert (it already lists both names) and reload whatever
process is using it. On the Oracle VM (`ubuntu@161.33.228.226`), from a
shell that has your SSH key:

```bash
sudo certbot certificates
# Note the certificate name and the path of fullchain.pem / privkey.pem.
sudo certbot renew --cert-name key.ashtonchan.com
# If renew says the name is expired and will not renew in place:
sudo certbot certonly --nginx \
  --cert-name key.ashtonchan.com \
  -d ev.ashtonchan.com -d key.ashtonchan.com
# --nginx only works if nginx is the server on port 80 for the HTTP-01
# challenge. If certbot cannot bind or nginx has no matching server block:
sudo certbot certonly --webroot -w /var/www/html \
  --cert-name key.ashtonchan.com \
  -d ev.ashtonchan.com -d key.ashtonchan.com
```

Point fleet-telemetry's `tls.server_cert` / `server_key` at the renewed
`fullchain.pem` and `privkey.pem` if those paths are not already the
Let's Encrypt live symlinks, then `pm2 restart fleet-telemetry`.

To make `https://ev.ashtonchan.com` serve **this** app, nginx has to own
that name on 443 and proxy to `127.0.0.1:3000`. Telemetry can keep 443
only if it moves to another port or another SNI (`key.ashtonchan.com`)
via nginx's `stream` module — both cannot require a client cert on
`ev.ashtonchan.com:443`. Example site (install as root, then
`sudo nginx -t && sudo systemctl reload nginx`):

```nginx
server {
  listen 443 ssl;
  server_name ev.ashtonchan.com;
  ssl_certificate     /etc/letsencrypt/live/key.ashtonchan.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/key.ashtonchan.com/privkey.pem;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
  }
}
```

Until that proxy exists, the phone dashboard is `http://161.33.228.226:3000`
(no TLS). Push notifications need the HTTPS proxy above.

App deploy, from the VM checkout, after `git pull` on `main`:

```bash
cd ~/evcharge && git pull && npm run build && pm2 restart evcharge
```

For the rest of October 2026, also set `TESLA_API_BUDGET_MODE=on` in `.env`
before that restart so a deploy does not resume command/poll/wake traffic
against a capped Fleet API account. Set it back to `auto` when the next
billing period opens.

## Tuning

All thresholds live in `.env`:

- `POLL_INTERVAL_MS` — control-loop period, default **60000** (60 seconds)
  for both vehicles. `STABLE_CYCLES_TO_START` / `STABLE_CYCLES_TO_STOP`
  count these ticks, so a one-tick stop is one minute. The dashboard
  "Next check in Ns" countdown uses the same `pollIntervalMs` from
  `GET /api/status`. Off and unplugged still skip Tesla and show no
  countdown. The running host has `POLL_INTERVAL_MS=30000`, which keeps
  a 30 second loop until that line is set to `60000` and evcharge is
  restarted.
- `MIN_SURPLUS_START_W` / `MIN_SURPLUS_STOP_W` — hysteresis band so surplus
  hovering near zero doesn't start/stop every cycle.
- `STABLE_CYCLES_TO_START` / `STABLE_CYCLES_TO_STOP` — how many
  consecutive polls a condition must hold before acting. Stop defaults
  to **1** for whichever vehicle is selected (Model 3 or Model X). That
  single cycle applies with fresh fleet telemetry, with no stream, and
  when the last reading is stale. The existing poll and telemetry paths
  are unchanged. `STABLE_CYCLES_TO_START` stays 2 in this repo's default
  (the VM `.env` may already set it to 1).

  The process reads `.env` over the code default. The running host has
  `STABLE_CYCLES_TO_STOP=2`, which keeps the two-cycle stop until that
  line is set to `1` (or removed) and evcharge is restarted. This change
  does not edit the VM.
- `MIN_CHARGE_AMPS` / `MAX_CHARGE_AMPS` — Tesla's charge amp floor/ceiling
  for your charging equipment.

The grid import buffer (solar reserved for the house before offering any
to the car) isn't in `.env` - it's set live from the dashboard, starts at
0W on boot, and calls `POST /api/buffer` with `{ "bufferW": <watts> }`.

## Notifications

The controller already auto-disables solar charging (`setEnabled(false)`)
the moment the vehicle reports `chargingState: "Complete"` - see
`decide()` in `src/controller/index.ts` - both to respect the car's own
charge limit and to stop paying for poll/command cycles once there's
nothing left to do.

To also get a push notification on that event: set `VAPID_PUBLIC_KEY` /
`VAPID_PRIVATE_KEY` in `.env` (generate with `npx web-push
generate-vapid-keys`), restart, then click "Enable notifications" on the
dashboard once per browser/device. This requires the dashboard be served
over **HTTPS** - service workers won't register over plain HTTP except on
localhost. Subscriptions are stored in `PUSH_SUBSCRIPTIONS_PATH`
(`.push-subscriptions.json` by default) and pruned automatically once a
browser/OS reports one as gone (404/410).

## On/off toggle

The dashboard has a single switch. On: the controller follows solar
surplus automatically (the core behaviour described above). Off: the car
is left alone (or told to stop charging if it was mid-session), regardless
of solar. It calls `POST /api/enabled` with `{ "enabled": true | false }`.

## Multiple vehicles

The dashboard's vehicle dropdown (populated from `GET /api/vehicles`) lets
you switch which single vehicle the controller actively manages - it
controls one car at a time, not both simultaneously. Selecting a vehicle
calls `POST /api/vehicle` with `{ "tag": "<VIN>" }`, and resets the
stability counters so the newly selected car is evaluated fresh.

That selection is written to `.active-vehicle.json` (override path with
`ACTIVE_VEHICLE_PATH`) the same way the on/off switch is persisted. A
`pm2 restart` or deploy keeps the last VIN; it does **not** fall back to
`TESLA_VEHICLE_TAG`, Model 3, or the first car in the Tesla list. If
nothing has been saved yet, the active vehicle stays unset until someone
picks one in the UI.

## Charge limit

The Vehicle card has a slider/input to set the car's own charge-limit
percentage (50-100%) directly on the vehicle - the same setting as the
Tesla app's charge limit slider, not something evcharge tracks
separately. It calls `POST /api/charge-limit` with `{ "percent": <50-100> }`.
Once the vehicle reports `charging_state: "Complete"` (it hit that limit),
the controller already turns solar-charging automation off automatically
(see the charge-complete auto-off behavior above).
