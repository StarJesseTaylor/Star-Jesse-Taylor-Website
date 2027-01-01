// Isolated single owner verification. Never creates or edits any player's row.
import {createHash,createHmac,randomBytes,randomInt,timingSafeEqual} from 'node:crypto'
const sha=v=>createHash('sha256').update(v).digest('hex')
const rand=()=>randomBytes(32).toString('hex')
const ownerMail='860858d46eb03a0b37eb6aad2fea4198a1bcc0440d84b66f6462988cae6e10f6'
const ownerID='1d0878147ac6e0fbb5c7cb47278494cc5302051de3a26e445a958f5644a07a8d'
const ownerMembership='6da49e94e54970e85b74ff467a3e32acbb7c15cad3a1392fb1a999939e070721'
const ownerKey='57ceb05d428642923b10e2269a53cb3778a82a754f8791394224606832b9f4ae'
const storage='auth27:board-owner-pilot'
const cookieName='__Host-audacity-pilot'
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
  res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'nonce-"+nonce+"'; script-src 'nonce-"+nonce+"'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
  res.setHeader('Content-Type','text/html; charset=utf-8')
  let issue=''
  if(ready){
   try{await owner()}catch(e){issue=e.message.startsWith('board-')?e.message:'board-connection'}
  }
  return res.status(200).send(page(nonce,ready,issue))
 }
 if(req.method!=='POST'||!roots.includes(req.headers.origin)||req.headers.origin!=='https://'+req.headers.host||
     !/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')||req.headers['x-board-test']!=='1')return reply(403,{})
 if(!ready)return reply(503,{pending:true})
 const fields=req.body||{}
 const op=fields.op
 if(!['send','verify','me','logout'].includes(op)||JSON.stringify(fields).length>512)return reply(400,{})
 const device=(req.headers.cookie||'').split(/;\s*/).find(s=>s.startsWith(cookieName+'='))?.split('=')[1]
 const bind=(d,age)=>res.setHeader('Set-Cookie',cookieName+'='+d+'; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age='+age)
 const tag=v=>createHmac('sha256',key).update('audacity:board-pilot:v1:'+v).digest('hex')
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
 async function put(old,next){
  const data={days:{...next,version:rand()},updated_at:new Date(Math.max(Date.now(),old?.stamp?Date.parse(old.stamp)+1:0)).toISOString()}
  const result=old?await rest({member_name:'eq.'+storage,updated_at:'eq.'+old.stamp,select:'member_name'},'PATCH',data):
    await rest({select:'member_name'},'POST',{...data,member_name:storage,pin_hash:null})
  return result.length===1
 }
 async function owner(){
  const rows=await rest({member_name:'like.jan27.*',select:'member_name,days->>id,days->>off',limit:1000})
  const found=rows.filter(r=>sha(r.id||'')===ownerID||sha(r.member_name)===ownerKey)
  if(found.length!==1||rows.length>=1000)throw Error('board-match')
  const row=found[0]
  if(row.off==='true'||row.off===true)throw Error('board-inactive')
  const stable=sha(row.id||'')
  if(stable!==ownerID&&!(sha(row.member_name)===ownerKey&&stable===ownerMembership))throw Error('board-identity')
  return {verified:true,private:true}
 }
 try{
  const mail=typeof fields.email==='string'?fields.email.trim().toLowerCase():''
  if(op==='send'&&sha(mail)!==ownerMail)return accepted()
  if(op!=='send'&&!/^[a-f0-9]{64}$/.test(device||''))return denied()
  const saved=(await rest({member_name:'eq.'+storage,select:'days,updated_at'}))[0]
  const old=saved?.days
  if(old)Object.defineProperty(old,'stamp',{value:saved.updated_at})
  if(op==='me'&&old?.pending?.browser===tag(device)&&old.pending.expires>now)return reply(200,{pendingCode:true})
  const sends=(old?.sends||[]).filter(t=>t>now-3600000)
  if(op==='send'){
   if(sends.length>=5||sends.some(t=>t>now-60000))return accepted()
   const id=rand(),code=String(randomInt(1000000)).padStart(6,'0')
   const next={sends:[...sends,now],pending:{browser:tag(id),code:tag(id+':'+code),expires:now+600000,left:5}}
   if(old?.session?.expires>now)next.session=old.session
   if(!await put(old,next))return accepted()
   const r=await fetch(mailURL,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{Accept:'application/json','Content-Type':'application/json','X-Postmark-Server-Token':token},
    body:JSON.stringify({From:'Audacity <signin@login.starjessetaylor.com>',To:mail,Subject:'Your Audacity sign in code',
     TextBody:'Your Audacity challenge board code is '+code+'.\n\nEnter it in the browser where you requested it. It works once for 10 minutes. Never share your code. If you did not request it, ignore this email.',
     MessageStream:'outbound',TrackOpens:false,TrackLinks:'None'})})
   if(!r.ok)throw Error('mail')
   const ack=await r.json()
   if(ack.ErrorCode!==0||!ack.MessageID)throw Error('mail')
   bind(id,600)
   return accepted()
  }
  if(op==='verify'){
   const p=old?.pending
   if(!p||p.browser!==tag(device)||p.expires<=now||p.left<1)return denied()
   const ok=typeof fields.code==='string'&&/^\d{6}$/.test(fields.code)&&timingSafeEqual(Buffer.from(p.code),Buffer.from(tag(device+':'+fields.code)))
   if(!ok){
    await put(old,{...old,pending:p.left>1?{...p,left:p.left-1}:null})
    return denied()
   }
   const result=await owner(),sid=rand()
   if(!await put(old,{sends,session:{browser:tag(sid),expires:now+900000}}))return denied()
   bind(sid,900)
   return reply(200,result)
  }
  if(!old?.session||old.session.browser!==tag(device)||old.session.expires<=now)return denied()
  if(op==='logout'){
   if(!await put(old,{...old,session:null}))return denied()
   bind('',0)
   return reply(200,{out:true})
  }
  return reply(200,await owner())
 }catch(e){
  return reply(503,{unavailable:true,reason:e.message.startsWith('board-')?e.message:e.message==='storage'?'session':op==='send'?'delivery':'connection'})
 }
}
function page(nonce,ready,issue){return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Audacity · Your challenge board</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{background:radial-gradient(ellipse at top,#124d4c,#081a20 65%);color:#f4f6ed;min-height:100svh;margin:0;display:grid;place-items:center;font:17px/1.48 system-ui;padding:20px}
main{width:min(100%,410px)}small{font-weight:700;letter-spacing:3px;color:#e9c780}h1{font:clamp(27px,8vw,40px)/1.12 Georgia;margin:18px 0}
p{color:#c4d8d5}input,button{display:block;width:100%;padding:15px;border-radius:14px;border:0;font:inherit;margin:10px 0 20px;background:#f5f9f3;color:#102c2a}
button{background:#ffcf7f;font-weight:700;cursor:pointer}button:disabled{opacity:.65}#code{letter-spacing:6px;font-size:26px}footer{font-size:14px;color:#a7c7c2}#note{color:#ffdda3}
</style><main><small>AUDACITY · 40 DAY CHALLENGE</small><h1>Your challenge board</h1>
<form id="request" hidden><p>Private sign in test for Star</p><label>Email<input required id="email" type="email" autocomplete="email" maxlength="254"></label><button>Send my code</button></form>
<form id="confirm" hidden><p>Check your email. Enter your six digit code here within 10 minutes.</p><label>Sign in code<input required id="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code"></label><button>Verify my email</button><a style="color:inherit" id="restart" href="#">Start again</a></form>
<section id="verified" hidden><h2>Welcome, Star</h2><p>Email verified. We found your private row. Your progress is unchanged.</p><button id="out">Sign out</button></section>
<p id="note" role="status">${issue?'We could not open the private board. No new code was sent. Reference '+issue+'.':ready?'Checking this browser…':'Email setup is pending. No code has been sent.'}</p><footer>Owner test only · No member access</footer></main>
<script nonce="${nonce}">
const el=id=>document.getElementById(id)
function screen(id,text=''){for(const name of ['request','confirm','verified'])el(name).hidden=id!==name;el('note').textContent=text}
async function run(op){
 const data={op}
 if(op==='send')data.email=el('email').value
 if(op==='verify')data.code=el('code').value
 document.querySelectorAll('button').forEach(b=>b.disabled=true)
 try{
 const r=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json','X-Board-Test':'1'},body:JSON.stringify(data)})
 const answer=await r.json()
 if(op==='me'&&r.status===401)return screen('request')
 if(op==='me'&&answer.pendingCode)return screen('confirm','Use the latest email, or start again for a new code.')
 if(op==='verify'&&r.status===401)return screen('confirm','That code is incorrect or expired. Use the newest code in this browser.')
 if(!r.ok){
  if(answer.reason==='session')return screen(op==='verify'?'confirm':'request','We couldn’t save this sign in. Your board hasn’t changed. Please try again.')
  if(answer.reason?.startsWith('board-'))return screen('','Your private row needs a check. Your progress is safe. Reference '+answer.reason+'.')
  if(answer.reason==='delivery')return screen('request','Email delivery failed. Please wait one minute before trying again.')
  throw Error()
 }
 if(op==='send'){screen('confirm','Allow one minute before requesting another code.');el('code').focus()}
 else if(op==='logout')location.reload()
 else if(answer.verified){el('code').value='';screen('verified')}
 }catch{el('note').textContent='The test is unavailable right now. Please try again later.'}
 finally{document.querySelectorAll('button').forEach(b=>b.disabled=false)}
}
el('request').onsubmit=e=>{e.preventDefault();run('send')}
el('confirm').onsubmit=e=>{e.preventDefault();run('verify')}
el('restart').onclick=e=>{e.preventDefault();el('code').value='';screen('request')}
el('out').onclick=()=>run('logout')
if(${ready&&!issue})run('me')
</script></html>`}

