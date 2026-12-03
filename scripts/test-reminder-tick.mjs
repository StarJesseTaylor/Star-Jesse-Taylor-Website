// Offline integration test. Node 24 --experimental-test-module-mocks. Install
// @electric-sql/pglite for testing only, or set PGLITE_MODULE to its local index.js.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { mock } from 'node:test';
import { dueNow, rollDay, seededRng } from '../api/reminders/_schedule.js';

const { PGlite } = await import(process.env.PGLITE_MODULE
  ? pathToFileURL(process.env.PGLITE_MODULE).href : '@electric-sql/pglite');
const db = new PGlite();
const query = async (sql, args = []) => (await db.query(sql, args)).rows;
await db.exec(`
  create role anon; create role authenticated; create role service_role;
  create table member_channel(id uuid primary key, status text, consent_at timestamptz,
    timezone text, phone text, country_code text, channel text, first_name text);
  create table message_prefs(member_id uuid,type text,enabled boolean,frequency int,mode text,
    window_start int,window_end int,fixed_hours int[],valued_action text,primary key(member_id,type));
  create table message_schedule(member_id uuid,type text,local_date date,send_at_utc timestamptz,
    slot text,sent_at timestamptz,line_id int,primary key(member_id,type,local_date,send_at_utc));
  create table message_log(id bigserial primary key,member_id uuid,type text,direction text,body text,
    channel text,line_id int,status text,provider_sid text,meta jsonb,created_at timestamptz default now());
`);
await db.exec(await readFile(new URL('../sql/reminder_tick.sql', import.meta.url), 'utf8'));
const date = '2026-12-02';
const zero = Date.parse(date + 'T00:00:00Z');
let clock = zero;
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [clock])); }
  static now() { return clock; }
};
const tickAt = minute => new Date(zero + minute * 60000).toISOString();
const uuid = n => '00000000-0000-4000-a000-' + String(n).padStart(12, '0');
const phone = n => '+1202555' + String(n).padStart(4, '0');
const size = x => Buffer.byteLength(JSON.stringify(x));
const stats = { reads: 0, bytes: 0 };
const recorded = [];
const dailyKeys = new Set();
const unexpected = [];
const reply = x => Response.json(x);
const wrapRows = (tableCall, args) => query('select to_jsonb(t) as data from ' + tableCall + ' t', args)
  .then(rows => rows.map(r => r.data));

