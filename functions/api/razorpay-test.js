// Wanderer Outdoors: deliberately test-only backend. No live credentials accepted.
// Never persists customer PII, never writes public.bookings, never issues receipts.
const PREVIEW_HOST = 'wo-preview.wanderer-outdoors.pages.dev';
const PROJECT = 'https://dyrjpvthbrggzntbperd.supabase.co';
const LEDGER_RPC = 'wo_razorpay_sandbox_rpc';
const FIXTURE = {id:'sandbox-demo',name:'Demo adventure (test only)',payment:{pricingMode:'both',fullPrice:'1500',advancePrice:'500'}};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ID = /^(?:plink|pay)_[A-Za-z0-9]{8,40}$/;
const MAX_DUE = 50000000; // ₹5 lakh maximum test transaction
const SELECT = 'ref,trip_id,trip_title,plan,participants,total_paise,due_paise,currency,status,link_id,payment_id,checkout_url,captured_paise,refunded_paise,created_at,updated_at';
class HttpError extends Error { constructor(status,message){super(message);this.status=status;} }
const fail=(status,message)=>{throw new HttpError(status,message);};
function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'}});}
function price(value){
  const s=String(value??'').trim();
  if(!/^\d{1,7}(?:\.\d{1,2})?$/.test(s))return null;
  const [r,p='']=s.split('.');
  const n=Number(r)*100+Number(p.padEnd(2,'0'));
  return Number.isSafeInteger(n)&&n>0?n:null;
}
export function quote(item,count,plan){
  if(!item||item.hidden===true||item.visibility?.booking===false)fail(400,'Trip unavailable.');
  if(typeof count!=='number'||!Number.isInteger(count)||count<1||count>100)fail(400,'Invalid participant count.');
  const p=item.payment||{}, choices=p.pricingMode==='both'?['full','advance']:p.pricingMode==='full'?['full']:p.pricingMode==='advance'?['advance']:[];
  const full=price(p.fullPrice), advance=price(p.advancePrice);
  if(!full||!choices.includes(plan)||(choices.includes('advance')&&(!advance||advance>=full)))fail(400,'This payment option is not configured.');
  const total=full*count,due=(plan==='advance'?advance:full)*count;
  if(!Number.isSafeInteger(total)||due>MAX_DUE||total>MAX_DUE)fail(400,'Amount exceeds sandbox limit.');
  return {total_paise:total,due_paise:due,plan,participants:count,currency:'INR'};
}
function safeUrl(raw){try{const u=new URL(raw);return u.protocol==='https:'&&u.hostname==='rzp.io'&&!u.username&&!u.password?u.href:null;}catch{return null;}}
// Accept harmless copy/paste whitespace; never accept a live key or expose the value.
const testKeyId=env=>String(env.WO_RZP_TEST_KEY_ID||'').trim();
function keyFormatStatus(env){
  const id=testKeyId(env);
  if(!id)return 'missing or empty';
  if(!id.startsWith('rzp_test_'))return 'test prefix is not present';
  if(id==='rzp_test_')return 'key suffix is missing';
  return 'unexpected character in the key ID';
}
function config(env,req){
  if(new URL(req.url).hostname!==PREVIEW_HOST||env.WO_RAZORPAY_SANDBOX!=='enabled')fail(404,'Sandbox not enabled here.');
  const checks={
    WO_TEST_SUPABASE_URL:env.WO_TEST_SUPABASE_URL===PROJECT,
    WO_RZP_TEST_KEY_ID:/^rzp_test_[A-Za-z0-9_-]{1,128}$/.test(testKeyId(env)),
    WO_RZP_TEST_KEY_SECRET:!!env.WO_RZP_TEST_KEY_SECRET,
    WO_RZP_TEST_WEBHOOK_SECRET:!!env.WO_RZP_TEST_WEBHOOK_SECRET,
    WO_TEST_LEDGER_TOKEN:/^[a-f0-9]{96}$/.test(env.WO_TEST_LEDGER_TOKEN||''),
    WO_TEST_ANON_KEY:!!env.WO_TEST_ANON_KEY,
    WO_TESTER_EMAILS:!!env.WO_TESTER_EMAILS
  };
  return Object.keys(checks).filter(k=>!checks[k]);
}
async function getJson(url,opts={}){
  const r=await fetch(url,{...opts,redirect:'error',signal:AbortSignal.timeout(12000)});
  if(!r.ok)fail(502,'Payment or database service unavailable.');
  return await r.json();
}
// No production service-role key: narrowly scoped, token-checked SQL gateway.
const db=(env,query,method='GET',data)=>getJson(PROJECT+'/rest/v1/rpc/'+LEDGER_RPC,{
  method:'POST',headers:{apikey:env.WO_TEST_ANON_KEY,authorization:'Bearer '+env.WO_TEST_ANON_KEY,'content-type':'application/json'},
  body:JSON.stringify({p_token:env.WO_TEST_LEDGER_TOKEN,p_method:method,p_query:Object.fromEntries(new URLSearchParams(query)),p_data:data??null})
});
const eq=(k,v)=>k+'=eq.'+encodeURIComponent(v);
const read=(env,k,v)=>db(env,'select='+SELECT+'&'+eq(k,v)+'&limit=1').then(x=>x[0]);
const update=(env,ref,filters,data)=>db(env,'select='+SELECT+'&'+eq('ref',ref)+'&'+filters,'PATCH',{...data,updated_at:new Date().toISOString()});
async function auth(env,req){
  const token=req.headers.get('authorization')||'';
  if(!/^Bearer [A-Za-z0-9_.-]{30,4096}$/.test(token))fail(401,'Sign in to Control Room first.');
  // Trust only Supabase's verified identity response, not client claims or editable profiles.
  let user;
  try{user=await getJson(PROJECT+'/auth/v1/user',{headers:{apikey:env.WO_TEST_ANON_KEY,authorization:token}});}catch{fail(401,'Sign in again.');}
  const emails=env.WO_TESTER_EMAILS.split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
  if(!user.id||!user.email_confirmed_at||!emails.includes(String(user.email||'').toLowerCase()))fail(403,'This account is not authorized for payment testing.');
  return user.id;
}
async function rp(env,path,method='GET',body){
  return getJson('https://api.razorpay.com/v1/'+path,{method,headers:{authorization:'Basic '+btoa(testKeyId(env)+':'+env.WO_RZP_TEST_KEY_SECRET),'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
}
async function catalogue(env){
  const rows=await getJson(PROJECT+'/rest/v1/site_content?select=data&id=eq.main&limit=1',{headers:{apikey:env.WO_TEST_ANON_KEY,authorization:'Bearer '+env.WO_TEST_ANON_KEY}});
  if(!Array.isArray(rows)||!rows[0]?.data)fail(503,'Published trip catalogue not available.');
  const c=rows[0].data;
  const items=[...(Array.isArray(c.sections)?c.sections:[]),...(Array.isArray(c.extraSections)?c.extraSections:[])].filter(s=>s&&s.hidden!==true).flatMap(s=>Array.isArray(s.items)?s.items:[]).filter(i=>i&&typeof i.id==='string'&&i.name&&i.id!==FIXTURE.id&&i.hidden!==true&&i.visibility?.booking!==false);
  const unique=items.filter(i=>items.filter(j=>j.id===i.id).length===1);
  return [FIXTURE,...unique];
}
function choices(i){
  return ['full','advance'].flatMap(plan=>{try{return [{...quote(i,1,plan)}];}catch{return [];}});
}
async function create(env,tester,body){
  // Ignore any browser-provided amount, status, payment IDs or customer data.
  if(!UUID.test(body.ref||'')||typeof body.trip_id!=='string'||body.trip_id.length>200)fail(400,'Invalid test reference.');
  const existing=await read(env,'ref',body.ref);
  if(existing){ // Same idempotency key may not create another link.
    const own=await db(env,'select='+SELECT+'&'+eq('ref',body.ref)+'&'+eq('tester',tester)+'&limit=1');
    if(!own.length)fail(409,'Reference already used.');
    return own[0];
  }
  const trip=(await catalogue(env)).find(i=>i.id===body.trip_id);
  const q=quote(trip,body.participants,body.plan);
  // Persist immutable price snapshot and idempotency reservation before external call.
  const row={ref:body.ref,tester,trip_id:trip.id,trip_title:((body.flow==='booking'?'Customer booking test — ':'')+String(trip.name)).slice(0,200),...q,status:'creating'};
  await db(env,'select='+SELECT,'POST',row);
  try{
    // Never enable provider partial payments; advance is an explicitly priced separate payment.
    const link=await rp(env,'payment_links','POST',{amount:q.due_paise,currency:'INR',accept_partial:false,reference_id:body.ref,
      description:'TEST ONLY — '+row.trip_title.slice(0,90),notify:{sms:false,email:false},reminder_enable:false,expire_by:Math.floor(Date.now()/1000)+3600,
      callback_url:'https://'+PREVIEW_HOST+(body.flow==='booking'?'/?wo_payment_return=1':'/admin/payment-test.html'),callback_method:'get'});
    if(!/^plink_[A-Za-z0-9]{8,40}$/.test(link.id||'')||link.reference_id!==body.ref||link.currency!=='INR'||link.amount!==q.due_paise||link.accept_partial!==false||!safeUrl(link.short_url))fail(502,'Unexpected payment link response.');
    const saved=await update(env,body.ref,'status=eq.creating',{status:'pending',link_id:link.id,checkout_url:safeUrl(link.short_url)});
    if(saved.length!==1)fail(502,'Could not record test link.');
    return saved[0];
  }catch{
    // Do not auto-retry ambiguous creation: provider may have created a link.
    try{await update(env,body.ref,'status=eq.creating',{status:'creation_uncertain'});}catch{}
    fail(502,'Link creation needs reconciliation. Do not retry with a new reference until checked.');
  }
}
function ids(link){return Array.isArray(link.payments)?link.payments.map(p=>p&&p.payment_id).filter(x=>typeof x==='string'&&/^pay_[A-Za-z0-9]{8,40}$/.test(x)):[];}
export function verifiedPayment(row,link,payment){
  if(!row.link_id||link.id!==row.link_id||link.reference_id!==row.ref||link.currency!=='INR'||link.amount!==Number(row.due_paise)||link.accept_partial!==false||link.status!=='paid'||link.amount_paid!==Number(row.due_paise))return false;
  if(!payment||!ids(link).includes(payment.id)||payment.status!=='captured'||payment.captured!==true||payment.currency!=='INR'||(link.order_id&&payment.order_id!==link.order_id)||payment.amount!==Number(row.due_paise)||payment.amount_refunded!==0||payment.refund_status)return false;
  return !row.payment_id||payment.id===row.payment_id;
}
async function reconcile(env,row){
  if(!row?.link_id||!ID.test(row.link_id))return row;
  const link=await rp(env,'payment_links/'+encodeURIComponent(row.link_id));
  if(link.id!==row.link_id||link.reference_id!==row.ref||link.currency!=='INR'||link.amount!==Number(row.due_paise)||link.accept_partial!==false)fail(409,'Payment link does not match stored booking.');
  // Use a compare-and-set filter to make duplicate/out-of-order webhooks safe.
  if(['paid','partially_refunded','refunded'].includes(row.status)){
    if(!row.payment_id||!ids(link).includes(row.payment_id))fail(409,'Recorded payment is missing from link.');
    const p=await rp(env,'payments/'+encodeURIComponent(row.payment_id));
    const refunded=p.amount_refunded;
    if(p.id!==row.payment_id||p.currency!=='INR'||p.amount!==Number(row.due_paise)||!Number.isInteger(refunded)||refunded<Number(row.refunded_paise)||refunded>Number(row.due_paise))fail(409,'Cannot reconcile payment.');
    if(refunded>Number(row.refunded_paise)){
      await update(env,row.ref,eq('payment_id',row.payment_id)+'&'+eq('refunded_paise',row.refunded_paise),{status:refunded===Number(row.due_paise)?'refunded':'partially_refunded',refunded_paise:refunded});
    }
    return read(env,'ref',row.ref);
  }
  if(link.status==='paid'){
    // Require exactly one matching captured payment; independent API fetch, not callback claims.
    const payments=await Promise.all([...new Set(ids(link))].slice(0,10).map(id=>rp(env,'payments/'+encodeURIComponent(id))));
    const matches=payments.filter(p=>verifiedPayment(row,link,p));
    if(matches.length!==1)fail(409,'Payment not yet securely verified.');
    await update(env,row.ref,'status=in.(pending,expired,cancelled)&payment_id=is.null',{status:'paid',payment_id:matches[0].id,captured_paise:Number(row.due_paise)});
  }else if(['cancelled','expired'].includes(link.status)){
    await update(env,row.ref,'status=eq.pending',{status:link.status});
  }
  return read(env,'ref',row.ref);
}
async function limitedBytes(req,max=65536){
  const reader=req.body?.getReader();
  if(!reader)fail(400,'Missing request body.');
  const chunks=[];let n=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>max){await reader.cancel();fail(413,'Request too large.');}chunks.push(value);}}finally{reader.releaseLock();}
  const raw=new Uint8Array(n);let off=0;for(const c of chunks){raw.set(c,off);off+=c.byteLength;}return raw;
}
export async function verifyHmac(raw,signature,secret){
  if(!/^[a-f0-9]{64}$/i.test(signature||''))return false;
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
  return crypto.subtle.verify('HMAC',key,Uint8Array.from(signature.match(/../g),x=>parseInt(x,16)),raw);
}
async function webhook(env,req){
  const raw=await limitedBytes(req);
  if(!await verifyHmac(raw,req.headers.get('x-razorpay-signature'),env.WO_RZP_TEST_WEBHOOK_SECRET))fail(401,'Invalid webhook signature.');
  let event;try{event=JSON.parse(new TextDecoder().decode(raw));}catch{fail(400,'Invalid webhook.');}
  if(!['payment_link.paid','payment_link.expired','payment_link.cancelled','payment_link.partially_paid'].includes(event.event))return json({ok:true,ignored:true});
  const obj=event.payload?.payment_link?.entity;
  if(!obj||!/^plink_[A-Za-z0-9]{8,40}$/.test(obj.id||''))fail(400,'Invalid link event.');
  const row=await read(env,'link_id',obj.id);
  if(!row){ // Creation could still be in flight; retry our own recognized sandbox references.
    if(UUID.test(obj.reference_id||'')){
      const found=await read(env,'ref',obj.reference_id);
      if(found)fail(503,'Payment link registration pending.');
    }
    return json({ok:true,ignored:true});
  }
  await reconcile(env,row);
  return json({ok:true});
}
export async function onRequest({request,env}){
  try{
    const issues=config(env,request);
    if(issues.length){
      // Diagnostics are names only and only for verified, explicitly authorized testers.
      // Public callers and webhooks never receive configuration details.
      if(request.method==='POST'&&new URL(request.url).searchParams.get('webhook')!=='1'&&
         request.headers.get('origin')==='https://'+PREVIEW_HOST&&
         !issues.includes('WO_TEST_ANON_KEY')&&!issues.includes('WO_TESTER_EMAILS')){
        await auth(env,request);
        fail(503,'Check preview variable(s): '+issues.join(', ')+(issues.includes('WO_RZP_TEST_KEY_ID')?' ('+keyFormatStatus(env)+')':'')+'. No secret values displayed.');
      }
      fail(503,'Sandbox configuration incomplete.');
    }
    if(request.method!=='POST')fail(405,'POST required.');
    if(new URL(request.url).searchParams.get('webhook')==='1')return await webhook(env,request);
    if(request.headers.get('origin')!=='https://'+PREVIEW_HOST)fail(403,'Invalid origin.');
    const tester=await auth(env,request);
    if(!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))fail(415,'JSON required.');
    let b;try{b=JSON.parse(new TextDecoder().decode(await limitedBytes(request,4096)));}catch(e){if(e instanceof HttpError)throw e;fail(400,'Invalid JSON.');}
    if(!b||typeof b!=='object'||Array.isArray(b))fail(400,'Invalid JSON.');
    if(b.action==='catalogue')return json({items:(await catalogue(env)).map(i=>({id:i.id,name:i.name,plans:choices(i)}))});
    if(b.action==='create')return json({record:await create(env,tester,b)});
    if(b.action==='list')return json({records:await db(env,'select='+SELECT+'&'+eq('tester',tester)+'&order=created_at.desc&limit=30')});
    if(b.action==='refresh'){
      if(!UUID.test(b.ref||''))fail(400,'Invalid reference.');
      const rows=await db(env,'select='+SELECT+'&'+eq('tester',tester)+'&'+eq('ref',b.ref)+'&limit=1');
      if(!rows.length)fail(404,'Test record not found.');
      return json({record:await reconcile(env,rows[0])});
    }
    fail(400,'Unknown action.');
  }catch(e){return json({error:e instanceof HttpError?e.message:'Sandbox request failed safely.'},e instanceof HttpError?e.status:503);}
}
