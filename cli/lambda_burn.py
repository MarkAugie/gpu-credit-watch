#!/usr/bin/env python3
"""
lambda_burn.py - what is my Lambda Cloud account spending right now?

Lists running instances and filesystems with their hourly cost, using the Lambda Cloud API.
READ ONLY: it only sends GET requests. It can't launch, restart or terminate anything.
No extra installs: plain Python 3.8+.

Setup (once):
  1. Make an API key at https://cloud.lambda.ai/api-keys
  2. Put it in an environment variable, not in this file:
       Linux/macOS:  export LAMBDA_API_KEY='secret_...'
       Windows:      setx LAMBDA_API_KEY "secret_..."   (then open a new terminal)

Use:
  python3 lambda_burn.py                       one check
  python3 lambda_burn.py --watch 5             check every 5 minutes, keep a running total
  python3 lambda_burn.py --watch 5 --budget 200 --alert-hours 4
                                               ... and warn when the estimate passes the budget
                                               or an instance has been seen running 4+ hours

Lambda has no API for the credit balance itself, so --watch only ESTIMATES spending from what it
sees between checks. The true numbers are in the Lambda console under Settings > Billing.
"""
import argparse, json, os, sys, time, urllib.request, urllib.error
from datetime import datetime

API = "https://cloud.lambda.ai/api/v1"
FS_PRICE = 0.20          # dollars per GiB per month, Lambda's published example rate; check the console for yours
BILLED = {"booting", "active", "unhealthy"}


def get(path, key):
    req = urllib.request.Request(API + path, headers={"Authorization": "Bearer " + key, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.load(r).get("data", [])
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            sys.exit("Lambda refused the API key. Check LAMBDA_API_KEY.")
        raise


def snapshot(key):
    """Return a list of (kind, id, name, detail, dollars_per_hour)."""
    items = []
    for i in get("/instances", key):
        if i.get("status") not in BILLED:
            continue
        t = i.get("instance_type") or {}
        rate = (t.get("price_cents_per_hour") or 0) / 100
        region = (i.get("region") or {}).get("name", "")
        items.append(("instance", i["id"], i.get("name") or i["id"][:8],
                      f'{t.get("description") or t.get("name", "?")}, {region}, {i.get("status")}', rate))
    try:
        for f in get("/file-systems", key):
            gib = (f.get("bytes_used") or 0) / 2**30
            region = (f.get("region") or {}).get("name", "")
            items.append(("filesystem", f["id"], f.get("name") or f["id"][:8],
                          f"{gib:,.1f} GiB used, {region}, bills even if unused", gib * FS_PRICE / 720))
    except Exception as e:  # filesystems are a bonus; don't fail the whole check
        print(f"(Couldn't list filesystems: {e})")
    return items


def show(items):
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
    if not items:
        print(f"[{stamp}] Nothing running, no filesystems. $0.00/hour.")
        return 0.0
    print(f"[{stamp}]")
    for kind, _, name, detail, rate in items:
        print(f"  {kind:<10} {name:<24} ${rate:>8.2f}/h   {detail}")
    total = sum(x[4] for x in items)
    print(f"  {'TOTAL':<35} ${total:>8.2f}/h   (about ${total * 24:,.2f}/day)")
    return total


def main():
    ap = argparse.ArgumentParser(description="Show what your Lambda Cloud account is spending right now (read only).")
    ap.add_argument("--watch", type=float, metavar="MIN", help="check every MIN minutes and keep a running estimate")
    ap.add_argument("--budget", type=float, metavar="USD", help="warn when the running estimate passes this")
    ap.add_argument("--alert-hours", type=float, default=4, metavar="H", help="warn about instances seen running this long (default 4)")
    a = ap.parse_args()
    key = os.environ.get("LAMBDA_API_KEY", "").strip()
    if not key:
        sys.exit("Set LAMBDA_API_KEY first (see the top of this file).")

    if not a.watch:
        show(snapshot(key))
        return

    first_seen, last = {}, None
    spent = 0.0
    print(f"Watching every {a.watch:g} min. Ctrl+C to stop. Estimates only; the console has the real bill.")
    while True:
        now = time.time()
        items = snapshot(key)
        if last:
            prev_t, prev = last
            ids = {x[1] for x in items}
            spent += sum(rate for _, id_, _, _, rate in prev if id_ in ids) * (now - prev_t) / 3600
        for x in items:
            first_seen.setdefault(x[1], now)
        show(items)
        print(f"  Estimated spent while watching: ${spent:,.2f}")
        if a.budget is not None and spent >= a.budget:
            print(f"  !!! Estimate has passed your ${a.budget:,.2f} budget.\a")
        for kind, id_, name, _, _ in items:
            hrs = (now - first_seen[id_]) / 3600
            if kind == "instance" and hrs >= a.alert_hours:
                print(f"  !!! {name} has been running at least {hrs:.1f} h. Terminate it if you're done.\a")
        last = (now, items)
        time.sleep(a.watch * 60)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print()
