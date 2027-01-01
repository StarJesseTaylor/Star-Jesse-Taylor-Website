import {createHash,createHmac,randomBytes,randomInt,timingSafeEqual} from 'node:crypto'
const sha=v=>createHash('sha256').update(v).digest('hex')
const rand=()=>randomBytes(32).toString('hex')
const cookieName='__Host-audacity-board'
const roots=['https://starjessetaylor.com','https://www.starjessetaylor.com']
const mailURL='https://api.postmarkapp.com/email'
export default async function handler(req,res){
 const reply=(s,data)=>res.status(s).json(data)
 res.setHeader('Cache-Control','private, no-store')
 res.setHeader('X-Robots-Tag','noindex, nofollow')
 res.setHeader('Referrer-Policy','no-referrer')
 res.setHeader('X-Content-Type-Options','nosniff')
 const token=process.env.POSTMARK_SERVER_TOKEN
 const db=process.env.SUPABASE_URL||process.env.NEXT_PUBLIC_SUPABASE_URL
 const key=process.env.SUPABASE_SERVICE_ROLE_KEY
 const ready=!!(token&&token!=='POSTMARK_API_TEST'&&db&&key)
 if(req.method==='GET'){
  const nonce=rand()
  res.setHeader('Content-Security-Policy',"default-src 'none'; img-src data:; style-src 'nonce-"+nonce+"'; script-src 'nonce-"+nonce+"'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
  res.setHeader('Content-Type','text/html; charset=utf-8')
  let issue=''
  return res.status(200).send(page(nonce,ready,issue))
 }
 if(req.method!=='POST'||!roots.includes(req.headers.origin)||req.headers.origin!=='https://'+req.headers.host||
     !/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')||req.headers['x-board-client']!=='1')return reply(403,{})
 if(!ready)return reply(503,{pending:true})
 const fields=req.body||{}
 const op=fields.op
 if(!['send','verify','me','logout','board','save'].includes(op)||JSON.stringify(fields).length>512)return reply(400,{})
 const device=(req.headers.cookie||'').split(/;\s*/).find(s=>s.startsWith(cookieName+'='))?.split('=')[1]
 const bind=(d,age)=>res.setHeader('Set-Cookie',cookieName+'='+d+'; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age='+age)
 const tag=v=>createHmac('sha256',key).update('audacity:board-member:v1:'+v).digest('hex')
 const accepted=()=>reply(202,{requested:true})
 const denied=()=>reply(401,{})
 const now=Date.now()
 async function rest(query,method='GET',body){
  const r=await fetch(db.replace(/\/$/,'')+'/rest/v1/games_progress?'+new URLSearchParams(query),{
   method,headers:{Authorization:'Bearer '+key,apikey:key,'Content-Type':'application/json',Prefer:'return=representation'},
   redirect:'error',signal:AbortSignal.timeout(5000),body:body?JSON.stringify(body):undefined})
  if(r.status===409&&method==='POST')return []
  if(!r.ok)throw Error('storage')
  return r.json()
 }
 async function put(old,next,slot=storage){
  const data={days:{...next,version:rand()},updated_at:new Date(Math.max(Date.now(),old?.stamp?Date.parse(old.stamp)+1:0)).toISOString()}
  const result=old?await rest({member_name:'eq.'+slot,updated_at:'eq.'+old.stamp,select:'member_name'},'PATCH',data):
    await rest({select:'member_name'},'POST',{...data,member_name:slot,pin_hash:null})
  return result.length===1
 }
 async function deliver(mail,code){return await fetch(mailURL,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{Accept:'application/json','Content-Type':'application/json','X-Postmark-Server-Token':token},
    body:JSON.stringify({From:'Audacity <signin@login.starjessetaylor.com>',To:mail,Subject:'Your Audacity sign in code',
     TextBody:'Your Audacity challenge board code is '+code+'.\n\nEnter it in the browser where you requested it. It works once for 10 minutes. Never share your code. If you did not request it, ignore this email.',
     MessageStream:'outbound',TrackOpens:false,TrackLinks:'None'})})
 }
 const mail=typeof fields.email==='string'?fields.email.trim().toLowerCase():''
 const sig=(kind,v)=>createHmac('sha256',key).update('audacity:end:v1:'+kind+':'+v.toLowerCase()).digest('hex')
 const fresh=async()=>{
  const query=async name=>(await rest({member_name:'eq.auth27:'+name,select:'days'}))[0]?.days
  const [directory,events]=await Promise.all([query('directory'),query('churn')])
  if(!directory||!(directory.expires>Date.now())||!events?.revoked)throw Error('storage')
  const members=directory.people.filter(m=>{
   const until=Math.max(0,...m.aliases.map(a=>events.revoked[a]||0))
   m.ended=until
   return !until||Date.parse(m.joined)>until
  })
  return members
 }
 let actor,roster,storage
 const load=async name=>{
  const saved=(await rest({member_name:'eq.'+name,select:'days,updated_at'}))[0]
  const old=saved?.days
  if(old)Object.defineProperty(old,'stamp',{value:saved.updated_at})
  return old
 }
 try{
  if(op!=='send'&&!/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(device||''))return denied()
  if(op==='logout')bind('',0)
  if(op==='send'){
   const address=(req.headers['x-vercel-forwarded-for']||req.headers['x-real-ip']||'unknown').split(',')[0].trim()
   const bucket='auth27:limits:'+tag('ip:'+address).slice(0,3)
   const rate=await load(bucket)
   const hits=(rate?.hits||[]).filter(t=>t>now-3600000)
   if(hits.length>=30||!await put(rate,{hits:[...hits,now]},bucket))return reply(429,{})
  }
  roster=await fresh()
  const label=op==='send'?sig('mail',mail):device.split('.')[0]
  actor=roster.find(m=>m.mail===label)
  if(!actor&&op!=='send')return denied()
  storage='auth27:login:'+tag('account:'+label)
  const old=actor?await load(storage):null
  const identity=actor&&tag(actor.id+':'+actor.member+':'+actor.joined)
  const valid=s=>s&&s.identity===identity&&s.issued>actor.ended&&s.expires>now
  const pending=valid(old?.pending)?old.pending:null
  const sessions=(old?.sessions||[]).filter(valid)
  const sends=(old?.sends||[]).filter(t=>t>now-3600000)
  if(op==='send'){
   const id=label+'.'+rand()
   const finish=async()=>{
    if(!device?.startsWith(label+'.')||pending?.browser!==tag(device))bind(id,600)
    await new Promise(done=>setTimeout(done,Math.max(0,1500-Date.now())))
    return accepted()
   }
   if(!actor||sends.length>=5||sends.some(t=>t>now-60000))return await finish()
   const code=String(randomInt(1000000)).padStart(6,'0')
   const next={sends:[...sends,now],sessions,pending:{identity,issued:now,browser:tag(id),code:tag(id+':'+code),expires:now+600000,left:5}}
   if(!await put(old,next))return await finish()
   const r=await deliver(mail,code)
   if(!r.ok)throw Error('mail')
   const ack=await r.json()
   if(ack.ErrorCode!==0||!ack.MessageID)throw Error('mail')
   bind(id,600)
   await new Promise(done=>setTimeout(done,Math.max(0,1500-Date.now())))
   return accepted()
  }
  if(op==='me'&&pending?.browser===tag(device))return reply(200,{pendingCode:true})
  if(op==='verify'){
   if(!pending||pending.browser!==tag(device)||pending.left<1)return denied()
   if(typeof fields.code!=='string'||!/^\d{6}$/.test(fields.code)||!timingSafeEqual(Buffer.from(pending.code),Buffer.from(tag(device+':'+fields.code)))){
    await put(old,{sends,sessions,pending:pending.left>1?{...pending,left:pending.left-1}:null})
    return denied()
   }
   const ttl=14*86400,sid=label+'.'+rand()
   sessions.push({identity,issued:now,browser:tag(sid),expires:now+ttl*1000})
   if(!await put(old,{sends,sessions:sessions.slice(-5)}))return denied()
   bind(sid,ttl)
   return reply(200,{verified:true})
  }
  const session=sessions.find(s=>s.browser===tag(device))
  if(!session)return denied()
  if(op==='logout'){
   if(!await put(old,{sessions:sessions.filter(s=>s!==session),pending,sends}))return denied()
   return reply(200,{out:true})
  }
  if(op==='me')return reply(200,{verified:true})
  return await board({session})
 }catch(e){return reply(503,{unavailable:true})}

 async function board(old){
  const raw=await rest({member_name:'like.jan27:*',select:'member_name,updated_at,days->>id,days->>off,days->>name,days->>main,days->emo',limit:1000})
  if(raw.length>=1000)throw Error('storage')
  const byId=new Map()
  for(const r of raw){
   if(!r.id)continue
   const key=sig('id',r.id)
   if(byId.has(key))throw Error('storage')
   byId.set(key,r)
  }
  const records=roster.filter(m=>m.tier!=='owner'||m===actor).map(m=>{
   const found=byId.get(m.aliases[0])||byId.get(m.member)
   return {...(found||{member_name:'jan27:uid-'+m.id,id:m.id}),name:m.name,own:m===actor}
  })
  const self=records.find(r=>r.own)
  const choices=['fit','meditation','yoga','meditate','content','art','nature','read','biz','cook','connect','breath','courage','relax','wins','any']
  const start=actor.joined>'2027-01-01'?actor.joined:'2027-01-01',ms=86400000
  const asDate=n=>new Date(Date.parse(start)+(n-1)*ms).toISOString().slice(0,10)
  const open=Math.max(0,Math.min(40,1+Math.floor((now+14*3600000-Date.parse(start))/ms)))
  const version=r=>tag('board:'+r.member_name+':'+r.updated_at)
  if(op==='save'){
   const change=fields.change
   if(!change||!['garden','mark'].includes(change.op)||typeof change!=='object'||
      Object.keys(change).some(k=>!['op','day','keys','code'].includes(k)))return reply(400,{})
   if(fields.version!==version(self))return reply(409,{})
   const match={member_name:'eq.'+self.member_name,updated_at:'eq.'+self.updated_at}
   const current=self.updated_at?(await rest({...match,select:'days'}))[0]:{days:{name:actor.name,id:actor.id}}
   if(!current?.days||current.days.id!==self.id)return reply(409,{})
   const days={...current.days}
   delete days.off
   if(change.op==='garden'){
    if(change.code!==''&&!choices.includes(change.code))return reply(400,{})
    days.main=change.code
   }else{
    const n=1+(Date.parse(change.day)-Date.parse(start))/ms
    if(!Number.isInteger(n)||n<1||n>open||change.day!==asDate(n)||!Array.isArray(change.keys)||
      change.keys.length>choices.length||!change.keys.every(k=>choices.includes(k)))return reply(400,{})
    days.emo={...days.emo}
    if(change.keys.length)days.emo[n]=[...new Set(change.keys)]
    else delete days.emo[n]
   }
   const currentRoster=await fresh()
   if(!currentRoster.some(m=>m.id===actor.id&&m.member===actor.member&&m.mail===actor.mail))return denied()
   const updated_at=new Date(Math.max(Date.now(),self.updated_at?Date.parse(self.updated_at)+1:0)).toISOString()
   const result=self.updated_at?await rest({...match,select:'updated_at'},'PATCH',{days,updated_at}):
    await rest({select:'updated_at'},'POST',{member_name:self.member_name,pin_hash:null,days,updated_at})
   if(result.length!==1)return reply(409,{})
   Object.assign(self,{main:days.main,emo:days.emo,updated_at:result[0].updated_at})
  }
  const rows=records.map(r=>{
   const cells={}
   let score=0,streak=0,run=0
   for(let i=1;i<=40;i++){
    const list=r.emo?.[i]
    const keys=Array.isArray(list)?[...new Set(list.filter(k=>choices.includes(k)))]:[]
    if(keys.length){cells[i]=keys;score+=keys.length;streak=Math.max(streak,++run)}
    else run=0
   }
   return {self:r===self,name:r.name.slice(0,80),cells,main:choices.includes(r.main)?r.main:'',score,streak}
  }).sort((a,b)=>b.score-a.score||a.name.localeCompare(b.name))
  let rank=0,previous=-1
  const others=rows.filter(r=>actor.tier!=='owner'||!r.self)
  others.forEach((r,i)=>{if(r.score!==previous){previous=r.score;rank=i+1}r.rank=r.score?rank:null})
  const mine=rows.find(r=>r.self)
  if(!mine)throw Error('board-match')
  return reply(200,{rows,private:actor.tier==='owner',version:version(self),start,today:asDate(open),marks:Object.entries(mine.cells).map(([d,keys])=>({day:asDate(+d),keys})),expiresIn:Math.max(0,old.session.expires-Date.now())})
 }

}
const client="const scriptNonce=document.currentScript.nonce\n// Visuals from Star Coach Claude\u2019s January Games. Login and access use the member site.\nconst GARDENS=[\n  {k:\"fit\",e:\"\ud83d\udcaa\",l:\"Fitness\",c:\"#e8552f\"},\n  {k:\"meditation\",e:\"\ud83e\uddd8\",l:\"Meditation\",c:\"#16a34a\"},\n  {k:\"yoga\",e:\"\ud83e\udd38\",l:\"Yoga\",c:\"#14b8a6\"},\n  {k:\"content\",e:\"\ud83d\udcf1\",l:\"Videos\",c:\"#0c6cda\"},\n  {k:\"art\",e:\"\ud83c\udfa8\",l:\"Art, music, dance\",c:\"#a855f7\"},\n  {k:\"nature\",e:\"\ud83c\udf33\",l:\"Outside\",c:\"#65a30d\"},\n  {k:\"read\",e:\"\ud83d\udcda\",l:\"Read and write\",c:\"#8b5e3c\"},\n  {k:\"biz\",e:\"\ud83d\udcbc\",l:\"Business\",c:\"#0f766e\"},\n  {k:\"cook\",e:\"\ud83c\udf73\",l:\"Cooking\",c:\"#d97706\"},\n  {k:\"connect\",e:\"\u2764\ufe0f\",l:\"Connection\",c:\"#e11d48\"},\n  {k:\"breath\",e:\"\ud83c\udf2c\ufe0f\",l:\"Breathwork\",c:\"#14b8a6\"},\n  {k:\"courage\",e:\"\ud83e\udd81\",l:\"Courage\",c:\"#f59e0b\"},\n  {k:\"relax\",e:\"\ud83d\ude0c\",l:\"Relaxation\",c:\"#06b6d4\"},\n  {k:\"wins\",e:\"\ud83c\udfc5\",l:\"Wins of the Day\",c:\"#ca8a04\"},\n  {k:\"any\",e:\"\ud83c\udccf\",l:\"Wildcard\",c:\"#ec4899\"}\n];\nconst GMAP=Object.fromEntries(GARDENS.map(g=>[g.k,g]))\nGMAP.meditate={k:'meditate',e:'\ud83e\uddd8',l:'Yoga or meditation (earlier entry)'}\nconst bar=(t,p)=>`<div class=\"sheetbar\"><div><h2>${t}</h2><p class=\"psub\">${p}</p></div><button class=\"xbtn\" data-a=\"close\" aria-label=\"Close\">\u2715</button></div>`;\nconst tiles=(sel,skip)=>'<div class=\"gpick\">'+(sel('meditate')?[...GARDENS,GMAP.meditate]:GARDENS).filter(g=>g.k!==skip).map(g=>`<button class=\"gbtn${sel(g.k)?\" sel\":\"\"}\" data-a=\"${skip?\"main\":\"pick\"}\" type=\"button\" data-k=\"${g.k}\"><span class=\"e\">${g.e}</span>${g.l}${sel(g.k)?\" \u2713\":\"\"}</button>`).join(\"\")+\"</div>\";\nconst template=\"<link rel=\\\"stylesheet\\\" href=\\\"/ai/games.css\\\"><div class=\\\"ag\\\"><header>\\n  <div class=\\\"brand\\\">\\n    <div><h1>\ud83c\udf31 Your challenge board</h1><div class=\\\"sub\\\">40 days \u00b7 tap a day, pick what you did</div></div>\\n    <button class=\\\"theme-btn\\\" id=\\\"theme\\\" aria-label=\\\"Switch light or dark mode\\\">\u25d0</button>\\n  </div>\\n  <div class=\\\"mecard on\\\" id=\\\"mecard\\\">\\n    <div class=\\\"me-top\\\"><span class=\\\"me-name\\\"><span id=\\\"me-name\\\">You</span><span class=\\\"yr\\\" id=\\\"me-rank\\\"></span></span>\\n      <div class=\\\"btnrow\\\"><button class=\\\"me-change\\\" id=\\\"me-change\\\">My goal</button><button class=\\\"me-change start\\\" id=\\\"play\\\"></button></div></div>\\n    <div class=\\\"me-stats\\\">\\n      <div class=\\\"msx score\\\"><b id=\\\"me-score\\\">0</b><span>ACTIONS DONE</span></div>\\n      <div class=\\\"msx streak\\\"><b id=\\\"me-streak\\\">0</b><span>\ud83d\udd25 BEST STREAK</span></div>\\n      <div class=\\\"msx\\\"><b id=\\\"me-top\\\">\u2013</b><span>MAIN GOAL</span></div>\\n    </div>\\n  </div>\\n  \\n  <div class=\\\"legend\\\" id=\\\"legend\\\"></div>\\n  <input class=\\\"search\\\" id=\\\"search\\\" aria-label=\\\"Find your name\\\" placeholder=\\\"Find your name\u2026\\\" autocomplete=\\\"off\\\">\\n</header>\\n\\n<div class=\\\"wrap\\\">\\n  <div class=\\\"controls\\\"><span class=\\\"lbl\\\">Sort:</span>\\n    <button class=\\\"sortbtn on\\\" id=\\\"sort-rank\\\">\ud83c\udfc6 Ranking</button>\\n    <button class=\\\"sortbtn\\\" id=\\\"sort-az\\\">A to Z</button><button class=\\\"sortbtn\\\" id=\\\"prev\\\" aria-label=\\\"Previous days\\\">\u2190</button><button class=\\\"sortbtn\\\" id=\\\"next\\\" aria-label=\\\"Next days\\\">\u2192</button></div>\\n  <div class=\\\"board\\\" role=\\\"region\\\" aria-label=\\\"All members, 40 days\\\" tabindex=\\\"0\\\"><table><thead><tr id=\\\"head\\\"></tr></thead><tbody id=\\\"body\\\"></tbody></table></div>\\n  <button class=\\\"sortbtn\\\" id=\\\"more\\\" hidden></button>\\n  <div class=\\\"foot\\\">Tap a day \u2192 pick everything you did. Only you can edit your own row. Share your win on Skool.</div>\\n</div>\\n\\n<dialog class=\\\"sheet\\\" id=\\\"sheet\\\"></dialog><canvas class=\\\"confetti\\\" id=\\\"cfx\\\"></canvas><div class=\\\"toast\\\" role=\\\"status\\\" id=\\\"toast\\\"></div></div>\"\nfunction boardTemplate(){return template}\nfunction mount(host,ctx){\n const root=host.attachShadow({mode:\"open\"})\n root.innerHTML=template.slice(template.indexOf('<div class=\"ag\"'))\n const style=document.createElement('style');style.nonce=scriptNonce;style.textContent=\"\\n  .ag{--bg:#eef2f8;--panel:#ffffff;--ink:#152744;--muted:#64748b;--line:#dbe3ef;--navy:#12294a;--blue:#0c6cda;--gold:#e8a33d;--brave:#e8552f;--shadow:0 1px 3px rgba(20,40,70,.08),0 8px 24px rgba(20,40,70,.06)}\\n  .ag[data-theme=\\\"dark\\\"]{--bg:#0c1420;--panel:#141f30;--ink:#e8eef7;--muted:#8ea0ba;--line:#26344a;--navy:#0f1a2b;--blue:#4b9bff;--gold:#f0b459;--brave:#ff7a54;--shadow:0 1px 3px rgba(0,0,0,.4),0 10px 30px rgba(0,0,0,.35)}\\n  @media (prefers-color-scheme:dark){.ag:not([data-theme=\\\"light\\\"]){--bg:#0c1420;--panel:#141f30;--ink:#e8eef7;--muted:#8ea0ba;--line:#26344a;--navy:#0f1a2b;--blue:#4b9bff;--gold:#f0b459;--brave:#ff7a54;--shadow:0 1px 3px rgba(0,0,0,.4),0 10px 30px rgba(0,0,0,.35)}}\\n  *{box-sizing:border-box}\\n  .ag{margin:0;background:var(--bg);color:var(--ink);font-family:\\\"Poppins\\\",-apple-system,BlinkMacSystemFont,\\\"Segoe UI\\\",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}\\n  header{position:sticky;top:0;z-index:40;background:#12294a;color:#fff;padding:12px 14px 14px;box-shadow:0 4px 18px rgba(10,20,40,.18)}\\n  .ag[data-theme=\\\"dark\\\"] header{background:#0f1a2b}\\n  @media (prefers-color-scheme:dark){.ag:not([data-theme=\\\"light\\\"]) header{background:#0f1a2b}}\\n  .brand{display:flex;align-items:center;gap:10px;justify-content:space-between}\\n  .brand h1{font-size:17px;font-weight:800;margin:0;color:#fff}\\n  .brand .sub{font-size:11.5px;color:#b9cae8;font-weight:500;margin-top:1px}\\n  .theme-btn{background:rgba(255,255,255,.12);border:0;color:#fff;width:32px;height:32px;border-radius:9px;font-size:15px;cursor:pointer}\\n  .mecard{margin-top:11px;background:linear-gradient(135deg,rgba(255,255,255,.16),rgba(255,255,255,.06));border:1px solid rgba(255,255,255,.16);border-radius:15px;padding:11px 13px;display:none}\\n  .mecard.on{display:block}\\n  .me-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:9px}\\n  .me-name{font-size:14.5px;font-weight:800;color:#fff}\\n  .me-name .yr{font-weight:600;color:#ffcf7a;font-size:12.5px;margin-left:6px}\\n  .me-change{background:rgba(255,255,255,.14);border:0;color:#dce7fa;font-size:11px;font-weight:600;padding:4px 10px;border-radius:8px;cursor:pointer}\\n  .me-stats{display:flex;gap:9px}\\n  .msx{flex:1;text-align:center;background:rgba(0,0,0,.12);border-radius:11px;padding:9px 4px}\\n  .msx b{display:block;font-size:26px;font-weight:800;line-height:1;color:#fff}\\n  .msx.score b{color:var(--gold)} .msx.streak b{color:#ffcf7a}\\n  .msx span{font-size:10px;color:#c4d3ec;letter-spacing:.4px;margin-top:5px;display:block}\\n  .me-empty{margin-top:11px;background:rgba(255,255,255,.10);border-radius:12px;padding:10px 12px;font-size:13px;color:#dbe7fb;text-align:center}\\n  .legend{display:flex;flex-wrap:wrap;gap:5px 6px;margin-top:11px}\\n  .legf{background:transparent;border:0;color:#cdd9ee;font-size:11px;font-weight:500;cursor:pointer;padding:3px 8px;border-radius:8px;font-family:inherit}\\n  .legf.on{background:rgba(255,255,255,.2);color:#fff;font-weight:700}\\n  .legf b{font-style:normal}\\n  .leghint{width:100%;font-size:10.5px;color:#8ea6c9;margin-top:2px}\\n  .search{width:100%;margin-top:10px;padding:11px 14px;border-radius:12px;border:0;font-size:16px;background:rgba(255,255,255,.96);color:#152744;font-family:inherit}\\n  .search::placeholder{color:#7c8aa3}\\n  .wrap{padding:12px 8px 44px}\\n  .controls{display:flex;gap:7px;justify-content:center;align-items:center;margin:0 0 11px;flex-wrap:wrap}\\n  .controls .lbl{font-size:12px;color:var(--muted)}\\n  .sortbtn{background:var(--panel);border:1px solid var(--line);color:var(--muted);border-radius:99px;padding:6px 13px;font-size:12.5px;font-weight:700;cursor:pointer;font-family:inherit}\\n  .sortbtn.on{background:#12294a;color:#fff;border-color:#12294a}\\n  .ag[data-theme=\\\"dark\\\"] .sortbtn.on{background:var(--blue);border-color:var(--blue)}\\n  .board{overflow-x:auto;-webkit-overflow-scrolling:touch;border-radius:14px;background:var(--panel);box-shadow:var(--shadow);padding-bottom:4px}\\n  table{border-collapse:separate;border-spacing:0;width:max-content;min-width:100%}\\n  thead th{position:sticky;top:0;z-index:10;background:var(--panel)}\\n  .corner{position:sticky;left:0;z-index:20;background:var(--panel);text-align:left;padding:11px 12px;font-size:10.5px;color:var(--muted);text-transform:uppercase;letter-spacing:.6px;min-width:206px;border-bottom:1px solid var(--line)}\\n  .dh{width:41px;font-size:9.5px;color:var(--muted);font-weight:700;text-align:center;padding:9px 0 7px;border-bottom:1px solid var(--line)}\\n  .dh b{display:block;font-size:12.5px;color:var(--ink);font-weight:800}\\n  .name{position:sticky;left:0;z-index:15;background:var(--panel);padding:8px 12px;border-bottom:1px solid var(--line);min-width:206px;max-width:224px;cursor:pointer}\\n  .nrow{display:flex;align-items:center;gap:8px}\\n  .rank{flex:0 0 auto;width:24px;font-weight:800;color:var(--muted);font-size:12.5px;text-align:center}\\n  .gi{flex:0 0 auto;font-size:14px;line-height:1}\\n  .nm-t{flex:1;font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\\n  .name:hover .nm-t{color:var(--blue)}\\n  .badges{flex:0 0 auto;display:flex;gap:5px}\\n  .sc,.st{font-size:11px;font-weight:800;padding:2px 7px;border-radius:99px;white-space:nowrap}\\n  .sc{background:color-mix(in srgb,var(--gold) 20%,transparent);color:var(--gold)}\\n  .st{background:color-mix(in srgb,var(--brave) 16%,transparent);color:var(--brave)}\\n  tr:nth-child(even) .name,tr:nth-child(even) td.cell{background:color-mix(in srgb,var(--panel) 94%,var(--ink))}\\n  tr.mine .name,tr.mine td.cell{background:color-mix(in srgb,var(--blue) 11%,var(--panel))!important}\\n  tr.mine .nm-t{color:var(--blue);font-weight:800}\\n  td.cell{border-bottom:1px solid var(--line);text-align:center}\\n  .box{width:34px;height:30px;margin:4px auto;border-radius:8px;border:1.6px solid var(--line);background:transparent;cursor:pointer;transition:transform .12s;display:flex;align-items:center;justify-content:center;line-height:1;padding:1px;flex-wrap:wrap;gap:0}\\n  .box:active{transform:scale(.86)}\\n  .box.done{border-color:transparent}\\n  .box .em{font-size:15px}\\n  .box.multi .em{font-size:12px;width:50%;text-align:center}\\n  .box.m3 .em{font-size:10px;width:50%;text-align:center}\\n  .box .plus{font-size:8px;font-weight:800;color:var(--muted)}\\n  .box.pop{animation:pop .4s cubic-bezier(.2,1.4,.4,1)}\\n  @keyframes pop{0%{transform:scale(.5)}60%{transform:scale(1.28)}100%{transform:scale(1)}}\\n  .scrim{position:fixed;inset:0;background:rgba(10,18,32,.55);z-index:60;display:none;align-items:flex-end;justify-content:center}\\n  .scrim.open{display:flex}\\n  .sheet{background:var(--panel);width:100%;max-width:560px;max-height:88vh;overflow-y:auto;border-radius:20px 20px 0 0;padding:16px 15px 26px}\\n  .sheet h2{margin:2px 0 2px;font-size:19px;font-weight:800}\\n  .sheet .psub{color:var(--muted);font-size:13px;margin:0 0 12px}\\n  .sheetbar{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}\\n  .xbtn{background:var(--bg);border:0;width:32px;height:32px;border-radius:9px;font-size:16px;cursor:pointer;color:var(--ink);flex:0 0 auto}\\n  .picktitle{font-size:13px;font-weight:800;color:var(--muted);margin:4px 0 9px;text-transform:uppercase;letter-spacing:.5px}\\n  .gpick{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}\\n  .gbtn{display:flex;align-items:center;gap:9px;border:1.5px solid var(--line);background:var(--panel);border-radius:13px;padding:12px;font-size:14px;font-weight:700;cursor:pointer;font-family:inherit;color:var(--ink);text-align:left}\\n  .gbtn .e{font-size:21px}\\n  .gbtn.sel{border-color:var(--blue);background:color-mix(in srgb,var(--blue) 10%,var(--panel))}\\n  .gbtn .glab{display:flex;flex-direction:column;line-height:1.15}\\n  .gbtn .gcap{font-size:11px;font-weight:600;color:var(--muted);margin-top:2px}\\n  .removebtn{width:100%;margin-top:10px;border:1.4px solid var(--line);background:transparent;color:var(--muted);border-radius:12px;padding:10px;font-size:13px;font-weight:700;cursor:pointer;font-family:inherit}\\n  .mebtn{width:100%;margin:6px 0 4px;border:0;border-radius:12px;padding:12px;font-size:14px;font-weight:800;cursor:pointer;font-family:inherit;background:var(--blue);color:#fff}\\n  .mebtn[disabled]{opacity:.6}\\n  .skoolnote{background:var(--bg);border-radius:11px;padding:9px 12px;font-size:12.5px;color:var(--muted);margin:10px 0 0;line-height:1.4}\\n  canvas.confetti{position:fixed;inset:0;pointer-events:none;z-index:80}\\n  .foot{text-align:center;color:var(--muted);font-size:11px;margin-top:15px}\\n  .toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:#12294a;color:#fff;padding:10px 16px;border-radius:12px;font-size:13px;font-weight:600;z-index:90;opacity:0;transition:opacity .25s;pointer-events:none}\\n  .toast.show{opacity:1}\\n  .box:disabled{opacity:.35;cursor:default}\\n  .dh.today b{color:var(--brave)}\\n  @media (max-width:767px){header{position:static}}\\n  .nm-t{white-space:normal;overflow-wrap:anywhere;line-height:1.2}\\n  .field{width:100%;margin:4px 0 10px;padding:11px 12px;border-radius:12px;border:1.5px solid var(--line);background:var(--bg);color:var(--ink);font:inherit;font-size:16px}\\n  .fl{font-size:13px;font-weight:700}\\n  .closed{max-width:520px;margin:12vh auto;padding:0 20px;text-align:center}\\n\\n:host{display:block;min-width:0;line-height:1.25} .ag{container-type:inline-size}\\nheader{position:static}.mecard .me-change{padding:8px 12px;font-size:13px}\\n.me-change.start{color:#132647;background:#ffcf7a}\\n.board{max-height:58svh;outline-offset:2px}\\n.board .name{cursor:default}.mine .name{cursor:pointer}\\n.box:disabled{opacity:1}.box.future{opacity:.48}\\n.box:not(button){cursor:default}\\n.mine .box:not(.future){border-color:var(--blue)}\\n.mine .box:not(.done,.future){color:var(--blue);font-size:19px}\\nbutton:focus-visible{outline:3px solid #edab40}\\n.dh{min-width:42px}.corner{z-index:21}\\n.mine td{position:sticky;top:44px;z-index:2}\\n.mine .name{z-index:16}\\nthead th.dh{height:44px}\\n.sheet{border:0;color:var(--ink);margin:auto auto 0;max-width:min(560px,100%);max-height:92dvh}\\n.sheet::backdrop{background:#0a12208c;backdrop-filter:blur(2px)}\\n.btnrow{display:flex;gap:6px;align-items:center;flex-wrap:wrap}\\n.me-top{gap:10px;flex-wrap:wrap}.me-name{overflow-wrap:anywhere}\\n.wrap{padding-bottom:16px}.foot{font-size:12px}\\n.legend .legf{min-height:29px}\\n.gbtn{line-height:1.15}.msx b{font-size:23px}.msx{min-width:0}\\n.sc{color:var(--ink)}.st{color:var(--ink)}\\n.gbtn.sel{box-shadow:inset 0 0 0 1px var(--blue)}\\n#head .today{background:color-mix(in srgb,var(--gold) 15%,var(--panel))}\\n.controls button{min-height:34px}.toast{width:max-content;max-width:90%}\\n#current{cursor:pointer;border:0;font:inherit}\\n#current span{font-size:10px}\\n.gbtn .e{flex-shrink:0}\\n@media(max-width:600px){\\n .corner,.name{min-width:137px;max-width:137px;padding:6px}\\n .nrow{display:grid;grid-template-columns:21px auto 1fr;gap:3px}\\n .badges{grid-column:2/-1;gap:3px}.sc,.st{font-size:10px;padding:2px 4px}\\n .nm-t{font-size:12px}.rank{width:21px}\\n .legend{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:thin;padding-bottom:4px}\\n .legf{white-space:nowrap;flex:none;padding:4px;font-size:12px}.leghint{display:none}\\n .sortbtn{padding:6px 10px}.controls{gap:4px}.controls .lbl{display:none}\\n .me-top{margin-bottom:7px}.msx span{font-size:9px}\\n .mecard{padding:8px}.me-stats{gap:5px}.me-name{font-size:13px}\\n .gbtn{padding:8px;font-size:13px;gap:6px;min-height:46px}\\n .me-change{min-height:32px}.mecard .me-change{font-size:12px;padding:6px 8px}\\n .sheet{padding:14px 10px 20px}.sheet h2{font-size:17px}\\n header{padding:12px 10px}.box{height:36px;width:36px}\\n}\\n@media(prefers-reduced-motion:reduce){.box.pop{animation:none}}\\n.box.garden-fit{background:color-mix(in srgb,#e8552f 22%,transparent)}\\n.box.garden-meditate{background:color-mix(in srgb,#16a34a 22%,transparent)}\\n.box.garden-content{background:color-mix(in srgb,#0c6cda 22%,transparent)}\\n.box.garden-art{background:color-mix(in srgb,#a855f7 22%,transparent)}\\n.box.garden-nature{background:color-mix(in srgb,#65a30d 22%,transparent)}\\n.box.garden-read{background:color-mix(in srgb,#8b5e3c 22%,transparent)}\\n.box.garden-biz{background:color-mix(in srgb,#0f766e 22%,transparent)}\\n.box.garden-cook{background:color-mix(in srgb,#d97706 22%,transparent)}\\n.box.garden-connect{background:color-mix(in srgb,#e11d48 22%,transparent)}\\n.box.garden-breath{background:color-mix(in srgb,#14b8a6 22%,transparent)}\\n.box.garden-courage{background:color-mix(in srgb,#f59e0b 22%,transparent)}\\n.box.garden-relax{background:color-mix(in srgb,#06b6d4 22%,transparent)}\\n.box.garden-wins{background:color-mix(in srgb,#ca8a04 22%,transparent)}\\n.box.garden-any{background:color-mix(in srgb,#ec4899 22%,transparent)}\\n.msx:last-child{cursor:pointer}\\n\\n.toast:empty{display:none}.box.m3 .em{width:46%}.box.m3:has(.plus) .em{width:35%}.mine .name:hover .nm-t{text-decoration:underline}\\n\\n.ag[data-theme=dark] .search{background:#172b43;color:#e4edf5;border:1px solid #334963}\\n.ag[data-theme=dark] .search::placeholder{color:#a9bed5}\\n.ag[data-theme=dark] .sortbtn.on,.ag[data-theme=dark] .mebtn{color:#071c33;background:#82bafa}\\n\\n.brand h1,.brand .sub,.me-name{line-height:1.35}\\n#more:not([hidden]){display:block;margin:12px auto}\\n.search{font-size:16px}\\n\\n.mecard .row-privacy{margin-top:10px;width:100%;padding:10px 14px;border-radius:10px;background:#123f3b;color:#bbf6dc}\\n.mecard .row-privacy[aria-pressed=true]{background:#fae3b9;color:#483319}\\n\\n.box.garden-meditation{background:color-mix(in srgb,#16a34a 22%,transparent)}\\n.box.garden-yoga{background:color-mix(in srgb,#14b8a6 22%,transparent)}\\n\\n@media(max-width:600px){\\n .ag{font-family:-apple-system,BlinkMacSystemFont,\\\"Segoe UI\\\",sans-serif}\\n .brand h1{font-size:19px;letter-spacing:-.4px}\\n .brand .sub{font-size:12px;line-height:1.4}\\n .brand .theme-btn,.xbtn{min-width:42px;min-height:42px}\\n .me-top .btnrow{width:100%;display:grid;grid-template-columns:minmax(80px,1fr) minmax(128px,1.65fr)}\\n .me-top .me-name{font-size:15px;display:flex;align-items:center;justify-content:space-between;width:100%}\\n .mecard .me-change,.controls button,.legf{min-height:42px;font-size:13px}\\n .controls button{min-width:40px}\\n .legend{margin-top:4px;scrollbar-width:none}\\n .legend .legf{min-height:42px}\\n .search{margin-top:3px}\\n .dh{min-width:46px}\\n .box{width:42px;height:42px}\\n .sheet{max-height:94dvh;overscroll-behavior:contain;padding-bottom:max(14px,env(safe-area-inset-bottom))}\\n .sheet .gpick{grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}\\n .sheet .gbtn{min-width:0;overflow-wrap:anywhere;padding:7px 8px}\\n .sheet .mebtn{position:sticky;bottom:0;min-height:48px;box-shadow:0 5px 0 6px var(--panel);font-size:16px}\\n .sheet .removebtn{min-height:44px}\\n .ag:has(.sheet[open]) .board{overscroll-behavior:none}\\n .toast{bottom:max(22px,env(safe-area-inset-bottom))}\\n}\\n@media(max-width:365px){\\n .name,.corner{min-width:118px;max-width:118px}\\n .sheet .gbtn{font-size:12px;padding:6px}\\n .sheet .gbtn .e{font-size:18px}\\n .me-stats .msx span{font-size:8px;letter-spacing:0}\\n .controls button{padding:6px 8px}\\n}\\n\";root.prepend(style)\n const $=id=>root.getElementById(id)\nconst cv=$(\"cfx\"),cx=cv.getContext(\"2d\");let parts=[],raf=0;\nfunction burst(el,col){if(matchMedia(\"(prefers-reduced-motion:reduce)\").matches)return;cv.width=innerWidth;cv.height=innerHeight;const r=el.getBoundingClientRect(),C=[col,\"#ffd089\",\"#fff\",\"#34d17f\"];\n  for(let i=0;i<26;i++){const a=Math.random()*6.28,s=3+Math.random()*6;parts.push({x:r.left+r.width/2,y:r.top+r.height/2,vx:Math.cos(a)*s,vy:Math.sin(a)*s-3,l:1,c:C[i%4],s:4+Math.random()*4})}\n  if(!raf)raf=requestAnimationFrame(tick)}\nfunction tick(){cx.clearRect(0,0,cv.width,cv.height);parts=parts.filter(p=>p.l>0);for(const p of parts){p.vy+=.22;p.x+=p.vx;p.y+=p.vy;p.l-=.02;cx.globalAlpha=Math.max(0,p.l);cx.fillStyle=p.c;cx.fillRect(p.x,p.y,p.s,p.s)}cx.globalAlpha=1;raf=parts.length?requestAnimationFrame(tick):0}\n const {esc,add,pretty}=ctx\n const grid=root.querySelector('.board'),sheet=$('sheet'),wrap=root.querySelector('.ag')\n let limit=50\n let rows=ctx.rows,order='rank',filter='',mode='',selected,when,goal,toastTimer\n const normalize=s=>s.normalize('NFKD').replace(/\\p{M}/gu,'').toLowerCase().trim()\n $('search').placeholder='Find a member\u2026'\n $('search').setAttribute('aria-label','Find a member by Skool name')\n const mine=()=>rows.find(r=>r.self)\n const me=()=>ctx.me()\n const current=()=>ctx.trial?me().day:me().start?1+Math.round((Date.parse(me().today)-Date.parse(me().start))/86400000):0\n const symbol=k=>GMAP[k==='relationship'?'connect':k]||GMAP.any\n const dates=Array.from({length:40},(_,i)=>i+1)\n function notice(v){\n  $('toast').textContent=v;$('toast').classList.add('show')\n  clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').classList.remove('show'),2600)\n }\n $('legend').innerHTML=GARDENS.map(g=>'<button class=\"legf\" data-g=\"'+g.k+'\" aria-pressed=\"false\">'+g.e+' <b>'+g.l+'</b></button>').join('')+'<span class=\"leghint\">Tap an emoji to find members with that main goal</span>'\n $('legend').onclick=e=>{\n   const b=e.target.closest('[data-g]');if(!b)return\n   limit=50;grid.scrollTop=0\n   filter=filter===b.dataset.g?'':b.dataset.g\n   for(const node of root.querySelectorAll('[data-g]')){\n    node.classList.toggle('on',filter===node.dataset.g);node.setAttribute('aria-pressed',filter===node.dataset.g)\n   }\n   paint()\n }\n function box(row,i){\n  const keys=row.cells[i]||[],future=i>current()\n  const cls='box'+(keys.length?' done garden-'+symbol(keys[0]).k:'')+(keys.length>1?' multi':'')+(keys.length>2?' m3':'')+(future&&row.self?' future':'')\n  const inner=keys.slice(0,4).map(k=>'<span class=\"em\">'+symbol(k).e+'</span>').join('')+(keys.length>4?'<span class=\"plus\">+'+(keys.length-4)+'</span>':'')\n  const description=keys.map(k=>symbol(k).l).join(', ')\n  const label='Day '+i+(row.self&&me().start?', '+pretty(add(me().start,i-1)):'')+(description?', '+description:'')\n  const open=row.self&&(ctx.trial||ctx.readOnly||ctx.practice||ctx.boardOnly?!future:!!me().start)\n  return '<td class=\"cell\" title=\"'+esc(label)+'\">'+(open?'<button class=\"'+cls+'\" data-d=\"'+i+'\" aria-label=\"'+esc(label)+(future?', plan this day':'')+'\">'+(inner||(!future?'\uff0b':''))+'</button>':'<span class=\"'+cls+'\">'+inner+'</span>')+'</td>'\n }\n function renderRow(r){\n  const rank=['\ud83e\udd47','\ud83e\udd48','\ud83e\udd49'][r.rank-1]||r.rank||'\u00b7'\n  const badges=r.score?'<span class=\"badges\"><span class=\"sc\">\u2b50'+r.score+'</span><span class=\"st\">\ud83d\udd25'+r.streak+'</span></span>':''\n  return '<tr class=\"'+(r.self?'mine':'')+'\"><td class=\"name\"><div class=\"nrow\"><span class=\"rank\">'+rank+'</span><span class=\"gi\">'+(r.main?symbol(r.main).e:'')+'</span><span class=\"nm-t\">'+esc(r.name)+(r.self?' (you)':'')+'</span>'+badges+'</div></td>'+dates.map(i=>box(r,i)).join('')+'</tr>'\n }\n const privacy=document.createElement('button')\n privacy.className='me-change row-privacy'\n privacy.id='row-privacy'\n if(ctx.toggleVisibility){\n  $('mecard').append(privacy)\n  privacy.onclick=async()=>{\n   const state=ctx.visibility()\n   if(!state.shown&&!confirm(ctx.practice?'Show your row in this private preview? Nothing will be posted.':'Show your name, goal emoji and all saved days to everyone on the board?'))return\n   privacy.disabled=true\n   try{await ctx.toggleVisibility(state);paint()}finally{privacy.disabled=false}\n  }\n }\n function paint(){\n  if(ctx.toggleVisibility){\n   const shared=ctx.visibility().shown\n   privacy.textContent=shared?'Visible to members \u00b7 Hide my row':'Only me \u00b7 Show my row'\n   privacy.setAttribute('aria-pressed',String(shared))\n  }\n  const r=mine(),n=current()\n  $('me-name').textContent=r.name\n  $('me-rank').textContent=r.rank?'#'+r.rank+' of '+rows.length:rows.length+' members'\n  $('me-score').textContent=r.score\n  $('me-streak').textContent=r.streak\n  $('me-top').textContent=r.main?symbol(r.main).e:'\uff0b'\n  $('me-top').title=r.main?symbol(r.main).l:'Choose a main goal'\n  $('play').textContent=ctx.trial?(n?'Day '+n+' \u00b7 Pick emojis':'Starts Jan 1'):!me().start?'Start my 40 days':n>40?'Day 40':n<1?'Starts Jan 1':'Day '+n+' \u00b7 Pick emojis'\n  $('play').disabled=(ctx.trial||!!me().start)&&n<1\n  root.querySelector('.sub').textContent=ctx.practice?'Practice mode \u00b7 Only you see these changes':ctx.visibility&&!ctx.visibility().shown?'Your row is private. Only you can see it.':'Members see your Skool name and emojis.'\n  $('head').innerHTML='<th class=\"corner\">\ud83c\udfc6 Player</th>'+dates.map(i=>'<th class=\"dh'+(i===n?' today':'')+'\">Day<b>'+i+'</b></th>').join('')\n  const q=normalize($('search').value)\n  const others=rows.filter(x=>!x.self&&(!filter||x.main===filter)&&normalize(x.name).includes(q))\n  if(order==='az')others.sort((a,b)=>a.name.localeCompare(b.name))\n  const x=grid.scrollLeft,y=grid.scrollTop\n  $('body').innerHTML=[r,...others.slice(0,limit)].map(renderRow).join('')\n  $('more').hidden=limit>=others.length\n  $('more').textContent='Show more members'\n  $('more').onclick=()=>{limit+=50;paint()}\n  grid.scrollLeft=x;grid.scrollTop=y\n  root.querySelector('.foot').textContent=others.length===0&&(q||filter)?'No other members match. Your own row always stays first.':'Your row stays first. One star per emoji. The flame shows your best streak.'\n }\n function showGoal(){\n  goal=mine().main\n  mode='goal'\n  sheet.innerHTML=bar('My main goal','Pick the one you want to grow the most in these 40 days. Choose an emoji for your main goal.')+tiles(k=>k===goal,'any')+\n    '<button class=\"mebtn\" data-a=\"save\">Save goal</button>'+\n    (me().profile?'<div class=\"skoolnote\">Only you see your plan.<br>'+esc(me().profile.goal||'')+'<br>'+esc(me().actions.find(x=>x.day===me().today)?.text||'')+'</div><button class=\"removebtn\" data-a=\"profile\">Edit my private goal</button><button class=\"removebtn\" data-a=\"plan\">My checklist</button>':'')\n  if(ctx.readOnly){\n   const end=sheet.querySelector('[data-a=save]');end.dataset.a='close';end.textContent='Close preview'\n  }\n  highlight();sheet.showModal()\n }\n function openDay(n){\n  if(ctx.trial){\n   if(n<1||n>current())return\n   when=n\n  }else{\n   if(!me().start)return ctx.join()\n   when=add(me().start,n-1)\n   if(when>me().today)return ctx.readOnly?undefined:ctx.plan(when)\n  }\n  const plans=me().actions.filter(x=>x.day===when)\n  const extra=me().marks.find(x=>x.day===when)\n  selected=new Set([...(extra?.keys||[]),...plans.filter(x=>x.done).map(x=>x.emoji)].map(k=>symbol(k).k))\n  mode='day'\n  sheet.innerHTML=bar('Day '+n,(ctx.trial?'Trial week':pretty(when))+' \u00b7 Tap everything you did. Pick as many as you like.')+tiles(k=>selected.has(k))+\n   (plans.length?'<div class=\"skoolnote\">'+plans.map(p=>symbol(p.emoji).e+' '+esc(p.text)).join('<br>')+'<br>Matching emojis update your checklist. For two actions with the same emoji, check each in your checklist.</div>':'')+\n   '<button class=\"mebtn\" data-a=\"save\">Done</button><button class=\"removebtn\" data-a=\"clear\">Clear Day '+n+'</button>'\n  if(ctx.readOnly){\n   const end=sheet.querySelector('[data-a=save]');end.dataset.a='close';end.textContent='Close preview'\n  }\n  highlight();sheet.showModal()\n }\n function highlight(){\n  for(const b of sheet.querySelectorAll('[data-k]')){\n   const on=mode==='day'?selected.has(b.dataset.k):goal===b.dataset.k\n   b.classList.toggle('sel',on);b.setAttribute('aria-pressed',on)\n   const g=symbol(b.dataset.k)\n   b.innerHTML='<span class=\"e\">'+g.e+'</span>'+g.l+(on?' \u2713':'')\n  }\n  if(mode==='day'&&!ctx.readOnly)sheet.querySelector('[data-a=save]').textContent='Done'+(selected.size?' \u00b7 '+selected.size:'')\n }\n sheet.onclick=e=>{\n  const button=e.target.closest('[data-a]');if(!button)return\n  const {a,k}=button.dataset\n  if(a==='main'){goal=goal===k?'':k;highlight();return}\n  if(a==='pick'){\n   const same=me().actions.filter(p=>p.day===when&&symbol(p.emoji).k===k)\n   if(same.length>1&&same.some(p=>p.done)){sheet.querySelector('.skoolnote').textContent='To change these checkmarks, open Today and select the individual actions.';return}\n   if(selected.has(k))selected.delete(k);else selected.add(k);highlight();return}\n  if(a==='clear'){\n   const tasks=me().actions.filter(p=>p.day===when)\n   selected=new Set(tasks.filter(a=>a.done&&tasks.filter(p=>symbol(p.emoji).k===symbol(a.emoji).k).length>1).map(p=>symbol(p.emoji).k))\n   highlight();return\n  }\n  sheet.close()\n  if(a==='profile')return ctx.profile()\n  if(a==='plan')return ctx.plan(me().today)\n  if(a==='save'){\n   if(ctx.readOnly){notice('Preview only. Nothing was saved.');return}\n   const action=mode==='day'?{op:'mark',day:when,keys:[...selected]}:{op:'garden',code:goal}\n   const old=mine().score\n   ctx.save(action,updated=>{\n    if(!host.isConnected)return\n    rows=updated;paint()\n    if(mine().score>old){\n     const i=ctx.trial?action.day:1+Math.round((Date.parse(action.day)-Date.parse(me().start))/86400000)\n     const b=root.querySelector('.mine [data-d=\"'+i+'\"]')\n     if(b){b.classList.add('pop');burst(b,'#f4b840')}\n    }\n    notice(action.op==='mark'?'Day saved':'Main goal saved')\n   })\n  }\n }\n $('me-change').onclick=showGoal\n $('me-top').parentElement.onclick=showGoal\n $('body').onclick=e=>{\n  const row=e.target.closest('tr.mine');if(!row)return\n  const b=e.target.closest('[data-d]')\n  if(b)openDay(+b.dataset.d);else if(e.target.closest('.name'))showGoal()\n }\n $('play').onclick=()=>openDay(Math.min(current(),40))\n grid.addEventListener('scroll',()=>{\n  if($('more').hidden||grid.scrollTop+grid.clientHeight<grid.scrollHeight-220)return\n  const q=normalize($('search').value)\n  const batch=rows.filter(x=>!x.self&&(!filter||x.main===filter)&&normalize(x.name).includes(q))\n  if(order==='az')batch.sort((a,b)=>a.name.localeCompare(b.name))\n  $('body').insertAdjacentHTML('beforeend',batch.slice(limit,limit+50).map(renderRow).join(''))\n  limit+=50\n  $('more').hidden=limit>=batch.length\n })\n $('search').oninput=()=>{limit=50;grid.scrollTop=0;paint()}\n for(const sort of ['az','rank'])$('sort-'+sort).onclick=()=>{\n  order=sort;for(const o of ['az','rank'])$('sort-'+o).classList.toggle('on',o===order)\n  grid.scrollTop=0;paint()\n }\n for(const dir of ['prev','next'])$(dir).onclick=()=>grid.scrollBy({left:(dir==='prev'?-1:1)*Math.max(42,grid.clientWidth-root.querySelector('.corner').offsetWidth-5),behavior:'smooth'})\n $('theme').onclick=()=>{\n  const t=wrap.dataset.theme||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light')\n  wrap.dataset.theme=t==='dark'?'light':'dark'\n  window.dispatchEvent(new CustomEvent('audacity-theme',{detail:wrap.dataset.theme}))\n }\n wrap.dataset.theme=document.documentElement.dataset.theme\n paint()\n const scrollToday=()=>{const cell=root.querySelector('.today');if(cell)grid.scrollLeft=(current()-2)*cell.offsetWidth}\n\n requestAnimationFrame(scrollToday)\n return {idle:()=>host.isConnected&&!sheet.open,render:updated=>{rows=updated;paint()}}\n}\nlet model,boardControl,expiry,saving=false,refresh\nconst host=el('board')\nconst esc=s=>String(s).replace(/[&<>\"']/g,c=>'&#'+c.charCodeAt(0)+';')\nconst add=(d,n)=>new Date(Date.parse(d)+86400000*n).toISOString().slice(0,10)\nconst pretty=d=>new Date(d).toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'})\nfunction lock(){\n clearInterval(refresh);clearTimeout(expiry)\n host.remove();location.reload()\n}\nasync function updateBoard(change,done){\n if(saving)return\n saving=true\n try{\n  const res=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json','X-Board-Client':'1'},\n   body:JSON.stringify(change?{op:'save',change,version:model.version}:{op:'board'})})\n  if(res.status===401||res.status===403||res.status===503)return lock()\n  if(res.status===409){alert('Your row changed in another tab. Reloading the latest version.');return lock()}\n  if(!res.ok)throw Error()\n  const data=await res.json()\n  if(!host.isConnected)return\n  if(!change&&boardControl&&!boardControl.idle())return\n  model={...data,actions:[]}\n  clearTimeout(expiry);expiry=setTimeout(lock,data.expiresIn)\n  if(!boardControl){\n   document.documentElement.dataset.theme='dark'\n   document.body.classList.add('boardPage')\n   boardControl=mount(host,{rows:data.rows,esc,add,pretty,boardOnly:true,me:()=>model,visibility:()=>({shown:!model.private}),save:updateBoard})\n   refresh=setInterval(()=>{if(!document.hidden)updateBoard()},60000)\n  }else if(done)done(data.rows)\n  else boardControl.render(data.rows)\n  el('note').textContent=''\n }catch{\n  el('note').textContent=change?'Could not confirm that change. Refresh to check your row.':'Could not load the board. Refresh to try again.'\n  if(change)alert(el('note').textContent)\n }finally{saving=false}\n}\ndocument.addEventListener('visibilitychange',()=>{if(boardControl&&!document.hidden)updateBoard()});window.addEventListener('pagehide',()=>{host.remove();clearInterval(refresh)})\nwindow.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})\n"
function page(nonce,ready,issue){return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Audacity · Your challenge board</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{background:radial-gradient(ellipse at top,#124d4c,#081a20 65%);color:#f4f6ed;min-height:100svh;margin:0;display:grid;place-items:center;font:17px/1.48 system-ui;padding:20px}
main{width:min(100%,410px)}small{font-weight:700;letter-spacing:3px;color:#e9c780}h1{font:clamp(27px,8vw,40px)/1.12 Georgia;margin:18px 0}
p{color:#c4d8d5}input,button{display:block;width:100%;padding:15px;border-radius:14px;border:0;font:inherit;margin:10px 0 20px;background:#f5f9f3;color:#102c2a}
button{background:#ffcf7f;font-weight:700;cursor:pointer}button:disabled{opacity:.65}#code{letter-spacing:6px;font-size:26px}footer{font-size:14px;color:#a7c7c2}#note{color:#ffdda3}#restart{color:inherit}
body.boardPage{display:block;padding:0;background:#0c141f}.boardPage main{width:100%;max-width:1600px;margin:auto}.boardPage main>small,.boardPage main>h1,.boardPage footer{display:none}#verified:not([hidden]){display:flex;gap:16px;justify-content:space-between;align-items:center;padding:8px 16px;background:#122736}#verified button{margin:0;width:auto;font-size:14px;padding:9px 16px}#verified span{font-size:14px}#note:empty{display:none}.boardPage #note{padding:8px 16px}#board{display:block;width:100%;min-width:0}
</style><main><small>AUDACITY · 40 DAY CHALLENGE</small><h1>Your challenge board</h1>
<form id="request" hidden><p>Enter the email you use to sign in to Skool.</p><label>Email<input required id="email" type="email" autocomplete="email" maxlength="254"></label><button>Send my code</button></form>
<form id="confirm" hidden><p>If your email matches a current membership, enter the six digit code here within 10 minutes. Check spam too.</p><label>Sign in code<input required id="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code"></label><button>Verify my email</button><a id="restart" href="#">Start again</a></form>
<section id="verified" hidden><span>40 Day Board</span><button id="out">Sign out</button></section>
<p id="note" role="status">${issue?'We could not open the private board. No new code was sent. Reference '+issue+'.':ready?'Checking this browser…':'Email setup is pending. No code has been sent.'}</p><div id="board"></div><footer>Your code opens your own row. Members can see each other’s names and emojis.</footer></main>
<script nonce="${nonce}">
const el=id=>document.getElementById(id)
function screen(id,text=''){for(const name of ['request','confirm','verified'])el(name).hidden=id!==name;el('note').textContent=text}
async function run(op){
 const data={op}
 if(op==='send')data.email=el('email').value
 if(op==='verify')data.code=el('code').value
 document.querySelectorAll('button').forEach(b=>b.disabled=true)
 try{
 const r=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json','X-Board-Client':'1'},body:JSON.stringify(data)})
 const answer=await r.json()
 if(r.status===429)return screen('request','Too many requests. Please try again later.');if(op==='me'&&r.status===401)return screen('request')
 if(op==='me'&&answer.pendingCode)return screen('confirm','Use the latest email, or start again for a new code.')
 if(op==='verify'&&r.status===401)return screen('confirm','That code is incorrect or expired. Use the newest code in this browser.')
 if(!r.ok){
  if(answer.reason==='session')return screen(op==='verify'?'confirm':'request','We couldn’t save this sign in. Your board hasn’t changed. Please try again.')
  if(answer.reason?.startsWith('board-'))return screen('','Your private row needs a check. Your progress is safe. Reference '+answer.reason+'.')
  if(answer.reason==='delivery')return screen('request','Email delivery failed. Please wait one minute before trying again.')
  throw Error()
 }
 if(op==='send'){screen('confirm','Allow one minute before requesting another code.');el('code').focus()}
 else if(op==='logout')lock()
 else if(answer.verified){el('code').value='';screen('verified','Opening your board…');await updateBoard()}
 }catch{el('note').textContent='We couldn’t reach the board. Please try again.'}
 finally{document.querySelectorAll('button').forEach(b=>b.disabled=false)}
}
${client}
el('request').onsubmit=e=>{e.preventDefault();run('send')}
el('confirm').onsubmit=e=>{e.preventDefault();run('verify')}
el('restart').onclick=e=>{e.preventDefault();el('code').value='';screen('request')}
el('out').onclick=()=>run('logout')
if(${ready&&!issue})run('me')
</script></html>`}

