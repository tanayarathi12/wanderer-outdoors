// Production payment links. No secrets in source; no service-role key required.
// The endpoint fails closed until explicitly configured and activated.
import {quote, verifiedPayment, verifyHmac} from './razorpay-test.js';
const HOST='www.wandereroutdoors.in', ORIGIN='https://'+HOST;
const PROJECT='https://dyrjpvthbrggzntbperd.supabase.co';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, HEX=/^[a-f0-9]{64}$/i;
const LINK=/^plink_[A-Za-z0-9]{8,40}$/, PAY=/^pay_[A-Za-z0-9]{8,40}$/;
class Err extends Error{constructor(status,message){super(message);this.status=status;}}
const fail=(s,m)=>{throw new Err(s,m);};
const headers={'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
const json=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{...headers,'content-type':'application/json; charset=utf-8'}});
const key=env=>String(env.WO_RZP_LIVE_KEY_ID||'').trim();
function configured(env){return /^rzp_live_[A-Za-z0-9_-]{1,128}$/.test(key(env))&&!!env.WO_RZP_LIVE_KEY_SECRET&&!!env.WO_RZP_LIVE_WEBHOOK_SECRET&&/^[a-f0-9]{96}$/.test(env.WO_LIVE_LEDGER_TOKEN||'')&&!!env.WO_LIVE_SUPABASE_ANON_KEY;}
const hash=async s=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),b=>b.toString(16).padStart(2,'0')).join('');
async function request(url,opts={}){const res=await fetch(url,{...opts,redirect:'error',signal:AbortSignal.timeout(15000)});if(!res.ok)fail(502,'Payment or booking service unavailable.');return res.json();}
const rpc=(env,action,data={})=>request(PROJECT+'/rest/v1/rpc/wo_razorpay_capacity_rpc',{method:'POST',headers:{apikey:env.WO_LIVE_SUPABASE_ANON_KEY,authorization:'Bearer '+env.WO_LIVE_SUPABASE_ANON_KEY,'content-type':'application/json'},body:JSON.stringify({p_token:env.WO_LIVE_LEDGER_TOKEN,p_action:action,p_data:data})});
const rp=(env,path,method='GET',data)=>request('https://api.razorpay.com/v1/'+path,{method,headers:{authorization:'Basic '+btoa(key(env)+':'+env.WO_RZP_LIVE_KEY_SECRET),'content-type':'application/json'},...(data?{body:JSON.stringify(data)}:{})});
function safeUrl(raw){try{const u=new URL(raw);return u.protocol==='https:'&&u.hostname==='rzp.io'&&!u.username&&!u.password?u.href:null;}catch{return null;}}
const clean=(v,max)=>typeof v==='string'?v.replace(/[\r\n|]/g,' ').trim().slice(0,max):'';
const nowIndia=()=>Number(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).filter(p=>['year','month','day'].includes(p.type)).sort((a,b)=>['year','month','day'].indexOf(a.type)-['year','month','day'].indexOf(b.type)).map(p=>p.value).join(''));
  function woDepartureDate(label){
    const months=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    const month=m=>months.indexOf(String(m).slice(0,3).toLowerCase())+1;
    const key=(y,m,d)=>{y=Number(y);m=Number(m);d=Number(d);const dt=new Date(Date.UTC(y,m-1,d));return y>=2000&&y<=2099&&dt.getUTCFullYear()===y&&dt.getUTCMonth()===m-1&&dt.getUTCDate()===d?y*10000+m*100+d:null;};
    const t=String(label||'').replace(/\([^)]*\)/g,'').replace(/^\s*batch\s*\d+\s*[:.-]\s*/i,'').replace(/(\d)(?:st|nd|rd|th)\b/gi,'$1').replace(/[–—]/g,'-').replace(/\bto\b/gi,'-').replace(/\s+/g,' ').trim();
    let m,start,end;
    if((m=t.match(/^(20\d{2})-(\d{2})-(\d{2})$/))){start=key(m[1],m[2],m[3]);end=start;}
    else if((m=t.match(/^(\d{1,2})[/.](\d{1,2})[/.](20\d{2})$/))){start=key(m[3],m[2],m[1]);end=start;}
    else if((m=t.match(/^(\d{1,2})\s*(?:([a-z]{3,9})(?:\s+(20\d{2}))?)?\s*[-&]\s*(\d{1,2})\s+([a-z]{3,9})\.?[,]?\s+(20\d{2})$/i))){
      const em=month(m[5]),sm=m[2]?month(m[2]):em,ey=Number(m[6]),sy=m[3]?Number(m[3]):ey-(sm>em?1:0);
      start=key(sy,sm,m[1]);end=key(ey,em,m[4]);
    }else if((m=t.match(/^(\d{1,2})\s+([a-z]{3,9})\.?[,]?\s+(20\d{2})$/i))){start=key(m[3],month(m[2]),m[1]);end=start;}
    else if((m=t.match(/^([a-z]{3,9})\s+(\d{1,2})(?:\s*-\s*(\d{1,2}))?,?\s+(20\d{2})$/i))){start=key(m[4],month(m[1]),m[2]);end=key(m[4],month(m[1]),m[3]||m[2]);}
    return start&&end&&start<=end?{start,end}:null;
  }
  function woDepartureLabels(item){
    const batches=Array.isArray(item.batches)?item.batches:typeof item.batches==='string'?item.batches.split(/\n|;|,(?=\s*\d)/):[];
    const clean=list=>list.map(v=>String(v||'').trim()).filter(Boolean);
    const listed=clean(batches);
    return listed.length?listed:clean(String(item.dates||'').split(/\n|;|,(?=\s*\d)/));
  }
