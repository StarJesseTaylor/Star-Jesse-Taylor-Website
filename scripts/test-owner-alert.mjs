// Offline. Set EXT to the extension folder and PGLITE_MODULE to pglite's index.js. No real sends.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
for (const k of Object.keys(process.env)) if (/^(TWILIO|SUPABASE|NEXT_PUBLIC_SUPABASE|ANTHROPIC|RESEND|SMS_)/.test(k)) delete process.env[k];
Object.assign(process.env, { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM_NUMBER: '+12025550100', SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'k', ANTHROPIC_API_KEY: 'a' });
const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
const db = new PGlite();
await db.exec(`create role anon; create role authenticated; create role service_role;
 create table member_channel(phone text,status text,consent_at timestamptz);`);
await db.exec(readFileSync(new URL('../sql/sms_safety.sql', import.meta.url), 'utf8'));
const sql = readFileSync(new URL('../sql/owner_alerts.sql', import.meta.url), 'utf8');
await db.exec(sql); await db.exec(sql);
const STAR = '+13105550123';
await db.query('insert into owner_alert_config(id,phone) values(true,$1)', [STAR]);
await db.query("insert into member_channel values($1,'active',now())", [STAR]);

let texts = [], label = 'fine', twilio = 'ok', aiDown = false;
globalThis.fetch = async (u, init = {}) => {
  u = String(u);
  if (u.includes('pricing.twilio.com')) return Response.json({ price_unit: 'USD', outbound_sms_prices: [{ carrier: 'x', prices: [{ number_type: 'local', current_price: '0.0083' }, { number_type: 'mobile', current_price: '0.0083' }] }] });
  if (u.includes('rpc/reserve_owner_alert')) { const b = JSON.parse(init.body); return Response.json((await db.query('select reserve_owner_alert($1,$2,$3) r', [b.p_key, b.p_sender, b.p_micro])).rows[0].r); }
  if (u.includes('sms_dispatch_reservations?')) { const b = JSON.parse(init.body); const k = decodeURIComponent(u.split('eq.')[1]); await db.query('update sms_dispatch_reservations set state=$2, provider_sid=$3 where dispatch_key=$1', [k, b.state, b.provider_sid || null]); return new Response(null, { status: 204 }); }
  if (u.includes('anthropic')) { if (aiDown) return new Response('', { status: 500 }); return Response.json({ content: [{ text: typeof label === 'function' ? label(JSON.parse(init.body).messages[0].content) : label }] }); }
  if (u.includes('api.twilio.com')) { if (twilio === 'down') throw Error('net'); const b = new URLSearchParams(init.body); texts.push({ to: b.get('To'), body: b.get('Body') }); return twilio === 'ok' ? Response.json({ sid: 'SM' + 'a'.repeat(32) }) : Response.json({ code: 30034 }, { status: 400 }); }
  throw Error('unexpected ' + u);
};
const { default: handler } = await import('../api/owner-alert.js');
const { smsSegments } = await import('../api/reminders/_spend.js');
const L = await import(pathToFileURL(process.env.EXT + '/logic.js').href);
const jwk = JSON.parse(readFileSync(process.env.EXT + '/key.json', 'utf8'));
const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
const send = async (data, o = {}) => {
  const payload = JSON.stringify(data), time = String(o.time || Date.now());
  const sig = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(time + '\n' + payload))).toString('base64');
  const res = { setHeader() {}, status(c) { this.c = c; return this; }, json(b) { this.b = b; return this; } };
  await handler({ method: o.method || 'POST', headers: { 'x-alert-time': time, 'x-alert-signature': o.sig ?? sig }, body: { payload: o.payload || payload } }, res);
  return { c: res.c, ...res.b };
};
let n = 0; const id = () => (++n).toString(16).padStart(32, '0');
const post = (o = {}) => ({ id: id(), slug: 'growth', author: 'Nina Barnes', title: 'Growth 🌱', content: 'Hi Team', ...o });

