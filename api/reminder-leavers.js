// Stops reminders for people who LEFT Skool. Star, Dec 26 2026: "I need you to
// set up the automatically pausing people who leave the school right now."
//
// A small job on his computer (ai-bridge/reminder-leavers) links each reminder
// person to ONE Skool profile. When that exact profile leaves, it sends the
// person's id here, signed with the same key as the post alerts.
//
// RULES
//   - Pause by id only, and only if the name still matches. Never by name alone:
//     in December that paused real members by mistake.
//   - Pause, never 'stopped' (that is a member's own STOP), never delete.
//   - Only a signup made BEFORE they left counts, so someone who comes back and
//     signs up again is left alone.
//   - More than MAX_PAUSE at once looks like a bug: pause nobody, tell Star.
//   - dry (the default) changes nothing and emails nobody.
import { createHash } from 'node:crypto';
import { verified } from './owner-alert.js';
import { alertStarThrottled, escapeHtml } from './reminders/_notify.js';

const MAX_PAUSE = 8;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const name = m => String(m.first_name || '').trim();
const sha = s => createHash('sha256').update(String(s)).digest('hex');

export function decide(active, people) {
  const byId = new Map(active.map(m => [String(m.id), m]));
  const pause = new Map(), ask = new Map();
  for (const p of (Array.isArray(people) ? people : []).slice(0, 300)) {
    if (!p || !UUID.test(p.id || '')) continue;
    const m = byId.get(p.id), left = Date.parse(p.left);
    if (!m || name(m) !== String(p.name || '').trim() || !Number.isFinite(left)) continue;
    if (!(Date.parse(m.consent_at) < left) || left > Date.now() + 60_000) continue;
    (p.sure === true ? pause : ask).set(p.id, m);
  }
  for (const id of pause.keys()) ask.delete(id);
  return { pause: [...pause.values()], ask: [...ask.values()] };
}

const sb = (path, init = {}) => {
  const root = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!root || !key) throw new Error('database not configured');
  return fetch(`${root}/rest/v1/${path}`, { ...init, signal: AbortSignal.timeout(15000),
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
};
const show = m => ({ id: m.id, name: name(m), channel: m.channel });

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const data = verified(req);
  if (!data) return res.status(401).json({ error: 'not authorized' });
  if (!['roster', 'leavers'].includes(data.type)) return res.status(400).json({ error: 'unknown request' });
  try {
    const r = await sb('member_channel?select=id,first_name,phone,channel,timezone,consent_at&status=eq.active&limit=1000');
    const active = r.ok ? await r.json() : null;
    if (!Array.isArray(active)) throw new Error('member list unavailable');
    // The list the computer needs to link new signups. Phone numbers never leave: only a fingerprint.
    if (data.type === 'roster') return res.status(200).json({ people: active.map(m => ({ ...show(m), tz: m.timezone, consent: m.consent_at, phone: sha(m.phone) })) });

    const dry = data.dry !== false;
    const { pause, ask } = decide(active, data.people);
    const out = { dry, active: active.length, ask: ask.map(show) };
    if (dry) return res.status(200).json({ ...out, wouldPause: pause.map(show) });
    if (pause.length > MAX_PAUSE) {
      await alertStarThrottled({ kind: 'leavers_too_many', throttleMinutes: 720, subject: `${pause.length} people would be paused at once, so I paused nobody`,
        html: '<p>That is more than usual, so nothing was changed. Ask Claude to check the list.</p>' });
      return res.status(200).json({ ...out, paused: [], heldTooMany: pause.length });
    }
    const paused = [];
    for (const m of pause) {
      const u = await sb(`member_channel?id=eq.${m.id}&status=eq.active`,
        { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ status: 'paused', updated_at: new Date().toISOString() }) }).catch(() => null);
      const rows = u?.ok ? await u.json().catch(() => []) : [];
      if (rows.length === 1 && rows[0].status === 'paused') paused.push(m);
    }
    if (paused.length) await alertStarThrottled({ kind: 'leavers:' + sha(paused.map(m => m.id).sort().join()).slice(0, 24), throttleMinutes: 1440,
      subject: `Reminders stopped for ${paused.map(name).join(', ')}`.slice(0, 150),
      html: `<p>They left Skool, so their daily reminders are paused:</p><ul>${paused.map(m => `<li>${escapeHtml(name(m))}, ${m.channel === 'whatsapp' ? 'WhatsApp' : 'texts'}</li>`).join('')}</ul><p>Nothing was deleted. If one of them is still a member, tell Claude and they are back on in a minute.</p>` });
    for (const m of ask) await alertStarThrottled({ kind: 'leaver_unsure:' + m.id, throttleMinutes: 60 * 24 * 14,
      subject: `Did ${name(m)} leave Skool?`,
      html: `<p>Someone called ${escapeHtml(name(m))} left Skool, but more than one member could fit, so the reminders are still ON.</p><p>Ask Claude to check which one it is.</p>` });
    return res.status(200).json({ ...out, paused: paused.map(show), failed: pause.length - paused.length });
  } catch (e) { return res.status(503).json({ error: String(e?.message || e).slice(0, 120) }); }
}
