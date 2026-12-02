# GPU Credit Watch

A one-glance status page for a GPU cloud account: **what's running, what it costs per hour, roughly how much credit is left**, and a red warning before a forgotten instance burns through the budget. No console login needed to check it, and it works on a phone.

**▶ Live demo (pretend account, nothing real):** https://augielab.dev/credits/

Built for [Lambda Cloud](https://lambda.ai) using its public API. Not affiliated with or endorsed by Lambda.

## Why

GPU instances bill by the hour, and an 8× H100 machine costs over $20 an hour. The classic mistake is launching one, going home, and forgetting it. Credits disappear overnight, and after that it bills the card on file. The cloud console shows this, but you have to log in and go looking. This page shows it at a glance, refreshes every minute, and turns red when something has been running for hours.

## What it shows

- **Estimated credits left** (amber under $60, red under $20)
- **Burn rate** in dollars per hour, right now
- **Each running instance:** GPU type, region, price per hour, how long it's been running, cost so far. Red after 4 hours, and red 🌙 if it's still running after 10 PM ("forgot it?").
- **Filesystems**, which keep billing even when no instance is running
- Recently finished instances and what they cost
- **Phone alerts when nobody's looking** (optional, free): a push notification, once each, when an instance has run 4 hours, when anything is still running after 10 PM, and when credits drop under $60 and under $20
- **Installs like an app:** "Add to Home Screen" on a phone gives it its own icon, full screen, refreshing every minute

## How it works

```
Lambda Cloud API  →  Cloudflare Pages Function (every check)  →  D1 database  →  status page
   GET /instances        adds price × time between checks         running totals     any browser
   GET /file-systems
```

1. Each check asks the API two **read-only** questions: which instances are running (each comes with `price_cents_per_hour`) and which filesystems exist (with `bytes_used`).
2. For each instance seen running at two checks in a row, it adds its hourly price for the time in between and keeps the total in a small D1 database.
3. You type the real credit balance once, from **Settings → Billing → Credits** in the Lambda console. The page subtracts what it has counted since.

**Why an estimate?** The API lists instances and prices but has no endpoint for the credit balance itself. The Billing page is the exact number; this is the quick look that warns you in time. Re-enter the balance now and then to stay in step.

**Read only:** the code only ever sends `GET` requests. It cannot launch, restart or terminate anything. The API key is stored as a Cloudflare secret and never reaches the browser.

## Files

| File | What it is |
|---|---|
| `functions/api/lambda.js` | The Cloudflare Pages Function: checks the API, keeps the totals, serves the status JSON |
| `public/index.html` | The status page (no build step, no libraries) |
| `cli/lambda_burn.py` | A one-file command-line version: `python3 lambda_burn.py --watch 5 --budget 200` |

## Set it up (about 15 minutes, free tier)

1. **Fork or copy this repo**, then in Cloudflare create a **Pages** project from it. Build command: none. Output directory: `public`.
2. **Create a D1 database** (Cloudflare → Storage & Databases → D1) and bind it to the Pages project as **`DB`** (Settings → Bindings). The tables create themselves.
3. **Add settings** (Settings → Variables and Secrets):
   - `LAMBDA_API_KEY` (**Secret**): a key from https://cloud.lambda.ai/api-keys
   - `STATUS_KEY` (**Secret**): a password of your choice; needed to set the balance
   - `PUBLIC_STATUS` = `true` (optional): anyone with the link can **view** the status without the password. Setting the balance still needs it.
   - `NTFY_TOPIC` (**Secret**, optional): turns on phone alerts. See below.
   - Optional tuning: `ALERT_HOURS` (default `4`), `NIGHT_HOUR` (default `22`, i.e. 10 PM), `TZ` (default `America/Los_Angeles`), `ALERT_LINK` (the page a notification opens), `LAMBDA_FS_PRICE`.
4. **Redeploy**, open the site, enter the password and your credit balance.
5. Optional, so it keeps counting when nobody has the page open: ping it every 5 minutes from any always-on machine:
   ```
   */5 * * * * curl -s "https://YOUR-SITE.pages.dev/api/lambda?tick=1" >/dev/null
   ```
   The tick needs no password and returns nothing but `{"ok":true}`. Checks are limited to one every 30 seconds.

## Phone alerts (ntfy)

[ntfy](https://ntfy.sh) is a free push-notification app (Android and iPhone), with no account needed.

1. Install the ntfy app and **subscribe to a channel name that's hard to guess**, like `credits-7fq2k9xw`. Anyone who knows the name can read it, so treat it like a password.
2. Add that name as the `NTFY_TOPIC` secret in Cloudflare and redeploy.
3. On the status page (with the password), tap **Send a test alert**.

Alerts are checked on every check, so set up the 5-minute ping above. That way they arrive even when nobody has the page open. Each alert is sent once (once per night for the overnight one), so it doesn't nag. Setting a new balance re-arms the low-credit alerts.

## Command-line version

No server needed. Python 3.8+, nothing to install:

```
export LAMBDA_API_KEY='secret_...'
python3 cli/lambda_burn.py                  # one check
python3 cli/lambda_burn.py --watch 5 --budget 200 --alert-hours 4
```

```
instance   big-training   $   23.92/h   8x H100 (80 GB SXM5), us-east-1, active
filesystem datasets       $    0.14/h   500.0 GiB used, us-east-1, bills even if unused
TOTAL                     $   24.06/h   (about $577.44/day)
```

## Limits

- Counts only what it sees: an instance started and stopped between two checks is missed. That's why the 5-minute tick is worth setting up.
- Filesystem cost uses $0.20 per GiB-month by default (Lambda's published example rate). Set `LAMBDA_FS_PRICE` if yours differs.
- Prices come straight from the API, so new instance types are handled automatically.

---
Mark "Augie" Aughenbaugh · part of [AugieLab.dev](https://augielab.dev) · MIT License
