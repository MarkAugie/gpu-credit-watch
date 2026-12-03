// GPU Credit Watch: status page backend for Lambda Cloud credits (Cloudflare Pages Function + D1).
//   GET  /api/lambda               -> check Lambda now (at most every 30 s), return the summary. Needs the password
//                                     (header "Authorization: Bearer <STATUS_KEY>", or ?key=) unless PUBLIC_STATUS=true
//   GET  /api/lambda?tick=1        -> check only, returns {ok}. For an every-5-minutes ping (e.g. a cron on the Pi).
//   POST /api/lambda  {balance}    -> set the credit balance as of now (from Lambda's Settings > Billing > Credits)
//   POST /api/lambda  {test:true}  -> send a test phone alert
// READ ONLY toward Lambda: only GET requests go to Lambda (list instances, list filesystems). It never launches,
// restarts or terminates anything. (The Lambda API key itself is not read-only; it's kept in a Cloudflare secret.)
// Lambda has no API for the credit balance, so spending is ESTIMATED: each healthy instance's hourly price is added
// for the time it was seen running (from its first_healthy time, then between checks).
// Settings: LAMBDA_API_KEY secret (cloud.lambda.com > API keys), STATUS_KEY secret (the owner's password),
// optional PUBLIC_STATUS=true (anyone with the link can view; only the owner can set the balance or send a test),
// optional LAMBDA_FS_PRICE (dollars per GiB-month, default 0.20), ALERT_LINK (page a notification opens).
// Phone alerts (optional): NTFY_TOPIC secret = a private ntfy.sh channel name. Alerts go out once each, from any check
// (page open, or the 5-minute tick): an instance running ALERT_HOURS (default 4), anything still running after NIGHT_HOUR
// (default 22 = 10 PM, in TZ, default America/Los_Angeles) for at least an hour, and credits under $60 and under $20.
const dbOf = env => env.DB;   // D1 binding named DB

