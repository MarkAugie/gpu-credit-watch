#!/usr/bin/env python3
"""
lambda_burn.py - what is my Lambda Cloud account spending right now?

Lists running instances and filesystems with their hourly cost, using the Lambda Cloud API.
Only GET requests go to Lambda: it can't launch, restart or terminate anything.
(The API key itself isn't read-only, so keep it private.)
No extra installs: plain Python 3.8+.

Setup (once):
  1. Make an API key at https://cloud.lambda.com/api-keys
  2. Put it in an environment variable, not in this file:
       Linux/macOS:  export LAMBDA_API_KEY='secret_...'
       Windows:      setx LAMBDA_API_KEY "secret_..."   (then open a new terminal)

Use:
  python3 lambda_burn.py                       one check
  python3 lambda_burn.py --watch 5             check every 5 minutes, keep a running total
  python3 lambda_burn.py --watch 5 --budget 200 --alert-hours 4
                                               ... and warn (once each) when the estimate passes the budget
                                               or an instance has been running 4+ hours

Lambda has no API for the credit balance itself, so --watch only ESTIMATES spending from what it
sees. Lambda's Billing page is the official number (updated weekly). Prices are before sales tax.
"""
import argparse, json, os, sys, time, urllib.parse, urllib.request, urllib.error
from datetime import datetime, timezone

API = "https://cloud.lambda.com/api/v1"
FS_PRICE = 0.20          # dollars per GiB per month, Lambda's published example rate; check the console for yours
BILLED = {"active", "unhealthy"}   # Lambda bills from when an instance passes its health checks


class LambdaError(Exception):
    pass


def get(path, key):
    """One GET. Lambda allows about one request per second: on a 429, wait and try once more."""
    for attempt in range(2):
        req = urllib.request.Request(API + path, headers={"Authorization": "Bearer " + key, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                sys.exit("Lambda refused the API key. Check LAMBDA_API_KEY.")
            if e.code == 429 and attempt == 0:
                time.sleep(1.5)
                continue
            raise LambdaError(f"Lambda answered HTTP {e.code} for {path}")
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise LambdaError(f"Couldn't reach Lambda: {getattr(e, 'reason', e)}")
        except ValueError:
            raise LambdaError(f"Lambda sent something that isn't JSON for {path}")


def list_instances(key):
    """All instances. With no paging parameters Lambda returns every one; follow page_token if one comes back."""
    out, token = [], None
    for _ in range(20):
        j = get("/instances" + ("?page_token=" + urllib.parse.quote(token) if token else ""), key)
        out += j.get("data") or []
        token = j.get("page_token")
        if not token:
            break
        time.sleep(1.1)
    return out


def list_filesystems(key):
    try:
        return get("/filesystems", key).get("data") or []
    except LambdaError as e:
        if "HTTP 404" in str(e):
            return get("/file-systems", key).get("data") or []   # older path, still supported
        raise


def hours_up(first_healthy):
    try:
        t = datetime.fromisoformat(str(first_healthy).replace("Z", "+00:00"))
        return max(0.0, (datetime.now(timezone.utc) - t).total_seconds() / 3600)
    except (TypeError, ValueError):
        return None


def snapshot(key):
    """Return a list of dicts: kind, id, name, detail, rate ($/hour), hours (up time, if known)."""
    items = []
    for i in list_instances(key):
        if i.get("status") not in BILLED:
            continue
        t = i.get("instance_type") or {}
        region = (i.get("region") or {}).get("name", "")
        items.append({"kind": "instance", "id": i["id"], "name": i.get("name") or str(i["id"])[:8],
                      "detail": f'{t.get("description") or t.get("name", "?")}, {region}',
                      "rate": (t.get("price_cents_per_hour") or 0) / 100, "hours": hours_up(i.get("first_healthy"))})
    time.sleep(1.1)   # stay under one request per second
    try:
        for f in list_filesystems(key):
            gib = (f.get("bytes_used") or 0) / 2**30
            region = (f.get("region") or {}).get("name", "")
            items.append({"kind": "filesystem", "id": f["id"], "name": f.get("name") or str(f["id"])[:8],
                          "detail": f"{gib:,.1f} GiB used, {region}, bills even if unused", "rate": gib * FS_PRICE / 720, "hours": None})
    except LambdaError as e:   # filesystems are a bonus; don't fail the whole check
        print(f"  (Couldn't list filesystems: {e})")
    return items


def show(items):
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
    if not items:
        print(f"[{stamp}] Nothing running, no filesystems. $0.00/hour.")
        return 0.0
    print(f"[{stamp}]")
    for x in items:
        up = f"up {x['hours']:.1f} h" if x["hours"] is not None else ""
        print(f"  {x['kind']:<10} {x['name']:<20} ${x['rate']:>7.2f}/h  {x['detail']}  {up}".rstrip())
    total = sum(x["rate"] for x in items)
    print(f"  {'TOTAL':<31} ${total:>7.2f}/h  (about ${total * 24:,.2f}/day)")
    return total


def main():
    ap = argparse.ArgumentParser(description="Show what your Lambda Cloud account is spending right now (only GET requests).")
    ap.add_argument("--watch", type=float, metavar="MIN", help="check every MIN minutes and keep a running estimate")
    ap.add_argument("--budget", type=float, metavar="USD", help="with --watch: warn once when the running estimate passes this")
    ap.add_argument("--alert-hours", type=float, default=4, metavar="H", help="warn once about instances running this long (default 4)")
    a = ap.parse_args()
    if a.watch is not None and a.watch <= 0:
        ap.error("--watch needs a number of minutes above 0")
    if a.budget is not None and a.watch is None:
        print("(--budget only applies with --watch; showing one check.)")
    key = os.environ.get("LAMBDA_API_KEY", "").strip()
    if not key:
        sys.exit("Set LAMBDA_API_KEY first (see the top of this file).")

    if not a.watch:
        try:
            items = snapshot(key)
        except LambdaError as e:
            sys.exit(str(e))
        show(items)
        for x in items:
            if x["kind"] == "instance" and x["hours"] is not None and x["hours"] >= a.alert_hours:
                print(f"  !!! {x['name']} has been running {x['hours']:.1f} h. Terminate it if you're done.")
        return

    last, spent, warned = None, 0.0, set()
    print(f"Watching every {a.watch:g} min. Ctrl+C to stop. Estimates only; Lambda's Billing page is the official number.")
    while True:
        now = time.time()
        try:
            items = snapshot(key)
        except LambdaError as e:
            print(f"[{datetime.now():%H:%M}] {e}. Trying again next round.")
            time.sleep(a.watch * 60)
            continue
        if last:
            prev_t, prev = last
            ids = {x["id"] for x in items}
            spent += sum(x["rate"] for x in prev if x["id"] in ids) * (now - prev_t) / 3600
        show(items)
        print(f"  Estimated spent while watching: ${spent:,.2f}")
        if a.budget is not None and spent >= a.budget and "budget" not in warned:
            warned.add("budget")
            print(f"  !!! Estimate has passed your ${a.budget:,.2f} budget.\a")
        for x in items:
            if x["kind"] == "instance" and x["hours"] is not None and x["hours"] >= a.alert_hours and x["id"] not in warned:
                warned.add(x["id"])
                print(f"  !!! {x['name']} has been running {x['hours']:.1f} h. Terminate it if you're done.\a")
        last = (now, items)
        time.sleep(a.watch * 60)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print()
