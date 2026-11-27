import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
for(const key of Object.keys(process.env)) if(/^(TWILIO|SUPABASE|NEXT_PUBLIC_SUPABASE|RESEND|WHATSAPP|SMS_)/.test(key)) delete process.env[key];
Object.assign(process.env,{TWILIO_ACCOUNT_SID:'offline',TWILIO_AUTH_TOKEN:'x'.repeat(32),TWILIO_WHATSAPP_FROM:'+14246229513',WHATSAPP_ENABLED:'true',SUPABASE_URL:'https://offline.invalid',SUPABASE_SERVICE_ROLE_KEY:'offline',WHATSAPP_PRICING_JSON:JSON.stringify({currency:'USD',validUntil:'2099-01-01',rates:{GB:.06,US:.03}})});
const {WA_TEMPLATES,makeWaToken,readWaToken,waReserveMicro,waRender}=await import('../api/reminders/_whatsapp.js');
const {sendMessage}=await import('../api/reminders/_channel.js');
const {STOP_WORDS}=await import('../api/reminders/inbound.js');
assert.equal(STOP_WORDS.test('Stop overthinking'),false);
assert.equal(STOP_WORDS.test('End of my day was great'),false);
assert.equal(STOP_WORDS.test('stop sending reminders'),true);
const {default:inbound}=await import('../api/reminders/whatsapp-inbound.js');
let responseSid='SM'+'a'.repeat(32);
let failedChannel='sms', releasedChannel;
let category="UTILITY",approved=true,consent=true,changed=false,sends=[],stops=0,confirmed=0,seen=new Set();
globalThis.fetch=async(url,init={})=>{
 const u=String(url);
 if(u.includes('/member_channel?phone=') && new URL(u).searchParams.get('select')==='id')return Response.json([{id:'fixture-member'}]);
 if(u.includes('/message_log?')){
   const query=new URL(u).searchParams;
   if(query.has('or')){
     const channel=query.get('channel');
     const match=!channel || channel==='eq.'+failedChannel;
     return Response.json(match ? [{meta:{code:21612,from:'+14246229513'},created_at:'2026-10-24T08:00:00Z'}] : []);
   }
   assert.equal(query.has('channel'),false,'sending caps still apply across channels');
   return new Response('[]',{headers:{'content-range':'*/0'}});
 }
 if(u.includes('/sms_route_holds?')){
   const channel=new URL(u).searchParams.get('channel');
   return Response.json(releasedChannel && (!channel || channel==='eq.'+releasedChannel) ? [{released_at:'2026-11-20T08:00:00Z'}] : []);
 }
 if(u.includes('/Content/')){const sid=u.split('/Content/')[1].split('/')[0];const t=WA_TEMPLATES.find(x=>x.sid===sid);return Response.json(u.endsWith('/ApprovalRequests')?{whatsapp:{status:approved?'approved':'received',category:category}}:{language:'en_US',types:{'twilio/text':{body:changed?'changed':t.body}}});}
 if(u.includes('/rpc/wa_has_consent'))return Response.json(consent);
 if(u.includes('/rpc/wa_stop')){consent=false;stops++;return Response.json(true);}
 if(u.includes('/rpc/wa_confirm')){confirmed++;return Response.json({ok:true});}
 if(u.includes('/rpc/sms_dispatch_still_allowed')||u.includes('/rpc/sms_phone_not_suppressed'))return Response.json(true);
 if(u.includes('/rpc/reserve_sms_dispatch')){const b=JSON.parse(init.body);if(seen.has(b.p_key))return Response.json({allow:false,reason:'duplicate'});seen.add(b.p_key);return Response.json({allow:true});}
 if(u.includes('api.twilio.com')){sends.push(new URLSearchParams(init.body));return Response.json({sid:responseSid});}
 if(u.startsWith('https://offline.invalid/'))return Response.json([]);
 throw Error('Unexpected network '+u);
};
assert.equal(WA_TEMPLATES.length,31);
assert.equal(new Set(WA_TEMPLATES.map(t=>t.sid)).size,31);
const tok=makeWaToken('Europe/London','+447911123456');assert.equal(readWaToken(tok).tz,'Europe/London');assert.throws(()=>readWaToken(tok+'x'));
assert.equal(waReserveMicro('US'),Math.ceil((.0034+.005+.005)*1.15*1e6));assert.throws(()=>waReserveMicro('XX'));assert.ok(waReserveMicro('GB')>10000);
assert.throws(()=>waRender(20,'Europe/London'));
assert.ok(waRender(13,'Europe/London').rendered.endsWith("No brain. We're doing this right now."));
const {pickLine}=await import('../api/reminders/_lines.js');
const allowed=new Set(WA_TEMPLATES.map(t=>t.id));
for(let i=0;i<1000;i++) assert.notEqual(pickLine({timezone:'Europe/London'},[],'any',allowed)?.id,20);

