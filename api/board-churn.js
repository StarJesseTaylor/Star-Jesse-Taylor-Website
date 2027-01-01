// Receives only the dedicated Panda end-of-access event. Never sends mail,
// deletes progress or grants membership. No raw request payloads are logged.
import {createHash,createHmac,timingSafeEqual,randomUUID} from 'node:crypto'
const receipt='a8c23901c9f20fa14ddeaa2a67d67bdc642976b5617e69b4c5ebb574a3f68b25'
const monitor='aa1c70fe9416fd5058e0af85a0c6c975f343989a42bd8738a582621429ddd071'
const auth=(v,h)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)&&timingSafeEqual(createHash('sha256').update(v).digest(),Buffer.from(h,'hex'))
const stateName='auth27:churn'
const classify=(body,key)=>{
 const aliases=new Set(),fields=[],events=[],groups=[]
 let test=false
 const add=(kind,v)=>aliases.add(createHmac('sha256',key).update('audacity:end:v1:'+kind+':'+v).digest('hex'))
 function visit(obj,path='',depth=0){
  if(!obj||typeof obj!=='object'||depth>4)return
  for(const [label,x] of Object.entries(obj)){
   if(!/^[a-zA-Z_][a-zA-Z0-9_-]{0,40}$/.test(label))continue
   const prop=label.toLowerCase().replace(/[_-]/g,'')
   const full=path+prop
   if(x&&typeof x==='object'){if(!Array.isArray(x))visit(x,full+'.',depth+1);continue}
   if(fields.length<65)fields.push(full)
   const v=String(x??'').trim().toLowerCase()
   if(!v)continue
   if(['test','istest','sample','issample','testevent','istestevent','isdemo'].includes(prop)&&['true','1'].includes(v))test=true
   if(['name','fullname','membername','username'].includes(prop)&&v==='sample member')test=true
   if(['event','eventkey','eventtype','trigger'].includes(prop))events.push(v)
   if(['communityslug','groupslug','communityname'].includes(prop)||['group.slug','community.slug'].includes(full))groups.push(v)
   if(/^(group|community|actor|owner|admin|referrer|sender|inviter)\./.test(path))continue
   if(/^[0-9a-f]{32}$/.test(v)&&(['userid','skooluserid','memberid','skoolmemberid'].includes(prop)||prop==='id'&&/(^|\.)(member|user)\.$/.test(path)))add('id',v)
   if(['email','memberemail','useremail','emailaddress'].includes(prop)&&/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v))add('mail',v)
   if(['slug','memberslug','userslug','handle','skoolhandle','profileurl','skoolurl','profile'].includes(prop)){
    const slug=v.replace(/^https?:\/\/(www\.)?skool\.com\/@/,'').replace(/^@/,'').split(/[?#/]/)[0]
    if(/^[a-z0-9_.-]{2,120}$/.test(slug))add('slug',slug)
   }
  }
 }
 visit(body)
 if(events.some(v=>!['churn','churned','memberchurn','memberchurned','member_churned','member.churned','member_left','memberleft'].includes(v))||
    groups.some(v=>!['audacity by star taylor','starjessetaylor'].includes(v)))return {type:'unexpected',fields,aliases:[]}
 return {type:test?'sample':aliases.size?'ended':'unresolved',fields,aliases:[...aliases]}
}
export default async function handler(req,res){
 res.setHeader('Cache-Control','private, no-store')
 res.setHeader('X-Robots-Tag','noindex, nofollow')
 const reply=(s,b={})=>res.status(s).json(b)
 const checking=req.method==='GET'&&auth(req.headers.authorization?.slice(7),monitor)
 if(!checking&&(req.method!=='POST'||!auth(req.query?.key,receipt)))return reply(404)
 const key=process.env.SUPABASE_SERVICE_ROLE_KEY,db=process.env.SUPABASE_URL||process.env.NEXT_PUBLIC_SUPABASE_URL
 if(!db||!key)return reply(503)
 async function query(q,method='GET',data){
  const r=await fetch(db.replace(/\/$/,'')+'/rest/v1/games_progress?'+new URLSearchParams(q),{method,redirect:'error',
   headers:{Authorization:'Bearer '+key,apikey:key,'Content-Type':'application/json',Prefer:'return=representation'},
   body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(4500)})
  if(r.status===409&&method==='POST')return []
  if(!r.ok)throw Error()
  return r.json()
 }
 try{
  const b=req.body
  if(!checking&&(!b||typeof b!=='object'||Array.isArray(b)||JSON.stringify(b).length>100000))return reply(400)
  const event=checking?null:classify(b,key)
  for(let i=0;i<4;i++){
   const [old]=await query({member_name:'eq.'+stateName,select:'days,updated_at'})
   const state=old?.days||{version:1,revoked:{},count:0}
   if(checking)return reply(200,{count:state.count,blocked:Object.keys(state.revoked).length,last:state.last||null})
   const at=Date.now()
   if(event.type==='ended')for(const a of event.aliases)state.revoked[a]=at
   state.count++
   state.last={type:event.type,fields:event.fields,matched:event.aliases.length,at}
   const next={days:state,updated_at:new Date(Math.max(at,old?Date.parse(old.updated_at)+1:0)).toISOString()}
   const result=old?await query({member_name:'eq.'+stateName,updated_at:'eq.'+old.updated_at,select:'member_name'},'PATCH',next):
    await query({select:'member_name'},'POST',{member_name:stateName,pin_hash:null,...next})
   if(result.length===1)return reply(['sample','ended'].includes(event.type)?200:422,{accepted:['sample','ended'].includes(event.type)})
  }
  return reply(503)
 }catch{return reply(503)}
}
