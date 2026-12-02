// Lambda Cloud credit tracker for the private stats page.
//   GET  /api/lambda?key=STATUS_KEY       -> check Lambda now (at most every 30 s), return the summary
//        (no key needed when PUBLIC_STATUS=true: a read-only status page anyone with the link can view)
//   GET  /api/lambda?tick=1               -> check only, returns {ok}. For an optional every-5-minutes ping (e.g. a cron on the Pi).
//   POST /api/lambda?key=STATUS_KEY {balance}  -> set the credit balance as of now (copy it from Lambda's Settings > Billing > Credits)
// READ ONLY toward Lambda: this file only ever sends GET requests (list instances, list filesystems). It never launches,
// restarts or terminates anything. Lambda has no API for the credit balance itself, so spending is ESTIMATED:
// an instance's hourly price is added for the time between two checks that both saw it running.
// Settings: LAMBDA_API_KEY secret (from cloud.lambda.ai/api-keys), STATUS_KEY secret (password for setting the balance),
// optional PUBLIC_STATUS=true (viewing needs no password), optional LAMBDA_FS_PRICE (dollars per GiB-month, default 0.20).
const dbOf = env => env.DB;   // D1 binding named DB

const API = 'https://cloud.lambda.ai/api/v1';
const MIN_GAP = 30e3;                 // don't ask Lambda more than every 30 seconds
const BILLED = ['booting', 'active', 'unhealthy'];   // counted as running (booting included, to err on the safe side)
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
function sameKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0;
}

async function tables(DB) {
  await DB.prepare(`CREATE TABLE IF NOT EXISTS lambda_track (id TEXT PRIMARY KEY, kind TEXT, name TEXT, type TEXT, region TEXT,
    rate REAL, first_seen INTEGER, last_seen INTEGER, cost REAL, live INTEGER, info TEXT)`).run();
  await DB.prepare('CREATE TABLE IF NOT EXISTS lambda_meta (k TEXT PRIMARY KEY, v TEXT)').run();
}
const meta = async (DB, k) => { const r = await DB.prepare('SELECT v FROM lambda_meta WHERE k = ?1').bind(k).first(); return r ? r.v : null; };
const setMeta = (DB, k, v) => DB.prepare('INSERT INTO lambda_meta (k, v) VALUES (?1, ?2) ON CONFLICT (k) DO UPDATE SET v = ?2').bind(k, String(v)).run();

async function lambdaGet(env, path) {
  const r = await fetch(API + path, { headers: { authorization: 'Bearer ' + String(env.LAMBDA_API_KEY).trim(), accept: 'application/json' } });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error('key'), { code: 'key' });
  if (!r.ok) throw Object.assign(new Error('lambda'), { code: 'lambda', status: r.status });
  const j = await r.json(); return Array.isArray(j.data) ? j.data : [];
}

// One check: list what's running now, add cost for the time since the last check.
async function check(env, DB) {
  const now = Date.now();
  const last = Number(await meta(DB, 'last_check')) || 0;
  if (now - last < MIN_GAP) return { skipped: true };
  await setMeta(DB, 'last_check', now);   // claim this check first, so two at once don't double-count
  const [instances, filesystems] = await Promise.all([lambdaGet(env, '/instances'), lambdaGet(env, '/file-systems').catch(() => null)]);
  const fsPrice = Number(env.LAMBDA_FS_PRICE) || 0.20;
  const seen = [];
  const rows = (await DB.prepare('SELECT * FROM lambda_track WHERE live = 1').all()).results;
  const byId = Object.fromEntries(rows.map(r => [r.id, r]));
  const stmts = [];
  const upsert = (id, kind, name, type, region, rate, info) => {
    seen.push(id);
    const old = byId[id];
    const add = old ? Math.max(0, now - old.last_seen) / 3600e3 * old.rate : 0;   // hours since last check × last known rate
    stmts.push(DB.prepare(`INSERT INTO lambda_track (id, kind, name, type, region, rate, first_seen, last_seen, cost, live, info)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, 0, 1, ?8)
      ON CONFLICT (id) DO UPDATE SET name = ?3, type = ?4, region = ?5, rate = ?6, last_seen = ?7, cost = cost + ?9, live = 1, info = ?8`)
      .bind(id, kind, name, type, region, rate, now, info, add));
  };
  for (const i of instances) {
    if (!BILLED.includes(i.status)) continue;
    const t = i.instance_type || {};
    upsert('i:' + i.id, 'inst', i.name || i.hostname || i.id.slice(0, 8), t.description || t.name || '?', (i.region && i.region.name) || '',
      (Number(t.price_cents_per_hour) || 0) / 100, JSON.stringify({ status: i.status, fs: i.file_system_names || [] }));
  }
  if (filesystems) for (const f of filesystems) {
    const gib = (Number(f.bytes_used) || 0) / 2 ** 30;
    upsert('f:' + f.id, 'fs', f.name || f.id.slice(0, 8), 'filesystem', (f.region && f.region.name) || '', gib * fsPrice / 720,
      JSON.stringify({ gib: Math.round(gib * 10) / 10, in_use: !!f.is_in_use }));
  }
  // Gone since the last check: stop counting (the time between the last sighting and now isn't added).
  for (const r of rows) if (!seen.includes(r.id) && (r.kind === 'inst' || filesystems)) stmts.push(DB.prepare('UPDATE lambda_track SET live = 0 WHERE id = ?1').bind(r.id));
  if (stmts.length) await DB.batch(stmts);
  if (!filesystems) await setMeta(DB, 'fs_error', now); else await setMeta(DB, 'fs_error', 0);
  return { checked: now };
}