const API = 'https://cloud.lambda.com/api/v1';
const MIN_GAP = 30e3;                          // don't ask Lambda more than every 30 seconds
const BILLED = ['active', 'unhealthy'];        // Lambda bills from when an instance passes its health checks
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const numEnv = (v, d) => (v === undefined || v === null || String(v).trim() === '' || !Number.isFinite(Number(v))) ? d : Number(v);
function sameKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0;
}
// The password comes in the Authorization header (preferred, stays out of logs and history) or ?key=.
function passwordOf(request) {
  const h = request.headers.get('authorization') || '';
  if (/^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  return (new URL(request.url).searchParams.get('key') || '').trim();
}

async function tables(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS lambda_track (id TEXT PRIMARY KEY, kind TEXT, name TEXT, type TEXT, region TEXT,
    rate REAL, first_seen INTEGER, last_seen INTEGER, cost REAL, live INTEGER, info TEXT)`).run();
  await DB.prepare('CREATE TABLE IF NOT EXISTS lambda_meta (k TEXT PRIMARY KEY, v TEXT)').run();
}
const meta = async (DB, k) => { const r = await DB.prepare('SELECT v FROM lambda_meta WHERE k = ?1').bind(k).first(); return r ? r.v : null; };
const setMeta = (DB, k, v) => DB.prepare('INSERT INTO lambda_meta (k, v) VALUES (?1, ?2) ON CONFLICT (k) DO UPDATE SET v = ?2').bind(k, String(v)).run();

// One GET to Lambda. Lambda allows about one request per second, so on a 429 wait and try once more.
async function lambdaGet(env, path) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, { headers: { authorization: 'Bearer ' + String(env.LAMBDA_API_KEY).trim(), accept: 'application/json' } });
    if (r.status === 429 && attempt === 0) { await sleep(1500); continue; }
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('key'), { code: 'key' });
    if (!r.ok) throw Object.assign(new Error('lambda'), { code: 'lambda', status: r.status });
    return r.json();
  }
}
// All instances. With no paging parameters Lambda returns every instance; follow page_token anyway if one comes back.
async function listInstances(env) {
  const out = []; let token = null;
  for (let page = 0; page < 20; page++) {
    const j = await lambdaGet(env, '/instances' + (token ? '?page_token=' + encodeURIComponent(token) : ''));
    if (Array.isArray(j.data)) out.push(...j.data);
    token = j.page_token; if (!token) break;
    await sleep(1100);
  }
  return out;
}
async function listFilesystems(env) {
  try { return (await lambdaGet(env, '/filesystems')).data || []; }
  catch (e) { if (e.status === 404) return (await lambdaGet(env, '/file-systems')).data || []; throw e; }   // older path, still supported
}

// One check: list what's running now, add cost for the time since the last check.
async function check(env, DB) {
  const now = Date.now();
  // Claim this check in a single statement, so two checks at the same moment can't both run (no double counting).
  const claim = await DB.prepare(`INSERT INTO lambda_meta (k, v) VALUES ('last_check', ?1)
    ON CONFLICT (k) DO UPDATE SET v = ?1 WHERE CAST(lambda_meta.v AS INTEGER) <= ?2`).bind(String(now), now - MIN_GAP).run();
  if (claim && claim.meta && claim.meta.changes === 0) return { skipped: true };
  const instances = await listInstances(env);
  await sleep(1100);                                   // stay under one request per second
  const filesystems = await listFilesystems(env).catch(() => null);
  const fsPrice = numEnv(env.LAMBDA_FS_PRICE, 0.20);
  // Time before the balance was set (or tracking began) is never charged.
  const floor = Number(await meta(DB, 'balance_at')) || Number(await meta(DB, 'since')) || now;
  const seen = [];
  const rows = (await DB.prepare('SELECT id, kind FROM lambda_track WHERE live = 1').all()).results;
  const stmts = [];
  // New row: charge from its start (first_healthy for instances) to now. Existing row: SQL adds rate x time since
  // its own last_seen, using the row's own values, so the math can't be applied twice for one gap.
  const upsert = (id, kind, name, type, region, rate, start, info) => {
    seen.push(id);
    const from = Math.min(now, Math.max(start, floor));
    stmts.push(DB.prepare(`INSERT INTO lambda_track (id, kind, name, type, region, rate, first_seen, last_seen, cost, live, info)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10)
      ON CONFLICT (id) DO UPDATE SET name = ?3, type = ?4, region = ?5,
        cost = cost + MAX(0, ?8 - last_seen) / 3600000.0 * rate, rate = ?6, last_seen = MAX(last_seen, ?8), live = 1, info = ?10`)
      .bind(id, kind, name, type, region, rate, start, now, (now - from) / 3600e3 * rate, info));
  };
  for (const i of instances) {
    if (!BILLED.includes(i.status)) continue;
    const t = i.instance_type || {};
    const healthy = Date.parse(i.first_healthy || '') || now;
    upsert('i:' + i.id, 'inst', i.name || i.hostname || String(i.id).slice(0, 8), t.description || t.name || '?', (i.region && i.region.name) || '',
      (Number(t.price_cents_per_hour) || 0) / 100, Math.min(healthy, now), JSON.stringify({ status: i.status, fs: i.file_system_names || [] }));
  }
  if (filesystems) for (const f of filesystems) {
    const gib = (Number(f.bytes_used) || 0) / 2 ** 30;
    upsert('f:' + f.id, 'fs', f.name || String(f.id).slice(0, 8), 'filesystem', (f.region && f.region.name) || '', gib * fsPrice / 720,
      now, JSON.stringify({ gib: Math.round(gib * 10) / 10, in_use: !!f.is_in_use }));
  }
  // Gone since the last check: stop counting. (The last few minutes before it was terminated aren't added.)
  for (const r of rows) if (!seen.includes(r.id) && (r.kind === 'inst' || filesystems)) stmts.push(DB.prepare('UPDATE lambda_track SET live = 0 WHERE id = ?1').bind(r.id));
  if (stmts.length) await DB.batch(stmts);
  await setMeta(DB, 'fs_error', filesystems ? 0 : now);
  await setMeta(DB, 'last_ok', now);
  return { checked: now };
}

// ---------- phone alerts (ntfy.sh) ----------
async function notify(env, title, body, priority = 4, tags = 'warning') {
  if (!env.NTFY_TOPIC) return false;
  try {
    const r = await fetch('https://ntfy.sh/' + encodeURIComponent(String(env.NTFY_TOPIC).trim()), {
      method: 'POST', body,
      headers: Object.assign({ Title: title, Priority: String(priority), Tags: tags }, env.ALERT_LINK ? { Click: env.ALERT_LINK } : {}),
    });
    return r.ok;
  } catch (e) { return false; }
}
// Send each alert once: remember it in lambda_meta under its key.
async function once(DB, key, send) {
  if (await meta(DB, key)) return;
  await setMeta(DB, key, Date.now());
  if (!(await send())) await DB.prepare('DELETE FROM lambda_meta WHERE k = ?1').bind(key).run();   // try again next check
}
// Local date and hour in the configured time zone (falls back to Los Angeles if TZ isn't valid).
function tzOf(env) { const tz = env.TZ || 'America/Los_Angeles'; try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return { tz, bad: false }; } catch (e) { return { tz: 'America/Los_Angeles', bad: true }; } }
function localNow(env, shiftMs = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tzOf(env).tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(Date.now() - shiftMs)).reduce((o, p) => (o[p.type] = p.value, o), {});
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}
const settings = env => ({ hrs: numEnv(env.ALERT_HOURS, 4), night: numEnv(env.NIGHT_HOUR, 22) });
const isNight = (env, hour) => { const { night } = settings(env); return hour >= night || hour < 5; };
async function alerts(env, DB) {
  if (!env.NTFY_TOPIC) return;
  const s = await summary(DB, env), money = v => '$' + v.toFixed(2);
  const { hrs } = settings(env);
  const L = localNow(env), evening = localNow(env, 6 * 3600e3).day;   // the night of 11 PM and 1 AM share one date
  for (const x of s.live.filter(x => x.kind === 'inst')) {
    const up = (Date.now() - x.first_seen) / 3600e3;
    const id = x.name + '|' + x.first_seen;
    if (up >= hrs) await once(DB, `alert:long:${id}`, () => notify(env, `${x.name} has run ${Math.floor(up)} hours`,
      `${x.type}, ${money(x.rate)}/hour, about ${money(x.cost)} so far. Terminate it if you're done.`, 4, 'hourglass'));
    // Overnight: only for something that has been up at least an hour (not one just launched after midnight).
    if (isNight(env, L.hour) && up >= 1) {
      const overnight = x.rate * 10, gone = s.remaining !== null && s.remaining <= 0, cap = s.remaining !== null && s.remaining < overnight;
      const tail = gone ? 'Credits are used up; this is billing the card on file.'
        : cap ? `At this rate the credits run out in about ${(s.remaining / s.burn_per_hour).toFixed(1)} hours.` : `Overnight that's about ${money(overnight)}.`;
      await once(DB, `alert:night:${id}:${evening}`, () => notify(env, `Still running tonight: ${x.name}`, `${x.type} at ${money(x.rate)}/hour. Forgot it? ${tail}`, 5, 'crescent_moon'));
    }
  }
  if (s.remaining !== null) for (const lim of [60, 20])
    if (s.remaining < lim) await once(DB, `alert:low:${lim}`, () => notify(env, `GPU credits under ${money(lim)}`,
      `About ${money(Math.max(0, s.remaining))} left, burning ${money(s.burn_per_hour)}/hour. After the credits run out it bills the card on file.`, lim === 20 ? 5 : 4, 'money_with_wings'));
  // Tidy: forget alert records older than two weeks, but only for machines that are no longer running
  // (so a machine up for weeks doesn't get its "has run N hours" alert a second time).
  const liveIds = new Set(s.live.filter(x => x.kind === 'inst').map(x => x.name + '|' + x.first_seen));
  const old = (await DB.prepare("SELECT k FROM lambda_meta WHERE (k LIKE 'alert:long:%' OR k LIKE 'alert:night:%') AND CAST(v AS INTEGER) < ?1").bind(Date.now() - 14 * 864e5).all()).results;
  for (const { k } of old) { const id = k.replace(/^alert:(long|night):/, '').replace(/:\d{4}-\d{2}-\d{2}$/, ''); if (!liveIds.has(id)) await DB.prepare('DELETE FROM lambda_meta WHERE k = ?1').bind(k).run(); }
}