process.env.CRON_SECRET = 'offline';
process.env.SUPABASE_URL = 'https://offline.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'offline';
process.env.REMINDERS_LIVE = '1';
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(input);
  assert.equal(u.host, 'offline.invalid');
  const name = u.pathname.split('/').pop();
  const q = u.searchParams;
  const b = init.body && JSON.parse(init.body);
  if (u.pathname.includes('/rpc/')) {
    let result;
    switch (name) {
      case 'reminder_missing_rolls':
      case 'reminder_welcome_candidates':
        result = await wrapRows(name+'($1,$2,$3)', [b.p_tick,b.p_after,b.p_limit]); break;
      case 'reminder_due_slots':
        result = await wrapRows(name+'($1,$2,$3)', [b.p_tick,b.p_stale_minutes,b.p_limit]); break;
      case 'reminder_expire_slots':
        result = (await query('select reminder_expire_slots($1,$2) n',[b.p_tick,b.p_stale_minutes]))[0].n; break;
      default: throw Error('Unexpected RPC ' + name);
    }
    stats.reads++; stats.bytes += size(result);
    return reply(result);
  }
  if (name === 'message_schedule' && init.method === 'POST') {
    assert.match(init.headers.Prefer, /ignore-duplicates/);
    await query(`insert into message_schedule select * from jsonb_populate_recordset(null::message_schedule,$1)
                 on conflict do nothing`, [JSON.stringify(b)]);
    return new Response(null,{status:201});
  }
  if (name === 'message_schedule' && init.method === 'PATCH') {
    assert.equal(q.get('sent_at'),'is.null');
    const args = ['member_id','type','local_date','send_at_utc'].map(k => q.get(k).slice(3));
    return reply(await query(`update message_schedule set sent_at=$5,line_id=$6 where
      (member_id,type,local_date,send_at_utc)=($1,$2,$3,$4) and sent_at is null returning member_id`,
      [...args,b.sent_at,b.line_id]));
  }
  if (name === 'message_log' && init.method === 'POST') {
    await query(`insert into message_log(member_id,type,direction,body,channel,line_id,status,provider_sid,meta,created_at)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [b.member_id,b.type,b.direction,b.body,b.channel,b.line_id,b.status,b.provider_sid,b.meta, new Date().toISOString()]);
    return new Response(null,{status:201});
  }
  if (name === 'message_log' && q.get('select') === 'line_id') {
    return reply(await query('select line_id from message_log where member_id=$1 order by created_at desc limit 25',
      [q.get('member_id').slice(3)]));
  }
  unexpected.push(name);
  throw Error('Unmatched offline transport ' + name);
};
const channelURL = new URL('../api/reminders/_channel.js',import.meta.url);
const channel = await import(channelURL);
mock.module(channelURL, { exports: { ...channel, sendMessage: async args => {
  if (args.dryRun) return {dryRun:true,channel:args.channel};
  if (dailyKeys.has(args.dispatchKey)) return {blocked:true,permanent:true,error:'duplicate daily reservation'};
  dailyKeys.add(args.dispatchKey);
  recorded.push({ ...args, at: clock });
  return {sent:true,channel:args.channel,sid:'FAKE'+recorded.length};
}}});
mock.module(new URL('../api/reminders/_webhook-heal.js',import.meta.url),
  {exports:{healInboundWebhook:async()=>({state:'offline'})}});
const {default:handler} = await import('../api/reminders/send.js');
async function tick() {
  const res={setHeader(){},status(code){this.code=code;return this;},json(data){this.data=data;}};
  await handler({method:'GET',headers:{authorization:'Bearer offline'},query:{}},res);
  assert.equal(res.code,200,JSON.stringify(res.data));
  assert.ok(!res.data.welcomes?.error,JSON.stringify(res.data.welcomes));
  return res.data;
}
async function member(n,zone='UTC',state='active') {
  await query('insert into member_channel values($1,$2,$3,$4,$5,$6,$7,$8)',
    [uuid(n),state,tickAt(-1440),zone,phone(n),'US',n%3?'sms':'whatsapp','Test']);
  await query("insert into message_prefs values($1,'reminder',true,1,'random',8,21,null,null)",[uuid(n)]);
  await query("insert into message_log(member_id,direction,status,provider_sid,created_at) values($1,'outbound','delivered',$2,$3)",
    [uuid(n),'prior'+n,tickAt(-1440)]);
}
async function slot(n,localDay,minute) {
  await query("insert into message_schedule values($1,'reminder',$2,$3,'any',null,null) on conflict do nothing",
    [uuid(n),localDay,tickAt(minute)]);
}
for (let n=1;n<=123;n++) await member(n);
const roster=await query('select to_jsonb(m) || jsonb_build_object(\'message_prefs\',jsonb_build_array(to_jsonb(p))) row from member_channel m join message_prefs p on p.member_id=m.id');
const oldRosterBytes=size(roster.map(x=>x.row))*1440;
const config=JSON.parse(await readFile(new URL('../vercel.json',import.meta.url),'utf8'));
assert.equal(config.crons.find(c=>c.path==='/api/reminders/send').schedule,'*/10 * * * *');
for(let t=0;t<1440;t+=10) {
  clock=zero+t*60000;
  const r=await tick();
  assert.equal(r.dropped_stale,0);
  assert.deepEqual(r.errors,[]);
  assert.deepEqual(r.messages,[]);
}
assert.equal(recorded.length,123);
let maxLag=0;
for(let n=1;n<=123;n++) {
  const at=rollDay({frequency:1,mode:'random',window_start:8,window_end:21},seededRng(uuid(n)+':'+date))[0].minutes;
  const sent=recorded.filter(r=>r.to===phone(n));
  assert.equal(sent.length,1);
  assert.equal(sent[0].at,zero+Math.ceil(at/10)*600000);
  maxLag=Math.max(maxLag,(sent[0].at-zero)/60000-at);
}
console.log(JSON.stringify({fullDaySlots:123, sentOnce:123, ticks:144, maxLagMinutes:maxLag,
  oldRosterBytesOnly:oldRosterBytes, newSchedulingResponseBytes:stats.bytes, newSchedulingRequests:stats.reads}));

// Every offset, plus a missed tick. SQL's UTC interval agrees with dueNow,
// including exactly 20 minutes, and excludes the first millisecond beyond it.
for(let i=0;i<10;i++) {
  assert.equal(dueNow([{minutes:i}],[],10).length,1);
  assert.equal(dueNow([{minutes:i}],[],20).length,1);
}
for (let minute=0;minute<1440;minute++) {
  const fixture=[{ minutes:minute }];
  const nextTick=Math.ceil(minute/10)*10;
  assert.equal(dueNow(fixture,[],nextTick,20).length,1);
  assert.equal(dueNow(fixture,[],nextTick+10,20).length,1);
  assert.equal(dueNow(fixture,[minute],nextTick+10,20).length,0);
}
clock=zero+86400000;
const next='2026-12-03';
for(const n of [124,125,126,127,128]) await member(n);
await member(129,'UTC','paused');
await member(130,'UTC','stopped');
await member(131,'Asia/Kathmandu');
await member(132,'America/Los_Angeles');
await member(133,'Invalid/Zone');
const missing=await wrapRows('reminder_missing_rolls($1,null,400)',[new Date().toISOString()]);
assert.equal(missing.find(r=>r.id===uuid(131)).local_date,next);
assert.equal(missing.find(r=>r.id===uuid(132)).local_date,date);
assert.ok(!missing.some(r=>[129,130,133].map(uuid).includes(r.id)));
assert.equal((await wrapRows('reminder_missing_rolls($1,$2,2)',[tickAt(1440),uuid(124)])).length,2);
// These two rows exercised local-date selection only. Keep a late-enrollment
// roll from introducing an unrelated stale slot into the overlap experiment.
await query('update message_prefs set enabled=false where member_id in ($1,$2)',[uuid(131),uuid(132)]);
await slot(124,date,1439);  // previous local date, one minute late
await slot(125,date,1420);  // exactly at stale limit
await slot(126,date,1419.999); // 60 ms past the stale limit
await slot(127,next,1440);
await slot(127,next,1450);  // two slots, same actual day
await slot(128,next,1441);  // must wait
await slot(129,next,1440);
await slot(130,next,1440);
const prepared=await wrapRows('reminder_due_slots($1,20,401)',[tickAt(1440)]);
assert.deepEqual(prepared.map(r=>r.member_id),[125,124,127].map(uuid));
const before=recorded.length;
const parallel=await Promise.all([tick(),tick()]);
assert.equal(parallel.reduce((sum,r)=>sum+r.dropped_stale,0),1);
assert.equal(recorded.length-before,3);
assert.equal(recorded.find(r=>r.to===phone(124)).dispatchKey,'reminder:'+phone(124)+':'+next);
clock=zero+1450*60000;
await tick();
assert.equal(recorded.filter(r=>r.to===phone(127)).length,1);
assert.equal(recorded.filter(r=>r.to===phone(128)).length,1);
assert.equal((await query("select count(*)::int n from message_log where status='dropped_stale'"))[0].n,1);
const dayBeforeDst = '2026-10-31';
assert.equal((await query("select reminder_local_clock('2026-11-01 06:59Z','America/Los_Angeles')::date::text d"))[0].d,dayBeforeDst);
assert.equal((await query("select reminder_local_clock('2026-11-01 07:00Z','America/Los_Angeles')::date::text d"))[0].d,'2026-11-01');
// A pending welcome must be visible even after the old fifty-row roster cut.
await member(134);
await query('update message_log set provider_sid=null where member_id=$1',[uuid(134)]);
assert.deepEqual((await wrapRows('reminder_welcome_candidates($1,null,50)', [tickAt(1440+8*60)])).map(r=>r.id),[uuid(134)]);
assert.deepEqual(await wrapRows('reminder_welcome_candidates($1,null,50)', [tickAt(1440+7*60)]),[]);
await query("insert into message_log(member_id,direction,status,meta) values($1,'outbound','welcome_sending',$2)",[uuid(134),{kind:'welcome'}]);
assert.deepEqual(await wrapRows('reminder_welcome_candidates($1,null,50)', [tickAt(1440+8*60)]),[]);
assert.deepEqual(unexpected,[]);
console.log('PASS: minute boundaries, missed tick, expiry audited once, concurrent invocations, future slot, cross-midnight daily key, eligibility, DST, welcome selection and daily cap.');
await db.close();