async function summary(DB) {
  const all = (await DB.prepare('SELECT * FROM lambda_track ORDER BY live DESC, last_seen DESC').all()).results;
  const total = all.reduce((s, r) => s + r.cost, 0);
  const balance = await meta(DB, 'balance'), baseCost = Number(await meta(DB, 'balance_cost')) || 0;
  const live = all.filter(r => r.live);
  return {
    last_check: Number(await meta(DB, 'last_check')) || null,
    balance: balance === null ? null : Number(balance), balance_at: Number(await meta(DB, 'balance_at')) || null,
    spent_since_balance: total - baseCost,
    remaining: balance === null ? null : Number(balance) - (total - baseCost),
    spent_total: total,
    burn_per_hour: live.reduce((s, r) => s + r.rate, 0),
    tracking_since: Number(await meta(DB, 'since')) || null,
    fs_error: Number(await meta(DB, 'fs_error')) || 0,
    live: live.map(r => ({ kind: r.kind, name: r.name, type: r.type, region: r.region, rate: r.rate, first_seen: r.first_seen, last_seen: r.last_seen, cost: r.cost, info: JSON.parse(r.info || '{}') })),
    recent: all.filter(r => !r.live).slice(0, 8).map(r => ({ kind: r.kind, name: r.name, type: r.type, rate: r.rate, first_seen: r.first_seen, last_seen: r.last_seen, cost: r.cost })),
  };
}

export async function onRequestGet({ request, env }) {
  const DB = dbOf(env), url = new URL(request.url);
  if (!DB) return json({ ok: false, error: 'setup', missing: ['DB'] });
  await tables(DB);
  if (!(await meta(DB, 'since'))) await setMeta(DB, 'since', Date.now());
  const tick = url.searchParams.get('tick');
  const authed = (env.STATUS_KEY && sameKey((url.searchParams.get('key') || '').trim(), String(env.STATUS_KEY).trim()))
    || String(env.PUBLIC_STATUS).toLowerCase() === 'true';
  if (!tick && !authed) return json({ ok: false, error: 'key' }, 401);
  if (!env.LAMBDA_API_KEY) return json({ ok: false, error: 'nolambdakey' });
  let err = null;
  try { await check(env, DB); } catch (e) { err = e.code || 'lambda'; }
  if (!authed) return json({ ok: !err, error: err || undefined });   // the tick ping learns nothing else
  return json({ ok: true, error: err || undefined, ...(await summary(DB)) });
}

export async function onRequestPost({ request, env }) {
  const DB = dbOf(env), url = new URL(request.url);
  if (!DB || !env.STATUS_KEY) return json({ ok: false, error: 'setup' });
  if (!sameKey((url.searchParams.get('key') || '').trim(), String(env.STATUS_KEY).trim())) return json({ ok: false, error: 'key' }, 401);
  await tables(DB);
  const body = await request.json().catch(() => ({}));
  const bal = Number(body.balance);
  if (!Number.isFinite(bal) || bal < 0 || bal > 1e6) return json({ ok: false, error: 'bad' });
  // Bring the running total up to date first, so the new balance starts from right now.
  if (env.LAMBDA_API_KEY) { try { await DB.prepare("DELETE FROM lambda_meta WHERE k = 'last_check'").run(); await check(env, DB); } catch (e) {} }
  const total = (await DB.prepare('SELECT COALESCE(SUM(cost), 0) AS c FROM lambda_track').first()).c;
  await setMeta(DB, 'balance', bal); await setMeta(DB, 'balance_cost', total); await setMeta(DB, 'balance_at', Date.now());
  return json({ ok: true, ...(await summary(DB)) });
}