async function summary(DB, env) {
  const all = (await DB.prepare('SELECT * FROM lambda_track ORDER BY live DESC, last_seen DESC').all()).results;
  const total = all.reduce((s, r) => s + r.cost, 0);
  const balance = await meta(DB, 'balance'), baseCost = Number(await meta(DB, 'balance_cost')) || 0;
  const live = all.filter(r => r.live);
  const { hrs, night } = settings(env), T = tzOf(env);
  return {
    last_check: Number(await meta(DB, 'last_ok')) || null,
    balance: balance === null ? null : Number(balance), balance_at: Number(await meta(DB, 'balance_at')) || null,
    spent_since_balance: total - baseCost,
    remaining: balance === null ? null : Number(balance) - (total - baseCost),
    spent_total: total,
    burn_per_hour: live.reduce((s, r) => s + r.rate, 0),
    tracking_since: Number(await meta(DB, 'since')) || null,
    fs_error: Number(await meta(DB, 'fs_error')) || 0,
    alerts_on: !!env.NTFY_TOPIC, alert_hours: hrs, night_hour: night, night_now: isNight(env, localNow(env).hour), tz_bad: T.bad,
    live: live.map(r => ({ kind: r.kind, name: r.name, type: r.type, region: r.region, rate: r.rate, first_seen: r.first_seen, last_seen: r.last_seen, cost: r.cost, info: JSON.parse(r.info || '{}') })),
    recent: all.filter(r => !r.live).slice(0, 8).map(r => ({ kind: r.kind, name: r.name, type: r.type, rate: r.rate, first_seen: r.first_seen, last_seen: r.last_seen, cost: r.cost })),
  };
}