const args={to:'+447911123456',channel:'whatsapp',kind:'reminder',lineId:13,timezone:'Europe/London',dispatchKey:'test:1',dayStartISO:'2026-01-01T00:00:00Z'};
approved=false;assert.equal((await sendMessage(args)).blocked,true);assert.equal(sends.length,0);
approved=true;category='MARKETING';assert.equal((await sendMessage(args)).blocked,true);assert.equal(sends.length,0);category='UTILITY';changed=true;assert.equal((await sendMessage(args)).blocked,true);changed=false;
consent=false;assert.equal((await sendMessage(args)).blocked,true);consent=true;
failedChannel='whatsapp';releasedChannel='sms';
const sameChannel=await sendMessage(args);
assert.equal(sameChannel.permanent,true);assert.match(sameChannel.error,/21612/);assert.equal(sends.length,0);
const {maySend}=await import('../api/reminders/_send-cap.js');
const asChannel=channel=>maySend(args.to,{from:process.env.TWILIO_WHATSAPP_FROM,channel});
assert.equal((await asChannel('sms')).allow,true);
releasedChannel='whatsapp';assert.equal((await asChannel('whatsapp')).allow,true);
failedChannel=null;releasedChannel=undefined;
assert.equal((await asChannel('sms')).allow,true);assert.equal((await asChannel('whatsapp')).allow,true);
failedChannel='sms';assert.equal((await asChannel('sms')).permanent,true);
await sendMessage(args);assert.equal(sends.length,1);assert.equal(sends[0].has('Body'),false);assert.equal(sends[0].get('ContentSid'),WA_TEMPLATES.find(t=>t.id===13).sid);assert.equal(sends[0].has('ContentVariables'),false);
await sendMessage(args);assert.equal(sends.length,1);
// Twilio's Message resource permits MM as well as SM; WhatsApp can return MM.
responseSid='MM'+'d'.repeat(32);
const mm=await sendMessage({...args,dispatchKey:'test:mm'});
assert.equal(mm.sent,true);assert.equal(mm.sid,responseSid);
responseSid='AC'+'e'.repeat(32);
const malformed=await sendMessage({...args,dispatchKey:'test:bad-sid'});
assert.equal(malformed.sent,false);assert.equal(malformed.unknown,true);
const req={method:'POST',url:'/api/reminders/whatsapp-inbound',headers:{host:'starjessetaylor.com'},body:{From:'whatsapp:+447911123456',To:'whatsapp:+14246229513',MessageSid:'SM'+'b'.repeat(32),Body:'STOP'}};
function signed(){let s='https://starjessetaylor.com'+req.url;for(const k of Object.keys(req.body).sort())s+=k+req.body[k];req.headers['x-twilio-signature']=createHmac('sha1',process.env.TWILIO_AUTH_TOKEN).update(s).digest('base64');}
const res={setHeader(){},status(n){this.code=n;return this},send(s){this.body=s;return this}};
await inbound(req,res);assert.equal(res.code,403);assert.equal(stops,0);
signed();await inbound(req,res);assert.equal(stops,1);assert.equal(consent,false);
assert.equal((await sendMessage({...args,dispatchKey:'test:2'})).blocked,true);
req.body.Body='I agree to one daily Audacity practice reminder on WhatsApp from Star Jesse Taylor. Reply STOP to stop. JOIN '+tok;req.body.MessageSid='SM'+'c'.repeat(32);signed();await inbound(req,res);assert.equal(confirmed,1);
console.log('WhatsApp tests passed: 31 short Utility mappings, pending-line exclusion, US utility pricing, marketing rejection, signed consent, approval and content guards, template payload, duplicate prevention, STOP, forged webhook rejection.');

assert.equal(readWaToken(makeWaToken('Europe/London','+447700900999','Test Member')).name,'Test Member');
assert.equal(readWaToken(makeWaToken('Europe/London','+447700900999','\u754c'.repeat(80))).name,'\u754c'.repeat(80));
