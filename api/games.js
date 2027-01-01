/**
 * Audacity Games, January 1 to February 10, 2027: 40 Day New Year's Challenge.
 *
 * Rows live in the existing Supabase table games_progress. January rows use the key
 * "jan27:<name in lower case>", so the September and October rows are never touched.
 *
 * PRIVACY: GET returns numbers only. A goal, a plan or a name is only returned to the
 * person who sends the right name and PIN, or to the admin key.
 *
 * GET  /api/games                                   -> { players, actions, people: {day: n} }
 * POST { op:'join',  name, pin }                    -> { ok, me }   (409 name_taken)
 * POST { op:'load',  name, pin }                    -> { ok, me }   (404 not_found, 403 wrong_pin)
 * POST { op:'save',  name, pin, goal, more, steps, ritual }
 * POST { op:'log',   name, pin, day, done:{id:1|2}, other:[text] }
 * POST { op:'team',  door }                          -> emoji board: names, emojis, main emoji. Never goals.
 * POST { op:'emo',   name, pin, day, keys:[..] }    -> saves the emojis of one day
 * POST { op:'main',  name, pin, garden }            -> main emoji next to the name
 * POST { op:'seed',  key, names:[..], hide:[..] }   -> adds members, hides people who left (admin, deletes nothing)
 * POST { op:'board', key }                          -> names and counts for the calls (admin)
 * POST { op:'resetmember', key, member }            -> clears only the PIN (admin)
 *
 * DOOR: only paying members get in. The member link carries a long random key (games#m=...)
 * that sits in a classroom course free trials cannot open. Here is only its hash.
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET
 */
import crypto from 'crypto';

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const REST = () => `${SUPABASE_URL}/rest/v1/games_progress`;
const SEASON = 'jan27:';
const DAYS = 40;
const DOOR = process.env.GAMES_DOOR_HASH || 'af10a74f708f5c8b37c15f608d2b04ca9f8a2c3b25414a946018e082f5e8016f';
const doorOpen = (v) => typeof v === 'string' && crypto.timingSafeEqual(crypto.createHash('sha256').update(v).digest(), Buffer.from(DOOR, 'hex'));
const EMOJIS = ['fit', 'meditate', 'content', 'art', 'nature', 'read', 'biz', 'cook', 'connect', 'breath', 'courage', 'relax', 'wins', 'any'];
const FIRST_DAY = Date.UTC(2027, 0, 1);
// a day opens when it starts in the earliest time zone (UTC+14)
const dayOpen = (d) => Date.now() + 14 * 3600e3 >= FIRST_DAY + (d - 1) * 864e5;
const cleanEmo = (v) => [...new Set((Array.isArray(v) ? v : []).filter((k) => EMOJIS.includes(k)))];
const MAX_FAILS = 8;
const LOCK_MS = 15 * 60 * 1000;

const sb = (h = {}) => ({ Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY, 'Content-Type': 'application/json', ...h });
const text = (v, n) => (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim().slice(0, n);
const keyOf = (name) => SEASON + name.toLowerCase();
const pinHash = (key, pin) => crypto.createHash('sha256').update(`${key}::${pin}`).digest('hex');
const isAdmin = (b) => !!process.env.CRON_SECRET && b.key === process.env.CRON_SECRET;

// Hide the host from public totals and the shared board. No changes to stored progress.
// Use the original season key as well as the stable ID for earlier unlinked rows.
const hostRow = (r) => {
  const matches = (value, fingerprint) => typeof value === 'string' &&
    crypto.createHash('sha256').update(value).digest('hex') === fingerprint;
  return matches(r.days?.id, '1d0878147ac6e0fbb5c7cb47278494cc5302051de3a26e445a958f5644a07a8d') ||
    matches(r.member_name, '57ceb05d428642923b10e2269a53cb3778a82a754f8791394224606832b9f4ae');
};

function countDay(e) {
  if (!e || typeof e !== 'object') return 0;
  return Object.keys(e.done || {}).length + (e.other || []).length;
}
function cleanSteps(list) {
  return (Array.isArray(list) ? list : []).slice(0, 3).map((s, i) => ({
    id: /^[a-z0-9]{1,12}$/.test(s && s.id) ? s.id : `s${i}`,
    a: text(s && s.a, 140),
    small: text(s && s.small, 140),
    t: /^\d{2}:\d{2}$/.test(s && s.t) ? s.t : '',
    d: [...new Set((Array.isArray(s && s.d) ? s.d : []).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))],
  })).filter((s) => s.a);
}
const mine = (d) => ({ name: d.name, goal: d.goal || '', more: d.more || '', steps: d.steps || [], ritual: !!d.ritual, log: d.log || {}, emo: d.emo || {}, main: d.main || '' });

