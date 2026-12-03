// THE CRON — rolls each member's day, sends what's due, logs everything.
//
// 🛑 THERE IS NO AI IN THIS FILE. That is the whole design.
//    The member receives one of Star's 30 VERBATIM lines with blanks filled.
//    Nothing is generated, so nothing can drift, hallucinate, or reassure.
//    It sounds exactly like Star because it IS Star.
//
//    (v1 of this file imported _brain.js and called writeReminder(). It was
//    written 2.5 HOURS BEFORE _lines.js existed and never imported it — so the
//    cron would have called an AI, at a fixed hour, using "themes" that don't
//    exist, and Star's 30 lines would never have been read. [Website] caught it
//    in review. The spec described a build that wasn't wired. Rewritten.)
//
// SAFETY POSTURE — deliberate, do not "simplify" away:
//   • dryRun is the DEFAULT. A live send needs ?live=1 explicitly.
//   • MAX_MEMBERS caps blast radius even if the query goes wrong.
//   • The daily roll is PERSISTED, so retries can't double-send.
//   • status='active' only — leaving the community turns reminders off.
//   • Stale sends are DROPPED and LOGGED, never sent hours late.
//   Why: api/email-writer/send.js sits in this same repo able to mail the whole
//   database while reporting success. That is what happens without guards.

import { rollDay, localDate, localToUtc, seededRng, localMinutesNow } from './_schedule.js';
import { WA_TEMPLATES } from './_whatsapp.js';
const WA_LINE_IDS = new Set(WA_TEMPLATES.map(t => t.id));

import { pickLine, render } from './_lines.js';
import { normalisePhone, pickChannel, sendMessage, senderFor } from './_channel.js';
import { healInboundWebhook } from './_webhook-heal.js';
import { catchUpWelcomes } from './_welcome.js';

