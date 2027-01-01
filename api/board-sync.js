// Signed-in operator only. Accept complete snapshots. Never store an email, send a message or write progress here.
import {createHash,createHmac,timingSafeEqual} from 'node:crypto'
const fingerprint='e5c9d2f610de424b84685df64339b7a49ba92a75c79f9ef8311e25a0cb7efc35'
const digest=s=>createHash('sha256').update(s).digest('hex')
const ownerId='1d0878147ac6e0fbb5c7cb47278494cc5302051de3a26e445a958f5644a07a8d'
const ownerMid='6da49e94e54970e85b74ff467a3e32acbb7c15cad3a1392fb1a999939e070721'
const ownerMail='860858d46eb03a0b37eb6aad2fea4198a1bcc0440d84b66f6462988cae6e10f6'
const slot='auth27:directory'
export default async function handler(req,res){
 const done=(s,data={})=>res.status(s).json(data)
 res.setHeader('Cache-Control','private, no-store')
 const secret=req.headers.authorization?.slice(7)||''
 if(!/^Bearer [a-f0-9]{64}$/.test(req.headers.authorization||'')||!timingSafeEqual(Buffer.from(digest(secret)),Buffer.from(fingerprint)))return done(404)
 const key=process.env.SUPABASE_SERVICE_ROLE_KEY,db=process.env.SUPABASE_URL||process.env.NEXT_PUBLIC_SUPABASE_URL
 const tag=(kind,v)=>createHmac('sha256',key).update('audacity:end:v1:'+kind+':'+v.toLowerCase()).digest('hex')
 async function query(q,method='GET',data){
  const r=await fetch(db.replace(/\/$/,'')+'/rest/v1/games_progress?'+new URLSearchParams(q),{method,redirect:'error',
   headers:{Authorization:'Bearer '+key,apikey:key,'Content-Type':'application/json',Prefer:'return=representation'},
   body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(6500)})
  if(!r.ok)throw Error('unavailable')
  return r.json()
 }
 try{
  const [old]=await query({member_name:'eq.'+slot,select:'days,updated_at'})
  if(req.method==='GET')return done(200,{at:old?.days.at||null,expires:old?.days.expires||null,count:old?.days.people?.length||0})
  if(req.method!=='POST')return done(405)
  const {at,people,total,community,preview}=req.body||{},now=Date.now()
  if(community!=='starjessetaylor'||!Number.isSafeInteger(at)||at>now+30000||at<now-900000||!Array.isArray(people)||
     !Number.isInteger(total)||total<500||total>2000||total<people.length||people.length<total-15||
     old&&old.days.people.length-people.length>30)return done(422,{error:'snapshot'})
  const directory=[],used=new Set()
  let owners=0,trial=0
  for(const {id,mid,email,slug,name,joined,tier} of people){
   if(![id,mid].every(x=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x))||typeof email!=='string'||email!==email.trim().toLowerCase()||
     !/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(email)||email.length>254||typeof slug!=='string'||!slug||slug.length>160||
     typeof name!=='string'||!name.trim()||name.length>180||!['owner','paid','trial'].includes(tier)||!/^\d{4}-\d\d-\d\d$/.test(joined)||
     !(Date.parse(joined)<=now+86400000))return done(422,{error:'identity'})
   if(tier==='owner'){
    if(digest(id)!==ownerId||digest(mid)!==ownerMid||digest(email)!==ownerMail)return done(422,{error:'owner'})
    owners++
   }
   if(tier==='trial')trial++
   const mail=tag('mail',email),member=tag('id',mid),handle=tag('slug',slug)
   const aliases=[tag('id',id),member,mail,handle]
   for(const alias of aliases){if(used.has(alias))return done(422,{error:'collision'});used.add(alias)}
   directory.push({id,member,mail,aliases,name:name.trim(),tier,joined})
  }
  if(owners!==1)return done(422,{error:'owner-count'})
  const season=await query({member_name:'like.jan27:*',select:'member_name,days->>id,days->>off,days->emo',limit:1000})
  if(season.length>=1000)return done(409,{error:'season-limit'})
  const valid=new Map(people.flatMap(p=>[[p.id,p.id],[p.mid,p.id]]))
  const ids=season.map(r=>r.id).filter(Boolean)
  if(new Set(ids.map(x=>valid.get(x)||x)).size!==ids.length)return done(409,{error:'duplicate-existing-ids'})
  const stats={count:directory.length,trial,paid:directory.length-owners-trial,owners,existing:season.length,
   matched:ids.filter(id=>valid.has(id)).length,missingID:season.filter(r=>!r.id).length,
   missingWithMarks:season.filter(r=>!r.id&&Object.keys(r.emo||{}).length).length,
   missingFresh:people.filter(x=>!ids.includes(x.id)&&!ids.includes(x.mid)).length,unmatched:ids.filter(id=>!valid.has(id)).length}
  if(stats.matched<directory.length*0.8)return done(409,{error:'identity-mismatch',stats})
  if(preview===true)return done(200,{preview:true,...stats})
  if(old&&old.days.at>=at)return done(409,{error:'out-of-order'})
  const expires=at+86400000
  const data={days:{at,expires,people:directory},updated_at:new Date().toISOString()}
  const saved=old?await query({member_name:'eq.'+slot,updated_at:'eq.'+old.updated_at,select:'member_name'},'PATCH',data):
    await query({select:'member_name'},'POST',{member_name:slot,pin_hash:null,...data})
  if(saved.length!==1)return done(409)
  return done(200,{saved:true,at,expires,...stats})
 }catch{return done(503,{error:'storage'})}
}