function category(s){return clean(s.bookType||({treks:'Trek',winter:'Winter Camp',summer:'Summer Camp',tours:'Tour',outings:'Outing',corporate:'Corporate Event'}[s.key])||s.kicker||'Adventure',100);}
function options(item){return ['full','advance'].flatMap(plan=>{try{const q=quote(item,1,plan);return q.due_paise>=100?[q]:[];}catch{return [];}});}
export function catalogue(content,today=nowIndia()){
 const sections=[...(Array.isArray(content?.sections)?content.sections:[]),...(Array.isArray(content?.extraSections)?content.extraSections:[])];
 const all=sections.filter(s=>s&&s.hidden!==true).flatMap(s=>(Array.isArray(s.items)?s.items:[]).filter(i=>i&&typeof i.id==='string'&&i.id.length<=200&&i.name&&i.hidden!==true&&i.visibility?.booking!==false).map(i=>({item:i,kind:category(s)})));
 return all.filter(x=>all.filter(y=>y.item.id===x.item.id).length===1).map(x=>({...x,plans:options(x.item),batches:woDepartureLabels(x.item).map(label=>({label,dates:woDepartureDate(label)})).filter(b=>b.dates&&b.dates.start>=today)})).filter(x=>x.plans.length&&x.batches.length);
}
async function published(env){const rows=await request(PROJECT+'/rest/v1/site_content?select=data&id=eq.main&limit=1',{headers:{apikey:env.WO_LIVE_SUPABASE_ANON_KEY,authorization:'Bearer '+env.WO_LIVE_SUPABASE_ANON_KEY}});if(!rows?.[0]?.data)fail(503,'Published trips unavailable.');return catalogue(rows[0].data);}
const dateISO=d=>{const v=String(d);return v.slice(0,4)+'-'+v.slice(4,6)+'-'+v.slice(6);};
function publicRow(r){return r?{seat_managed:r.seat_managed===true,seat_confirmed:r.seat_confirmed===true,ref:r.ref,booking_ref:r.booking_ref,plan:r.plan,participants:r.participants,total_paise:r.total_paise,due_paise:r.due_paise,captured_paise:r.captured_paise,refunded_paise:r.refunded_paise,status:r.status,checkout_url:r.status==='pending'?safeUrl(r.checkout_url):null}:null;}
async function limited(req,max=65536){const reader=req.body?.getReader();if(!reader)fail(400,'Missing request body.');let n=0;const chunks=[];try{while(true){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>max){await reader.cancel();fail(413,'Request too large.');}chunks.push(value);}}finally{reader.releaseLock();}const raw=new Uint8Array(n);let off=0;for(const c of chunks){raw.set(c,off);off+=c.length;}return raw;}
function validate(b){
 if(!UUID.test(b.ref||'')||!HEX.test(b.access||'')||typeof b.trip_id!=='string'||b.trip_id.length>200||typeof b.batch!=='string'||b.batch.length>200)fail(400,'Invalid booking reference or selection.');
 const name=clean(b.name,120),age=Number(b.age),email=clean(b.email,200),phone=String(b.phone||'').replace(/\D/g,''),notes=clean(b.notes,1000);
 if(name.length<2||!Number.isInteger(age)||age<1||age>120||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||phone.length<10||phone.length>15||b.guardian!==true)fail(400,'Complete the booking and adult/guardian confirmation.');
 return {name,age:String(age),email,phone,notes};
}
async function create(env,req,b){
 const contact=validate(b),access_hash=await hash(b.access);
 // Check for existing reference before validating current prices (price snapshot immutable).
 const existing=await rpc(env,'status',{ref:b.ref,access_hash});if(existing)return existing;
 const trip=(await published(env)).find(x=>x.item.id===b.trip_id);
 if(!trip)fail(400,'Online payment is not available for this trip.');
 const batch=trip.batches.find(x=>x.label===b.batch);
 if(!batch)fail(400,'Select a currently published future departure.');
 const q=quote(trip.item,b.participants,b.plan);if(q.due_paise<100)fail(400,'Payment below minimum.');
 if(b.expected_paise!==q.due_paise||b.expected_total!==q.total_paise)fail(409,'Trip price has changed. Reload the booking form before paying.');
 const ip=req.headers.get('CF-Connecting-IP');if(!ip)fail(403,'Booking traffic could not be verified.');
 const date=String(batch.dates.start),row=await rpc(env,'reserve',{...contact,ref:b.ref,access_hash,ip_hash:await hash(env.WO_LIVE_LEDGER_TOKEN+':'+ip),trip_key:clean(trip.item.id,200),trip_kind:trip.kind,trip_title:clean(trip.item.name,200),batch:clean(batch.label,200),travel_date:date.slice(0,4)+'-'+date.slice(4,6)+'-'+date.slice(6),...q});
 if(row?.capacity_error)fail(409,'Not enough seats available for this departure. Choose another batch or contact us.');
 if(!row?.new)return row;
 try{
  const link=await rp(env,'payment_links','POST',{amount:q.due_paise,currency:'INR',accept_partial:false,reference_id:b.ref,description:('Wanderer Outdoors — '+clean(trip.item.name,70)).slice(0,100),notify:{sms:false,email:false},reminder_enable:false,expire_by:Math.floor(Date.now()/1000)+3600,callback_url:ORIGIN+'/api/razorpay-live?return=1',callback_method:'get'});
  if(!LINK.test(link.id||'')||link.reference_id!==b.ref||link.currency!=='INR'||link.amount!==q.due_paise||link.accept_partial!==false||!safeUrl(link.short_url))fail(502,'Unexpected payment link response.');
  return await rpc(env,'attach',{ref:b.ref,link_id:link.id,checkout_url:safeUrl(link.short_url)});
 }catch{try{await rpc(env,'uncertain',{ref:b.ref});}catch{}fail(502,'Payment link could not be confirmed. Do not retry with a new booking; contact Wanderer with your reference.');}
}
async function reconcile(env,row){
 if(!row?.link_id||!LINK.test(row.link_id))return row;
 const link=await rp(env,'payment_links/'+row.link_id);
 if(link.id!==row.link_id||link.reference_id!==row.ref||link.currency!=='INR'||link.amount!==Number(row.due_paise)||link.accept_partial!==false)fail(409,'Payment link mismatch.');
 const ids=[...new Set((Array.isArray(link.payments)?link.payments:[]).map(p=>p?.payment_id).filter(x=>PAY.test(x||'')))];
 if(['paid','partially_refunded','refunded'].includes(row.status)){
  if(!row.payment_id||!ids.includes(row.payment_id))fail(409,'Recorded payment does not match.');
  const p=await rp(env,'payments/'+row.payment_id);
  if(p.id!==row.payment_id||p.amount!==Number(row.due_paise)||p.currency!=='INR'||!Number.isInteger(p.amount_refunded)||p.amount_refunded<Number(row.refunded_paise)||p.amount_refunded>Number(row.due_paise))fail(409,'Refund could not be reconciled.');
  if(p.amount_refunded>Number(row.refunded_paise))return rpc(env,'reconcile',{ref:row.ref,status:p.amount_refunded===Number(row.due_paise)?'refunded':'partially_refunded',payment_id:p.id,refunded_paise:p.amount_refunded});
  return row;
 }
 if(link.status==='paid'){
  const payments=await Promise.all(ids.slice(0,10).map(id=>rp(env,'payments/'+id)));
  const match=payments.filter(p=>verifiedPayment(row,link,p));
  if(match.length!==1)fail(409,'Payment not yet securely verified.');
  return rpc(env,'reconcile',{ref:row.ref,status:'paid',payment_id:match[0].id});
 }
 if(['expired','cancelled'].includes(link.status))return rpc(env,'reconcile',{ref:row.ref,status:link.status});
 return row;
}
async function webhook(env,req){
 const raw=await limited(req);
 if(!await verifyHmac(raw,req.headers.get('x-razorpay-signature'),env.WO_RZP_LIVE_WEBHOOK_SECRET))fail(401,'Invalid webhook signature.');
 let event;try{event=JSON.parse(new TextDecoder().decode(raw));}catch{fail(400,'Invalid webhook.');}
 let row;
 if(['payment_link.paid','payment_link.expired','payment_link.cancelled','payment_link.partially_paid'].includes(event.event)){
  const obj=event.payload?.payment_link?.entity;
  if(!LINK.test(obj?.id||''))fail(400,'Invalid payment link.');
  row=await rpc(env,'by_link',{link_id:obj.id});
  if(!row&&UUID.test(obj.reference_id||'')){
   const waiting=await rpc(env,'get',{ref:obj.reference_id});
   if(waiting)fail(503,'Payment link registration pending.');
  }
 }else if(event.event==='refund.processed'){
  const pid=event.payload?.refund?.entity?.payment_id;
  if(!PAY.test(pid||''))fail(400,'Invalid refund.');
  row=await rpc(env,'by_payment',{payment_id:pid});
 }else return json({ok:true,ignored:true});
 if(row)await reconcile(env,row);
 return json({ok:true});
}
const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function returnPage(row,msg){
 const money=v=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(Number(v)/100);
 const content=row?'<p>Booking reference: <strong>'+escape(row.booking_ref)+'</strong></p><p>Total '+money(row.total_paise)+' · Received '+money(row.captured_paise)+' · Refunded '+money(row.refunded_paise)+' · Remaining '+money(row.total_paise-row.captured_paise+row.refunded_paise)+'</p>':'';
 return new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Wanderer Outdoors — payment status</title><body style="margin:0;background:#f4f1e9;color:#193b2e;font:16px system-ui;display:grid;place-items:center;min-height:100vh"><main style="max-width:520px;padding:28px;background:white;border-radius:16px;margin:16px"><h1>Payment status</h1><p>'+escape(msg)+'</p>'+content+'<p>Keep this reference. Contact Wanderer Outdoors if payment or seat confirmation needs review.</p><a href="'+ORIGIN+'/">Return to website</a></main></body></html>',{headers:{...headers,'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
}
async function callback(env,url){
 const q=url.searchParams,ref=q.get('razorpay_payment_link_reference_id'),link=q.get('razorpay_payment_link_id'),status=q.get('razorpay_payment_link_status'),pid=q.get('razorpay_payment_id'),sig=q.get('razorpay_signature');
 if(!UUID.test(ref||'')||!LINK.test(link||'')||!PAY.test(pid||'')||!['paid','partially_paid'].includes(status))return returnPage(null,'Payment could not be confirmed from this return page. Do not pay again; the server will process verified updates.');
 if(!await verifyHmac(new TextEncoder().encode([link,ref,status,pid].join('|')),sig,env.WO_RZP_LIVE_KEY_SECRET))return returnPage(null,'Unverified payment return. Do not make a duplicate payment.');
 try{const row=await rpc(env,'get',{ref});if(!row||row.link_id!==link)fail(404,'Booking not found.');
 const r=await reconcile(env,row);return returnPage(publicRow(r),r.status==='paid'?(r.seat_confirmed?(r.plan==='advance'?'Advance payment verified — booking confirmed.':'Full payment verified — booking confirmed.'):'Payment verified; seat confirmation requires review.'):'Payment is not yet confirmed. Please check with the team.');
 }catch{return returnPage(null,'Payment verification is still pending. Do not pay again; contact Wanderer Outdoors.');}
}
export async function onRequest({request:req,env}){
 try{
  const url=new URL(req.url);
  if(url.hostname!==HOST)return json({error:'Not available.'},404);
  const active=env.WO_RAZORPAY_LIVE==='enabled'&&configured(env);
  // Stopping new checkout never disables reconciliation of existing live payments.
  if(req.method==='POST'&&url.searchParams.get('webhook')==='1'&&configured(env))return await webhook(env,req);
  if(req.method==='GET'&&url.searchParams.get('return')==='1'&&configured(env))return await callback(env,url);
  if(req.method!=='POST'||req.headers.get('origin')!==ORIGIN||!req.headers.get('content-type')?.toLowerCase().startsWith('application/json'))fail(403,'Invalid request.');
  let b;try{b=JSON.parse(new TextDecoder().decode(await limited(req,8192)));}catch(e){if(e instanceof Err)throw e;fail(400,'Invalid request.');}
  if(!b||typeof b!=='object'||Array.isArray(b))fail(400,'Invalid request.');
  if(b.action==='catalogue'){
   if(!active)return json({enabled:false,items:[]});
   await rpc(env,'health');const trips=await published(env);
   const departures=trips.flatMap(x=>x.batches.map(b=>({id:x.item.id,date:dateISO(b.dates.start)})));
   const capacity=await rpc(env,'availability',{departures});
   const items=trips.map(x=>({id:x.item.id,name:x.item.name,plans:x.plans,batches:x.batches.map(b=>({label:b.label,remaining:capacity.find(c=>c.id===x.item.id&&c.date===dateISO(b.dates.start))?.remaining})).filter(b=>Number.isInteger(b.remaining)&&b.remaining>=0)})).filter(x=>x.batches.length);
   return json({enabled:true,items});
  }
  if(!configured(env))fail(503,'Online payment not configured.');
  if(b.action==='create'){if(!active)fail(503,'Online payments are not accepting new bookings.');return json({record:publicRow(await create(env,req,b))});}
  if(b.action==='status'){
   if(!UUID.test(b.ref||'')||!HEX.test(b.access||''))fail(400,'Invalid reference.');
   const r=await rpc(env,'status',{ref:b.ref,access_hash:await hash(b.access)});if(!r)fail(404,'Booking not found.');
   return json({record:publicRow(await reconcile(env,r))});
  }
  fail(400,'Unknown action.');
 }catch(e){return json({error:e instanceof Err?e.message:'Payment request failed safely.'},e instanceof Err?e.status:503);}
}