// Bound dispatches per tick. Rolling can page farther without sending anything.
const MAX_MEMBERS = 400;
const STALE_MIN = 20;        // a "surprise" 4h late isn't a surprise, it's a bug
const MAX_TRIES_PER_SLOT = 3; // see the retry block below: 21 attempts cost Star his Twilio health score
const RECENT_WINDOW = 25;    // how many past lines to avoid repeating

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // 🛑 AUTH. Do NOT reintroduce an `x-vercel-cron` check here.
  //    v1 trusted `req.headers['x-vercel-cron'] === '1'` as proof the caller was
  //    Vercel's scheduler. It is an ORDINARY REQUEST HEADER — Vercel does not
  //    strip it from inbound traffic — so anyone could set it and run this
  //    endpoint with no secret at all. Verified against production 2026-08-07:
  //    `curl -H "x-vercel-cron: 1" .../send` returned 200 and a full report.
  //    With members in the table, `?live=1` on that same request would have
  //    texted every one of them, on repeat, from Star's number, billed to Star.
  //
  //    Vercel's real cron sends `Authorization: Bearer $CRON_SECRET` whenever
  //    CRON_SECRET is set in the project. That is a shared secret, so that is
  //    what we trust. The ?key= form stays for manual runs.
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(500).json({ error: 'CRON_SECRET not configured' });
  const viaBearer = req.headers.authorization === `Bearer ${secret}`;
  const viaQuery = req.query?.key === secret;
  if (!viaBearer && !viaQuery) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // ── 🔴 THE ARMING SWITCH. This decides whether anything actually leaves. ──
  //
  //    Until now the ONLY way to send for real was ?live=1 on the URL, and the
  //    cron in vercel.json does not carry it. So the schedule has been running
  //    every minute, picking the right people, rendering the right line, and
  //    then throwing it away. The engine has never sent a text on its own.
  //
  //    The fix is NOT to put ?live=1 in vercel.json. A send flag committed to
  //    git is a loaded gun: it arms itself on any deploy, anyone with repo
  //    access changes it, and turning it off means shipping code.
  //
  //    REMINDERS_LIVE lives in the Vercel dashboard instead:
  //      • Star arms it, not a deploy
  //      • Star disarms it in ten seconds, no deploy, no developer
  //      • Nothing goes live just because code got pushed
  //
  //    ?live=1 survives as a manual override for testing a single run. It is
  //    already behind CRON_SECRET, so only Star can fire it.
  //
  //    Turning this on does NOT release a backlog: anything older than
  //    STALE_MIN is dropped and logged, never sent late (see step 3).
  const armed = process.env.REMINDERS_LIVE === '1';
  const forced = req.query?.live === '1';
  const live = armed || forced;
  const dryRun = !live;

  const SB_URL = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
  const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SB_URL || !SB_KEY) return res.status(500).json({ error: 'Supabase not configured' });

  const sb = (path, init = {}) =>
    fetch(`${SB_URL}/rest/v1/${path}`, {
      ...init,
      headers: {
        apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`,
        'Content-Type': 'application/json', ...(init.headers || {}),
      },
    });

  // Freeze one boundary for rolling, expiry and selection, even when a run overlaps midnight.
  const tick = new Date();
  const tickISO = tick.toISOString();
  const detailed = dryRun || viaQuery || req.query?.details === '1';
  const report = {
    ranAt: tickISO, dryRun,
    // How to read this: armed=true means REMINDERS_LIVE is on and the schedule
    // is sending by itself. armed=false + dryRun=false means someone passed
    // ?live=1 by hand for this one run.
    armed, forced,
    considered: 0, rolled: 0, sent: 0,
    notDue: 0, dropped_stale: 0, skipped: [], errors: [], messages: [],
  };

  // Make sure a member's reply can actually reach us. Idempotent, at most once
  // per cold start, and non-blocking — a Twilio hiccup here must never stop a
  // send. See _webhook-heal.js for why this is done in code and not by hand.
  try {
    report.webhook = (await healInboundWebhook()).state;
  } catch {
    report.webhook = 'error';
  }

  // ── 0. NOBODY MEETS STAR THROUGH A REMINDER. ──
  //    The welcome is sent at signup by api/sms-optin.js, which is the right
  //    moment and a single point of failure. Star's first five real members, in
  //    Austria, the UK, Sweden and Australia, all signed up while their
  //    countries were switched off on his Twilio account, so every welcome was
  //    refused and all five sat with zero texts. Tomorrow's reminder would have
  //    been their first contact, from a number they do not recognise.
  //
  //    So the cron catches them up. Only in live mode: greeting someone and
  //    then sending nothing is worse than staying quiet.
  if (!dryRun) {
    try {
      report.welcomes = await catchUpWelcomes(sb, sendMessage, pickChannel, normalisePhone, log, localMinutesNow, senderFor, tickISO);
    } catch {
      report.welcomes = { error: true };
    }
  }

  try {
    // A failed roll or expiry must not starve existing due slots.
    let schedulingError = false;
    try {
      await rollMissingDays(sb, tickISO, report);
    } catch (e) {
      schedulingError = true;
      report.errors.push({ error: e.message });
    }
    const window = { p_tick: tickISO, p_stale_minutes: STALE_MIN };
    if (!dryRun) {
      try { report.dropped_stale = await rpc(sb, 'reminder_expire_slots', window); }
      catch (e) {
        schedulingError = true;
        report.errors.push({ error: e.message });
      }
    }
    const slots = await rpc(sb, 'reminder_due_slots', { ...window, p_limit: MAX_MEMBERS + 1 });
    if (slots.length > MAX_MEMBERS) {
      report.at_cap = true;
      const { alertStarThrottled } = await import('./_notify.js');
      await alertStarThrottled({kind:'due_slots_at_cap', throttleMinutes:60,
        subject:'Reminder tick reached its dispatch limit',
        html:'<p>More reminder slots are due than this tick can dispatch. Check the backlog.</p>'}).catch(() => {});
    }
    const batches = new Map();
    for (const slot of slots.slice(0, MAX_MEMBERS)) {
      if (!batches.has(slot.member_id)) batches.set(slot.member_id, []);
      batches.get(slot.member_id).push(slot);
    }
    report.considered = batches.size;
    for (const [id, due] of batches) {
      const m = { ...due[0], id };
      try {
        const tz = m.timezone;
        // ── 4. Pick, render, send. ──
        const histRes = await sb(`message_log?member_id=eq.${m.id}&direction=eq.outbound&order=created_at.desc&limit=${RECENT_WINDOW}&select=line_id`);
        const recent = histRes.ok ? (await histRes.json()).map(r => r.line_id).filter(Boolean) : [];

        const phone = normalisePhone(m.phone, m.country_code);
        if (!phone.ok) { report.skipped.push({ id: m.id, why: `bad phone: ${phone.reason}` }); continue; }

        for (const slotRow of due) {
          const channel = m.channel || pickChannel(phone.e164);
          const line = pickLine(m, recent, slotRow.slot, channel === 'whatsapp' ? WA_LINE_IDS : null);
          if (!line) { report.skipped.push({ id: m.id, why: `no eligible line for slot ${slotRow.slot}` }); continue; }

          let body = render(line, m);
          if (channel === 'whatsapp') {
            const {waRender} = await import('./_whatsapp.js');
            body = waRender(line.id,m.timezone).rendered;
          }
          const slotFilter = `member_id=eq.${m.id}&type=eq.reminder&local_date=eq.${slotRow.local_date}&send_at_utc=eq.${encodeURIComponent(slotRow.send_at_utc)}`;

          // ── DEDUPE CLAIM (live only) — the fix for DOUBLE-TEXTING. ──
          //    Vercel can fire the same cron run twice. v1 SENT first and wrote
          //    sent_at AFTER, so a second run saw sent_at still null and sent the
          //    same text again. Now we CLAIM the slot before sending: flip sent_at
          //    null -> now, but ONLY if it is still null. Postgres does that update
          //    atomically per row, so exactly one run can win; the loser gets zero
          //    rows back and skips. Skipped in dry-run so dry-runs stay repeatable
          //    and never mark anything sent.
          if (!dryRun) {
            const claim = await sb(`message_schedule?${slotFilter}&sent_at=is.null&select=member_id`, {
              method: 'PATCH',
              headers: { Prefer: 'return=representation' },
              body: JSON.stringify({ sent_at: new Date().toISOString(), line_id: line.id }),
            });
            if (!claim.ok) throw new Error('slot claim failed: ' + claim.status);
            const claimed = await claim.json();
            if (!claimed.length) { report.skipped.push({ id: m.id, why: 'slot already claimed — duplicate run avoided' }); continue; }
          }

          // A slot can cross local midnight on a ten minute tick. Charge the
          // dispatch to the actual sending day; the claim uses the slot's original day.
          const today = localDate(tz);
          const out = await sendMessage({
            to: phone.e164, body, channel, dryRun, lineId:line.id, timezone:m.timezone,
            // Their midnight, not Star's, so the one-a-day rule counts the day
            // the member is actually living in. See _send-cap.js.
            kind: 'reminder', dayStartISO: localToUtc(today, 0, tz).toISOString(),
            dispatchKey: `reminder:${phone.e164}:${today}`,
          });

          if (detailed) report.messages.push({ member: m.first_name || m.id, at: slotRow.send_at_utc, slot: slotRow.slot, line: line.id, body });

          if (!dryRun) await log(sb, m, {
            body: out.body || body, channel: out.channel, line_id: line.id,
            status: out.sent ? 'sent' : (out.unknown ? 'unknown' : out.blocked ? 'blocked' : 'error'),
            provider_sid: out.sid || null,
            meta: { error: out.error, from: out.from, code: out.code, permanent:!!out.permanent },
          });

          if (out.sent) {
            report.sent++;
            recent.unshift(line.id);
            // sent_at was already stamped by the claim above — nothing more to do.
          } else if (out.error) {
            report.errors.push({ id: m.id, error: out.error });
            // The dispatch reservation is retained on refusals and uncertain outcomes.
            // Never release a claimed slot into an automatic resubmission loop.
            if (out.permanent || out.blocked || out.unknown) continue;

            // 🛑 THREE TRIES, THEN STOP. NOT TWENTY.
            //
            //    Releasing the slot lets the next run retry, which is right for
            //    a blip: a timeout, a dropped connection, Twilio having a bad
            //    minute. The text still lands within a few minutes of the time
            //    it was meant to.
            //
            //    It is wrong for a refusal. On 23 Sep Hana's slot came due and
            //    this loop called Twilio TWENTY ONE times in six minutes, every
            //    one refused with the same error, because nothing distinguished
            //    "try again" from "this will never work". Twenty one failures
            //    against the account's messaging health, for one text, for one
            //    person, and it would have done it again every single day.
            //
            //    The retry was built assuming failures are temporary. Most are.
            //    A carrier refusing a route is not, and three attempts is
            //    plenty to tell the difference without guessing at error codes.
            const triesQ =
              `message_log?select=id&member_id=eq.${m.id}&direction=eq.outbound` +
              `&status=eq.error&created_at=gte.${encodeURIComponent(new Date(Date.now() - STALE_MIN * 60_000).toISOString())}`;
            let tries = 1;
            try {
              const tr = await sb(triesQ);
              if (tr.ok) tries = ((await tr.json().catch(() => [])) || []).length;
            } catch { /* counting must never break the loop */ }

            if (!dryRun) {
              if (tries >= MAX_TRIES_PER_SLOT) {
                // Give the slot up for today. Tomorrow's is untouched, and Star
                // is told, because a member silently getting nothing is the
                // failure mode this whole engine keeps falling into.
                report.dropped_stale++;
                await sb(`message_schedule?${slotFilter}`, {
                  method: 'PATCH', body: JSON.stringify({ sent_at: new Date().toISOString(), line_id: -1 }),
                }).catch(() => {});
              } else {
                await sb(`message_schedule?${slotFilter}`, {
                  method: 'PATCH', body: JSON.stringify({ sent_at: null, line_id: null }),
                }).catch(() => {});
              }
            }
          }
        }
      } catch (e) {
        report.errors.push({ id: m.id, error: String(e?.message || e).slice(0, 200) });
      }
    }

    if (!detailed && report.welcomes?.detail) delete report.welcomes.detail;
    return res.status(schedulingError ? 503 : 200).json(report);
  } catch (err) {
    console.error('reminder cron error:', err);
    return res.status(500).json({ error: 'run failed', detail: String(err?.message || err).slice(0, 300) });
  }
}

async function rollMissingDays(sb, tickISO, report) {
  // Keep the seeded JS roll. Only missing local dates cross the network.
  let after = null;
  for (;;) {
    const missing = await rpc(sb, 'reminder_missing_rolls', {
      p_tick: tickISO, p_after: after, p_limit: MAX_MEMBERS,
    });
    if (!missing.length) break;
    const rows = [];
    for (const m of missing) {
      try {
        const picks = rollDay(m, seededRng(m.id + ':' + m.local_date));
        rows.push(...picks.map(p => ({
          member_id: m.id, type: 'reminder', local_date: m.local_date,
          send_at_utc: localToUtc(m.local_date, p.minutes, m.timezone).toISOString(),
          slot: p.slot, sent_at: null, line_id: null,
        })));
      } catch (e) {
        report.errors.push({ id: m.id, error: 'daily roll: ' + e.message });
      }
    }
    const inserted = await sb('message_schedule', {
      method: 'POST', headers: { Prefer: 'return=minimal,resolution=ignore-duplicates' },
      body: JSON.stringify(rows),
    });
    if (!inserted.ok) throw new Error('daily roll insert failed: ' + inserted.status);
    report.rolled += new Set(rows.map(r => r.member_id)).size;
    if (missing.length < MAX_MEMBERS) break;
    after = missing[missing.length - 1].id;
  }
}

async function rpc(sb, name, params) {
  const res = await sb('rpc/' + name, { method: 'POST', body: JSON.stringify(params) });
  if (!res.ok) throw new Error(name + ' failed: ' + res.status);
  return res.json();
}

async function log(sb, member, row) {
  await sb('message_log', {
    method: 'POST',
    body: JSON.stringify({ member_id: member.id, type: 'reminder', direction: 'outbound', ...row }),
  }).catch(() => {});
}
