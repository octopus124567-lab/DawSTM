# Prochain Arrêt relay (Cloudflare Worker)

Lets anyone use the app without an STM key. The Worker holds one key (as a Cloudflare
secret, never sent to phones), fetches the STM live feeds, and shares the same copy with
every user: STM sees a few requests a minute however many people use the app.

| Path        | STM feed                      | Shared copy kept |
|-------------|-------------------------------|------------------|
| `/vehicles` | GTFS-rt vehicle positions     | 15 s             |
| `/trips`    | GTFS-rt trip updates          | 60 s             |
| `/alerts`   | i3 service messages           | 120 s            |

Only pages listed in `ALLOWED_ORIGINS` (wrangler.toml) may use it. If STM is briefly
down, the last good copy (up to 10 min old) is served.

## First-time setup

Run these in this folder (PowerShell). Version 3 of wrangler works with Node 20.

1. Create a free account at https://dash.cloudflare.com/sign-up
2. `npx wrangler@3 login` (opens the browser to allow wrangler into your account)
3. `npx wrangler@3 deploy` (prints the Worker's address, `https://prochain-arret.<name>.workers.dev`)
4. `npx wrangler@3 secret put STM_KEY` (paste your STM key when asked)
5. Open `https://prochain-arret.<name>.workers.dev/` and it should say the relay is running.

Then put that address in `RELAY_URL` near the top of the realtime section in `web/engine.js`.

## Later

- Change the key: run step 4 again.
- Change the code: edit `worker.js`, then `npx wrangler@3 deploy`.
- Usage: Cloudflare dashboard → Workers & Pages → prochain-arret → Metrics.
  The free plan allows 100,000 requests a day.
- Local test: put `STM_KEY=...` in `.dev.vars` (never committed), then `npx wrangler@3 dev`.