async function readRow(key) {
  const r = await fetch(`${REST()}?member_name=eq.${encodeURIComponent(key)}&select=member_name,pin_hash,days`, { headers: sb() });
  if (!r.ok) throw new Error('read ' + r.status);
  return (await r.json())[0] || null;
}
async function patchRow(key, body) {
  const r = await fetch(`${REST()}?member_name=eq.${encodeURIComponent(key)}`, {
    method: 'PATCH', headers: sb({ Prefer: 'return=minimal' }),
    body: JSON.stringify({ ...body, updated_at: new Date().toISOString() }),
  });
  if (!r.ok) throw new Error('write ' + r.status);
}
async function readSeason() {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const r = await fetch(`${REST()}?member_name=like.${encodeURIComponent(SEASON + '*')}&select=member_name,pin_hash,days&order=member_name&limit=1000&offset=${from}`, { headers: sb() });
    if (!r.ok) throw new Error('read ' + r.status);
    const part = await r.json();
    rows.push(...part);
    if (part.length < 1000) return rows;
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!SUPABASE_URL || !SERVICE_KEY) return res.status(500).json({ error: 'not configured' });
  try {
    if (req.method === 'GET') {
      const rows = (await readSeason()).filter((r) => !hostRow(r));
      const people = {};
      let actions = 0;
      for (const row of rows) {
        const log = (row.days && row.days.log) || {};
        for (const day of Object.keys(log)) {
          const n = countDay(log[day]);
          if (n) { actions += n; people[day] = (people[day] || 0) + 1; }
        }
      }
      return res.status(200).json({ players: rows.length, actions, people });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

    const b = req.body || {};

    if (b.op === 'board') {
      if (!isAdmin(b)) return res.status(401).json({ error: 'unauthorized' });
      const rows = await readSeason();
      return res.status(200).json({
        members: rows.map(({ days: d }) => {
          const log = (d && d.log) || {};
          const active = Object.keys(log).filter((x) => countDay(log[x]));
          return { name: d && d.name, planned: !!(d && d.steps && d.steps.length), days: active.length, last: Math.max(0, ...active.map(Number)), actions: active.reduce((n, x) => n + countDay(log[x]), 0) };
        }).sort((x, y) => y.days - x.days || y.actions - x.actions),
      });
    }
    if (b.op === 'seed') {
      if (!isAdmin(b)) return res.status(401).json({ error: 'unauthorized' });
      const have = new Map((await readSeason()).map((r) => [r.member_name, r]));
      const add = [];
      let back = 0, hidden = 0;
      for (const raw of (Array.isArray(b.names) ? b.names : []).slice(0, 2000)) {
        const n = text(raw && raw.name ? raw.name : raw, 60);
        const id = raw && /^[a-f0-9]{32}$/.test(raw.id) ? raw.id : undefined; // Skool id for the later login, never sent to the page
        if (n.length < 2) continue;
        const k = keyOf(n), old = have.get(k);
        if (!old) { const row = { member_name: k, pin_hash: null, days: { name: n, id } }; have.set(k, row); add.push({ ...row, updated_at: new Date().toISOString() }); }
        else if (old.days && old.days.off) { const days = { ...old.days }; delete days.off; await patchRow(k, { days }); back++; }
      }
      if (add.length) {
        const r = await fetch(REST(), { method: 'POST', headers: sb({ Prefer: 'return=minimal' }), body: JSON.stringify(add) });
        if (!r.ok) throw new Error('seed ' + r.status);
      }
      for (const raw of (Array.isArray(b.hide) ? b.hide : []).slice(0, 2000)) {
        const old = have.get(keyOf(text(raw, 60)));
        if (old && !(old.days && old.days.off)) { await patchRow(old.member_name, { days: { ...old.days, off: true } }); hidden++; }
      }
      return res.status(200).json({ ok: true, added: add.length, back, hidden, total: have.size });
    }
    if (b.op === 'resetmember') {
      if (!isAdmin(b)) return res.status(401).json({ error: 'unauthorized' });
      const key = keyOf(text(b.member, 60));
      const row = await readRow(key);
      if (!row) return res.status(404).json({ error: 'member not found' });
      const days = { ...row.days }; delete days.fail;
      await patchRow(key, { pin_hash: null, days });
      return res.status(200).json({ ok: true, reset: true, progress_intact: true });
    }

    if (!doorOpen(b.door)) return res.status(401).json({ error: 'members_only' });
    if (b.op === 'team') {
      const rows = await readSeason();
      return res.status(200).json({
        members: rows.filter((r) => r.days && r.days.name && !r.days.off && !hostRow(r))
          .map((r) => ({ name: r.days.name, claimed: !!r.pin_hash, days: r.days.emo || {}, main: r.days.main || '' })),
      });
    }
    const name = text(b.name, 60);
    const pin = typeof b.pin === 'string' ? b.pin.trim() : '';
    if (name.length < 2 || !/\p{L}/u.test(name)) return res.status(400).json({ error: 'name required' });
    if (!/^\d{4,8}$/.test(pin)) return res.status(400).json({ error: 'pin must be 4 to 8 digits' });
    const key = keyOf(name);
    const ph = pinHash(key, pin);
    const row = await readRow(key);

    // nobody adds themselves: only names from the member list are on the board
    if (!row || (row.days && row.days.off) || (!row.pin_hash && hostRow(row))) return res.status(404).json({ error: 'not_found' });
    const days = row.days || {};
    const fail = days.fail || { n: 0, until: 0 };
    if (fail.until > Date.now()) return res.status(429).json({ error: 'locked' });
    if (row.pin_hash && row.pin_hash !== ph) {
      const n = fail.n + 1;
      await patchRow(key, { days: { ...days, fail: n >= MAX_FAILS ? { n: 0, until: Date.now() + LOCK_MS } : { n, until: 0 } } });
      return res.status(b.op === 'join' ? 409 : 403).json({ error: b.op === 'join' ? 'name_taken' : 'wrong_pin' });
    }
    if (!row.pin_hash) await patchRow(key, { pin_hash: ph }); // Star reset the PIN: the next one entered is the new one
    if (days.fail) { delete days.fail; if (b.op === 'join' || b.op === 'load') await patchRow(key, { days }); }

    if (b.op === 'join' || b.op === 'load') return res.status(200).json({ ok: true, me: mine(days) });

    if (b.op === 'emo') {
      const day = Number(b.day);
      if (!Number.isInteger(day) || day < 1 || day > DAYS) return res.status(400).json({ error: 'bad day' });
      if (!dayOpen(day)) return res.status(400).json({ error: 'not_yet' });
      const keys = cleanEmo(b.keys);
      days.emo = days.emo || {};
      if (keys.length) days.emo[day] = keys; else delete days.emo[day];
      await patchRow(key, { days });
      return res.status(200).json({ ok: true });
    }
    if (b.op === 'main') {
      if (!EMOJIS.includes(b.garden)) return res.status(400).json({ error: 'bad garden' });
      days.main = b.garden;
      await patchRow(key, { days });
      return res.status(200).json({ ok: true });
    }
    if (b.op === 'save') {
      days.goal = text(b.goal, 300);
      days.more = text(b.more, 300);
      days.steps = cleanSteps(b.steps);
      days.ritual = !!b.ritual;
      await patchRow(key, { days });
      return res.status(200).json({ ok: true, me: mine(days) });
    }
    if (b.op === 'log') {
      const day = Number(b.day);
      if (!Number.isInteger(day) || day < 1 || day > DAYS) return res.status(400).json({ error: 'bad day' });
      const done = {};
      for (const [id, v] of Object.entries(b.done || {}).slice(0, 8)) if (/^[a-z0-9]{1,12}$/.test(id) && (v === 1 || v === 2)) done[id] = v;
      const other = (Array.isArray(b.other) ? b.other : []).map((x) => text(x, 140)).filter(Boolean).slice(0, 6);
      days.log = days.log || {};
      if (Object.keys(done).length || other.length) days.log[day] = { done, other };
      else delete days.log[day];
      await patchRow(key, { days });
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'unknown op' });
  } catch (err) {
    console.error('games error', err);
    return res.status(502).json({ error: 'try again' });
  }
}
