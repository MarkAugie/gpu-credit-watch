# GPU Credit Watch

A one-glance status page for a GPU cloud account: **what's running, what it costs per hour, roughly how much credit is left**, and a red warning before a forgotten instance burns through the budget. No console login needed to check it, and it works on a phone.

**▶ Live demo (pretend account, nothing real):** https://augielab.dev/credits/

Built for [Lambda Cloud](https://lambda.com) using its [public API](https://docs.lambda.com/api/cloud). Not affiliated with or endorsed by Lambda.

## Why

GPU instances bill by the hour, and an 8× H100 machine costs about $37 an hour (Lambda's listed price, December 2026). The classic mistake is launching one, going home, and forgetting it. Credits disappear overnight, and after that it bills the card on file. The cloud console shows this, but you have to log in and go looking. This page shows it at a glance, refreshes every minute, and turns red when something has been running for hours.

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
   GET /instances        adds price × time since first_healthy    running totals     any browser
   GET /filesystems      and between checks
```

1. Each check asks the API two questions with `GET` requests, one after the other (Lambda allows about one request per second): which instances are running (each with `price_cents_per_hour` and `first_healthy`) and which filesystems exist (with `bytes_used`).
2. A new instance is charged from when it became healthy (Lambda bills from then); after that, its hourly price is added for the time between checks. Totals live in a small D1 database, and the math runs in SQL so two checks at the same moment can't count the same minutes twice.
3. You type the real credit balance from **Settings → Billing → Credits** in the Lambda console. The page subtracts what it has counted since.

**Why an estimate?** The API lists instances and prices but has no endpoint for the credit balance itself. Lambda's Billing page is the official number, but it's updated weekly, after each billing cycle. So re-enter the balance right after a cycle, and treat the page as the early warning in between.

**Read only toward Lambda:** the code only ever sends `GET` requests to Lambda (alerts are a separate `POST` to ntfy). It cannot launch, restart or terminate anything. Treat the API key as able to do anything on the account, so it's stored as a Cloudflare secret and never reaches the browser. The owner's password travels in an `Authorization` header, not the web address.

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
   - `LAMBDA_API_KEY` (**Secret**): a key from https://cloud.lambda.com/api-keys
   - `STATUS_KEY` (**Secret**): a password of your choice; needed to set the balance
   - `PUBLIC_STATUS` = `true` (optional): anyone with the link can **view** the status without the password. The owner taps **Owner sign-in** to set the balance or send a test alert.
   - `NTFY_TOPIC` (**Secret**, optional): turns on phone alerts. See below.
   - Optional tuning: `ALERT_HOURS` (default `4`), `NIGHT_HOUR` (default `22`, i.e. 10 PM), `TZ` (default `America/Los_Angeles`), `ALERT_LINK` (the page a notification opens), `LAMBDA_FS_PRICE`.
4. **Redeploy**, open the site, sign in with the password, and enter your credit balance.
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

Alerts are checked on every check, so set up the 5-minute ping above. That way they arrive even when nobody has the page open. Each alert is sent once (once per night for the overnight one), so it doesn't nag, even for a machine that runs for weeks. Setting a new balance re-arms the low-credit alerts.

## Command-line version

No server needed. Python 3.8+, nothing to install:

```
export LAMBDA_API_KEY='secret_...'
python3 cli/lambda_burn.py                  # one check
python3 cli/lambda_burn.py --watch 5 --budget 200 --alert-hours 4
```

```
  instance   big-training         $  36.72/h  8x H100 (80 GB SXM5), us-east-1  up 5.0 h
  filesystem datasets             $   0.14/h  500.0 GiB used, us-east-1, bills even if unused
  TOTAL                           $  36.86/h  (about $884.61/day)
```

## Limits

- **An estimate, not the bill.** Lambda's Billing page is official and updates weekly. Prices from the API are before sales tax/VAT.
- **Checks only see what's there when they run.** The last few minutes before an instance is terminated aren't counted, and one started and stopped between two checks is missed. That's why the 5-minute ping is worth setting up.
- **Booting instances aren't counted**; Lambda bills from when an instance passes its health checks (`first_healthy`). Unhealthy ones are counted, to err on the safe side.
- **Filesystems** use $0.20 per GiB-month by default (Lambda's published example rate). Set `LAMBDA_FS_PRICE` if yours differs.
- **Lots of instances:** without paging parameters Lambda returns every instance in one reply; the code also follows a `page_token` if one ever comes back.
- Prices come straight from the API, so new instance types are handled automatically.

---
Mark "Augie" Aughenbaugh · part of [AugieLab.dev](https://augielab.dev) · MIT License