const authed = (request, env) => !!env.STATUS_KEY && sameKey(passwordOf(request), String(env.STATUS_KEY).trim());
const publicView = env => String(env.PUBLIC_STATUS).toLowerCase() === 'true';

export async function onRequestGet({ request, env }) {
  const DB = dbOf(env), url = new URL(request.url);
  const tick = url.searchParams.get('tick'), owner = authed(request, env), ok = owner || publicView(env);
  if (!tick && !ok) return json({ ok: false, error: 'key' }, 401);          // check the password before touching anything
  if (!DB) return json({ ok: false, error: 'setup', missing: ['DB'] });
  await tables(DB);
  if (!(await meta(DB, 'since'))) await setMeta(DB, 'since', Date.now());
  if (!env.LAMBDA_API_KEY) return json({ ok: false, error: 'nolambdakey' });
  let err = null;
  try { const c = await check(env, DB); if (c && c.checked) await alerts(env, DB); } catch (e) { err = e.code || 'lambda'; }
  if (!ok) return json({ ok: !err, error: err || undefined });              // the tick ping learns nothing else
  return json({ ok: true, error: err || undefined, owner, public: publicView(env), ...(await summary(DB, env)) });
}

export async function onRequestPost({ request, env }) {
  const DB = dbOf(env);
  if (!authed(request, env)) return json({ ok: false, error: 'key' }, 401);
  if (!DB) return json({ ok: false, error: 'setup' });
  await tables(DB);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'bad' }, 400);
  if (body.test === true) {
    const sent = await notify(env, 'Test alert from GPU Credit Watch', 'If you can read this on your phone, alerts work.', 3, 'white_check_mark');
    return json({ ok: sent, error: sent ? undefined : (env.NTFY_TOPIC ? 'ntfy' : 'nontfy') });
  }
  const raw = body.balance;
  const bal = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
  if (!Number.isFinite(bal) || bal < 0 || bal > 1e6) return json({ ok: false, error: 'bad' }, 400);
  // Bring the running total up to date first, so the new balance starts from right now.
  if (env.LAMBDA_API_KEY) {
    try { await setMeta(DB, 'last_check', 0); const c = await check(env, DB); if (c && c.skipped) await sleep(4000); }   // another check was mid-flight: let it finish
    catch (e) {}
  }
  const total = (await DB.prepare('SELECT COALESCE(SUM(cost), 0) AS c FROM lambda_track').first()).c;
  await DB.prepare("DELETE FROM lambda_meta WHERE k LIKE 'alert:low:%'").run();   // new balance: low-credit alerts can fire again
  await setMeta(DB, 'balance', bal); await setMeta(DB, 'balance_cost', total); await setMeta(DB, 'balance_at', Date.now());
  return json({ ok: true, owner: true, public: publicView(env), ...(await summary(DB, env)) });
}