// who may use it
assert.equal((await send({ type: 'test', id: 'abcdef' }, { sig: 'AAAA' })).c, 401);
assert.equal((await send({ type: 'test', id: 'abcdef' }, { time: Date.now() - 6 * 60000 })).c, 401);
assert.equal((await send({ type: 'test', id: 'abcdef' }, { payload: '{"type":"test","id":"changed"}' })).c, 401);
assert.equal((await send({}, { method: 'GET' })).c, 405); assert.equal(texts.length, 0);
// test text, once only, only to Star even if a number is smuggled in
assert.equal((await send({ type: 'test', id: 'first-test', to: '+19995550000', phone: '+19995550000' })).sent, true);
assert.equal(texts[0].to, STAR); assert.equal((await send({ type: 'test', id: 'first-test' })).reason, 'duplicate'); assert.equal(texts.length, 1);
// one post
const a = post(); assert.equal((await send({ type: 'posts', posts: [a] })).sent, true);
assert.equal(texts[1].body, 'New Skool post by Nina Barnes: Growth\nhttps://www.skool.com/starjessetaylor/growth'); assert.equal(smsSegments(texts[1].body), 1);
assert.equal((await send({ type: 'posts', posts: [a] })).reason, 'duplicate'); assert.equal(texts.length, 2);
label = 'Reassurance'; await send({ type: 'posts', posts: [post({ title: 'Is this normal?' })] }); assert.match(texts[2].body, /^CHECK THIS \(reassurance\)\. New Skool post/);
aiDown = true; await send({ type: 'posts', posts: [post()] }); assert.match(texts[3].body, /not checked by AI/); aiDown = false;
label = c => c.includes('doomed') ? 'victim mindset' : 'fine';
await send({ type: 'posts', posts: [post(), post({ title: 'I am doomed' }), post(), post(), post(), post()] });
assert.match(texts[4].body, /^6 new Skool posts, 1 to check\nCHECK THIS \(victim mindset\)/); assert.match(texts[4].body, /and 2 more/);
// failures are never paid for twice
twilio = 'bad'; const b = post(); assert.equal((await send({ type: 'posts', posts: [b] })).sent, false); twilio = 'ok'; assert.equal((await send({ type: 'posts', posts: [b] })).reason, 'duplicate');
twilio = 'down'; assert.match((await send({ type: 'posts', posts: [post()] })).reason, /not retried/); twilio = 'ok';
// Star's own reminder is untouched by his alerts
const rem = (await db.query("select reserve_sms_dispatch('reminder:x',$1,'+12025550100','sms','reminder',14000) r", [STAR])).rows[0].r; assert.equal(rem.allow, true);
// daily limit, off switch
for (let i = 0; i < 20; i++) await send({ type: 'posts', posts: [post()] });
assert.equal((await send({ type: 'posts', posts: [post()] })).reason, 'daily_limit');
assert.equal((await db.query("select count(*)::int c from sms_dispatch_reservations where phone='owner_alert'")).rows[0].c, 15);
await db.exec('update owner_alert_config set enabled=false'); assert.equal((await send({ type: 'posts', posts: [post()] })).reason, 'alerts_off');
assert.ok(texts.every(t => t.to === STAR));
// feed rules
const now = Date.now(), t = (o, u) => ({ post: { id: id(), name: 's', createdAt: new Date(now - 60000).toISOString(), labelId: 'g', user: { name: u, firstName: 'A', lastName: 'B' }, metadata: { title: 'x', content: 'y' }, ...o } });
const page = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { currentGroup: { labels: [{ id: 'w', metadata: { displayName: 'Wins of the Day!💪' } }, { id: 'g', metadata: { displayName: 'General discussion' } }] }, postTrees: [t({}, 'nina-1'), t({}, 'starjessetaylor'), t({ labelId: 'w' }, 'mel-2'), t({ createdAt: new Date(now - 72 * 3600000).toISOString() }, 'old-3')] } } })}</script>`;
const P = L.readFeed(page); assert.equal(P.length, 4); const F = L.fresh(P, []); assert.deepEqual(F.map(x => x.handle), ['nina-1']); assert.equal(L.fresh(P, [P[0].id]).length, 0);
assert.equal(L.readFeed('<html>log in</html>'), null);
for (const [h, q] of [['14:59', false], ['15:00', true], ['18:59', true], ['19:00', false], ['09:00', false], ['06:00', false]]) assert.equal(L.quiet(new Date(`2026-12-19T${h}:00Z`)), q, h);
console.log('PASS: signed requests only, only Star\'s number, one text per post, flags, AI outage, no paid retries, daily limit, off switch, own reminder untouched, feed rules, quiet 7 to 11 AM. No real sends.');
