// Offline. EXT = folder with key.json. No real database, no emails.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPrivateKey, sign } from 'node:crypto';
Object.assign(process.env, { SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'k', RESEND_API_KEY: 'r' });
const key = createPrivateKey({ key: JSON.parse(readFileSync(process.env.EXT + '/key.json')), format: 'jwk' });
const day = n => new Date(Date.now() - n * 864e5).toISOString();
const U = n => `00000000-0000-4000-8000-00000000000${n}`;
let members, mails = [], patches = [], down = false, patchFails = false;
const mk = (n, first_name, status = 'active', d = 20) => ({ id: U(n), first_name, phone: '+1575555000' + n, channel: n % 2 ? 'sms' : 'whatsapp', timezone: 'America/Denver', status, consent_at: day(d) });
const reset = () => { mails = []; patches = []; members = [mk(1, 'Valerie '), mk(2, 'Steve'), mk(3, 'Keith'), mk(4, 'Anna', 'active', 1), mk(5, 'Stopper', 'stopped')]; };
globalThis.fetch = async (u, init = {}) => { u = String(u);
  if (u.includes('api.resend.com')) { mails.push(JSON.parse(init.body)); return Response.json({ id: 'x' }); }
  if (u.includes('/member_channel?select=')) return down ? new Response('', { status: 500 }) : Response.json(members.filter(m => m.status === 'active').map(m => ({ ...m })));
  if (u.includes('/member_channel?id=')) { if (patchFails) return new Response('', { status: 503 }); assert.equal(init.method, 'PATCH'); assert.ok(u.includes('status=eq.active'));
    const m = members.find(x => u.includes(x.id) && x.status === 'active'); if (!m) return Response.json([]); const b = JSON.parse(init.body); assert.equal(b.status, 'paused'); Object.assign(m, b); patches.push(m.id); return Response.json([m]); }
  return Response.json([]); };
const { default: handler } = await import('../api/reminder-leavers.js');
const send = async (data, bad) => { const payload = JSON.stringify(data), t = String(Date.now()); const sig = bad ? 'AA' : sign('sha256', Buffer.from(t + '\n' + payload), { key, dsaEncoding: 'ieee-p1363' }).toString('base64');
  const res = { setHeader() {}, status(c) { this.c = c; return this; }, json(b) { this.b = b; return this; } };
  await handler({ method: 'POST', headers: { 'x-alert-time': t, 'x-alert-signature': sig }, body: { payload } }, res); return { c: res.c, ...res.b }; };
const P = (n, name, o = {}) => ({ id: U(n), name, left: day(0), sure: true, ...o });
const go = people => send({ type: 'leavers', dry: false, people });
let r;
reset(); for (const type of ['roster', 'leavers']) assert.equal((await send({ type, dry: false, people: [P(1, 'Valerie')] }, true)).c, 401);
assert.equal(patches.length, 0);
r = await send({ type: 'roster' }); assert.equal(r.people.length, 4); assert.ok(!JSON.stringify(r).includes('+1575'), 'no phone numbers leave');
r = await send({ type: 'leavers', people: [P(1, 'Valerie')] }); assert.equal(r.wouldPause[0].name, 'Valerie'); assert.equal(patches.length + mails.length, 0, 'dry changes nothing');
r = await go([P(1, 'Valerie')]); assert.deepEqual(patches, [U(1)]); assert.equal(mails.length, 1); assert.match(mails[0].subject, /Valerie/);
r = await go([P(1, 'Valerie')]); assert.equal(r.paused.length, 0); assert.equal(mails.length, 1, 'second run is silent');
reset(); r = await go([P(2, 'Somebody else')]); assert.equal(patches.length, 0, 'wrong name never pauses');
r = await go([P(3, 'Keith', { sure: false })]); assert.equal(patches.length, 0); assert.match(mails[0].subject, /^Did Keith leave/);
reset(); r = await go([P(4, 'Anna', { left: day(5) })]); assert.equal(patches.length, 0, 'came back after leaving');
r = await go([P(5, 'Stopper')]); assert.equal(members[4].status, 'stopped');
r = await go([{ id: 'x' }, null, P(2, 'Steve', { left: 'nonsense' }), P(2, 'Steve', { id: U(2) + '&status=neq.x' })]); assert.equal(patches.length, 0);
reset(); members = Array.from({ length: 9 }, (_, i) => mk(i, 'P' + i)); r = await go(members.map((m, i) => P(i, 'P' + i))); assert.equal(r.heldTooMany, 9); assert.equal(patches.length, 0);
reset(); patchFails = true; r = await go([P(1, 'Valerie')]); assert.equal(r.failed, 1); assert.equal(mails.length, 0); patchFails = false;
down = true; assert.equal((await go([P(1, 'Valerie')])).c, 503);
console.log('PASS: exact link only, unsure only asks, returners safe, STOP kept, too many held, dry run safe, failures honest, no phones leave.');
