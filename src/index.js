const KUCOIN='https://api.kucoin.com';
const BYBIT='https://api.bybit.com';
const TABDEAL='https://api1.tabdeal.org';
const JSON_HEADERS={"content-type":"application/json; charset=utf-8","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-methods":"GET, POST, OPTIONS","access-control-allow-headers":"content-type"};
const STATE_KEY='scanner:state:stage17', HISTORY_KEY='scanner:price-history:v4', MARKETS_KEY='scanner:multi-usdt-markets:v1';
const SIGNALS_KEY='paper:signals:v1', EXPERIMENT_START_KEY='paper:experiment-start:stage16';
const BASELINES_KEY='scanner:first-price-baselines:v2', COHORT_STREAK_KEY='scanner:cohort-streaks:v3', CANDIDATE_STATE_KEY='scanner:candidate-state:v2';
const BASELINE_TTL_MS=7*86400000, ENTRY_STOP_PCT=-2, SIGNAL_HISTORY_LIMIT=2000, DEPTH_BUDGET=25;
const VOLUME_CHECK_BUDGET=120, VOLUME_5M_SURGE=1.8, VOLUME_15M_SURGE=1.5;
const EXPERIMENT={targetsPct:[3,5,10],drawdownsPct:[2,3],horizonsHours:[1,3,6,12]};
let marketMemory=null,marketMemoryAt=0,marketMemoryMeta=null;
const STABLE=new Set(['USDT','USDC','BUSD','FDUSD','TUSD','DAI','USDE','USDP','PYUSD','USDD','EURC','XAUT','PAXG']);
function out(data,status=200){return new Response(JSON.stringify(data,null,2),{status,headers:JSON_HEADERS});}
function cleanSymbol(v){const s=String(v||'').trim().toUpperCase();if(!/^[A-Z0-9_-]{3,30}$/.test(s))throw new Error('Invalid symbol');return s;}
function canonical(s){s=String(s||'').toUpperCase().replace(/_/g,'-');return s.endsWith('-USDT')?s:(s.endsWith('USDT')?s.slice(0,-4)+'-USDT':s);}
function assetOf(s){return canonical(s).replace(/-USDT$/,'');}
function isAllowedUsdtPair(s){const c=canonical(s);if(!/^[A-Z0-9]+-USDT$/.test(c))return false;const a=assetOf(c);return !!a&&!STABLE.has(a);}
function filterSignals(a){return(Array.isArray(a)?a:[]).filter(x=>isAllowedUsdtPair(x?.symbol));}
function pct(now,old){return old>0?(now/old-1)*100:null;}
async function getJson(url,exchange,timeout=12000){
 const c=new AbortController(),t=setTimeout(()=>c.abort(),timeout);
 try{const r=await fetch(url,{headers:{accept:'application/json'},signal:c.signal});let d={};try{d=await r.json()}catch{}
  if(!r.ok)throw new Error(`${exchange} HTTP ${r.status}`);
  return d;
 }finally{clearTimeout(t);}
}
async function bybit(path){const d=await getJson(BYBIT+path,'Bybit');if(d.retCode!==0)throw new Error(`Bybit ${d.retCode}: ${d.retMsg||'API error'}`);return d.result;}
async function kucoin(path){const d=await getJson(KUCOIN+path,'KuCoin');if(d.code!=='200000')throw new Error(`KuCoin ${d.code||'API error'}: ${d.msg||''}`);return d.data;}
function tabdealRows(payload){
 const root=payload?.data??payload?.result??payload;
 if(Array.isArray(root))return root;
 for(const k of ['symbols','markets','data','list'])if(Array.isArray(root?.[k]))return root[k];
 return [];
}
function tabdealBaseAsset(row){
 const base=String(row?.baseAsset??row?.baseCurrency??row?.base??'').trim().toUpperCase();
 if(base&&/^[A-Z0-9]{2,20}$/.test(base))return base;
 const raw=String(row?.symbol??row?.tabdealSymbol??'').trim().toUpperCase();
 if(raw.includes('_'))return raw.split('_')[0].replace(/[^A-Z0-9]/g,'');
 const quotes=['USDT','USDC','IRT','BTC','ETH','BNB','TRX','TON','DAI'];
 for(const q of quotes)if(raw.endsWith(q)&&raw.length>q.length)return raw.slice(0,-q.length).replace(/[^A-Z0-9]/g,'');
 return '';
}
function tabdealRowActive(row){
 const status=String(row?.status??row?.state??'').toUpperCase();
 if(['HALT','BREAK','END_OF_DAY','CLOSE','CLOSED','DISABLED','INACTIVE','DELISTED'].includes(status))return false;
 if(row?.enableTrading===false||row?.isSpotTradingAllowed===false||row?.active===false) return false;
 return true;
}
async function tabdealAssets(){
 const payload=await getJson(`${TABDEAL}/r/api/v1/exchangeInfo`,'Tabdeal',15000);
 const rows=tabdealRows(payload);
 if(!rows.length)throw new Error('پاسخ فهرست بازارهای تبدیل خالی یا با ساختار ناشناخته است.');
 const assets=new Set();
 for(const row of rows){if(!row||typeof row!=='object'||!tabdealRowActive(row))continue;const asset=tabdealBaseAsset(row);if(asset&&!STABLE.has(asset))assets.add(asset);}
 if(assets.size<50)throw new Error(`فهرست تبدیل ناقص به نظر می‌رسد؛ فقط ${assets.size} دارایی معتبر شناسایی شد. برای جلوگیری از اسکن اشتباه، فیلتر اعمال نشد.`);
 return {assets,rawMarkets:rows.length};
}
async function markets(env,force=false){
 // Stage19: only assets listed on Tabdeal are eligible; intersect them with active
 // USDT spot markets on Bybit and KuCoin. No extra KV writes are used for caching.
 if(!force&&Array.isArray(marketMemory)&&marketMemory.length&&Date.now()-marketMemoryAt<3600000)return marketMemory;
 const jobs=await Promise.allSettled([
  bybit('/v5/market/instruments-info?category=spot&limit=1000'),
  kucoin('/api/v2/symbols'),
  tabdealAssets()
 ]);
 if(jobs[2].status!=='fulfilled')throw new Error(`فهرست بازارهای تبدیل دریافت نشد؛ برای جلوگیری از برگشت به فهرست ۸۵۴تایی، اسکن متوقف شد. جزئیات: ${jobs[2].reason?.message||jobs[2].reason}`);
 const tabdeal=jobs[2].value,exchangeFound=new Set();
 if(jobs[0].status==='fulfilled')for(const x of (jobs[0].value?.list||[]))if(x.status==='Trading'&&x.quoteCoin==='USDT'&&isAllowedUsdtPair(x.symbol))exchangeFound.add(canonical(x.symbol));
 if(jobs[1].status==='fulfilled')for(const x of (jobs[1].value||[]))if(x.quoteCurrency==='USDT'&&x.enableTrading===true&&isAllowedUsdtPair(x.symbol))exchangeFound.add(canonical(x.symbol));
 if(!exchangeFound.size)throw new Error('دریافت فهرست بازارهای فعال USDT از Bybit و KuCoin ناموفق بود.');
 const list=[...exchangeFound].filter(symbol=>tabdeal.assets.has(assetOf(symbol))).sort();
 if(!list.length)throw new Error('اشتراک فهرست تبدیل با بازارهای USDT صرافی‌ها خالی شد؛ اسکن متوقف شد تا فهرست اشتباه استفاده نشود.');
 marketMemory=list;marketMemoryAt=Date.now();
 marketMemoryMeta={tabdealMarkets:tabdeal.rawMarkets,tabdealAssets:tabdeal.assets.size,exchangeUsdtMarkets:exchangeFound.size,eligibleMarkets:list.length,selectionBasis:'دارایی‌های دارای بازار فعال در تبدیل، سپس اشتراک با بازارهای فعال Spot USDT در Bybit و KuCoin.'};
 return list;
}
async function tickerSnapshots(){
 const settled=await Promise.allSettled([
  bybit('/v5/market/tickers?category=spot'),
  kucoin('/api/v1/market/allTickers')
 ]);
 const map=new Map(),health={bybit:false,kucoin:false,errors:{}};
 if(settled[0].status==='fulfilled'){
  health.bybit=true;
  for(const x of (settled[0].value?.list||[])){
   const symbol=canonical(x.symbol),price=Number(x.lastPrice),bid=Number(x.bid1Price),ask=Number(x.ask1Price);
   if(!isAllowedUsdtPair(symbol)||!(price>0))continue;
   map.set(symbol,{symbol,price,bid:bid>0?bid:null,ask:ask>0?ask:null,turnover24h:Number(x.turnover24h)||0,change24h:(Number(x.price24hPcnt)||0)*100,exchange:'Bybit'});
  }
 }else health.errors.bybit=String(settled[0].reason?.message||settled[0].reason);
 if(settled[1].status==='fulfilled'){
  health.kucoin=true;
  for(const x of (settled[1].value?.ticker||[])){
   const symbol=canonical(x.symbol),price=Number(x.last),bid=Number(x.buy),ask=Number(x.sell);
   if(!isAllowedUsdtPair(symbol)||!(price>0))continue;
   const prev=map.get(symbol),candidate={symbol,price,bid:bid>0?bid:null,ask:ask>0?ask:null,turnover24h:Number(x.volValue)||0,change24h:(Number(x.changeRate)||0)*100,exchange:'KuCoin'};
   if(!prev||candidate.turnover24h>prev.turnover24h)map.set(symbol,candidate);
  }
 }else health.errors.kucoin=String(settled[1].reason?.message||settled[1].reason);
 if(!map.size)throw new Error('دریافت تیکر از هر دو صرافی ناموفق بود: '+JSON.stringify(health.errors));
 return {prices:[...map.values()],health};
}
async function volumeSnapshot(symbol,preferred='Bybit'){
 const c=canonical(cleanSymbol(symbol)),bybitSymbol=c.replace('-','');
 const tryBybit=async()=>{
  const d=await bybit(`/v5/market/kline?category=spot&symbol=${encodeURIComponent(bybitSymbol)}&interval=5&limit=16`);
  const raw=(d?.list||[]).map(r=>({t:Number(r[0]),quote:Number(r[6]),base:Number(r[5])})).filter(x=>x.t>0&&x.quote>0).sort((a,b)=>a.t-b.t);
  const rows=raw.filter(x=>x.t<Math.floor(Date.now()/300000)*300000);
  if(rows.length<12)throw new Error('کندل‌های بسته‌شده کافی Bybit دریافت نشد');
  const current=rows[rows.length-1],prev=rows.slice(-7,-1),avg=prev.reduce((a,x)=>a+x.quote,0)/prev.length;
  const last3=rows.slice(-3),prev9=rows.slice(-12,-3);
  const v5=avg>0?current.quote/avg:null;
  const v15prev=prev9.length?prev9.reduce((a,x)=>a+x.quote,0)/3:null;
  const v15= v15prev>0 ? last3.reduce((a,x)=>a+x.quote,0)/v15prev : null;
  return {exchange:'Bybit',volume5mQuote:current.quote,average5mQuote:avg,volume5mRatio:v5,volume15mRatio:v15,volumeSurge:(v5!==null&&v5>=VOLUME_5M_SURGE)||(v15!==null&&v15>=VOLUME_15M_SURGE),candleCount:rows.length};
 };
 const tryKucoin=async()=>{
  const d=await kucoin(`/api/v1/market/candles?type=5min&symbol=${encodeURIComponent(c)}`);
  const raw=(d||[]).map(r=>({t:Number(r[0])*1000,quote:Number(r[6]),base:Number(r[5])})).filter(x=>x.t>0&&x.quote>0).sort((a,b)=>a.t-b.t);
  const rows=raw.filter(x=>x.t<Math.floor(Date.now()/300000)*300000).slice(-12);
  if(rows.length<12)throw new Error('کندل‌های بسته‌شده کافی KuCoin دریافت نشد');
  const current=rows[rows.length-1],prev=rows.slice(-7,-1),avg=prev.reduce((a,x)=>a+x.quote,0)/prev.length;
  const last3=rows.slice(-3),prev9=rows.slice(-12,-3);
  const v5=avg>0?current.quote/avg:null;
  const v15prev=prev9.length?prev9.reduce((a,x)=>a+x.quote,0)/3:null;
  const v15=v15prev>0?last3.reduce((a,x)=>a+x.quote,0)/v15prev:null;
  return {exchange:'KuCoin',volume5mQuote:current.quote,average5mQuote:avg,volume5mRatio:v5,volume15mRatio:v15,volumeSurge:(v5!==null&&v5>=VOLUME_5M_SURGE)||(v15!==null&&v15>=VOLUME_15M_SURGE),candleCount:rows.length};
 };
 const first=preferred==='KuCoin'?tryKucoin:tryBybit,second=preferred==='KuCoin'?tryBybit:tryKucoin;
 try{return await first();}catch(e){try{return await second();}catch(e2){return {error:`${e.message||e}; fallback: ${e2.message||e2}`};}}
}
async function orderBook(symbol,preferred='Bybit',strict=false){
 const c=canonical(cleanSymbol(symbol)),bybitSymbol=c.replace('-','');
 const first=preferred==='KuCoin'?'KuCoin':'Bybit',second=first==='Bybit'?'KuCoin':'Bybit';
 const exchanges=strict?[first]:[first,second];
 for(const ex of exchanges){
  try{
   let bids=[],asks=[];
   if(ex==='Bybit'){
    const d=await bybit(`/v5/market/orderbook?category=spot&symbol=${encodeURIComponent(bybitSymbol)}&limit=50`);
    bids=d?.b||[];asks=d?.a||[];
   }else{
    const d=await kucoin(`/api/v1/market/orderbook/level2_20?symbol=${encodeURIComponent(c)}`);
    bids=d?.bids||[];asks=d?.asks||[];
   }
   const norm=a=>a.slice(0,10).map(v=>({p:Number(v[0]),q:Number(v[1])})).filter(v=>v.p>0&&v.q>0);
   bids=norm(bids);asks=norm(asks);
   if(!bids.length||!asks.length)throw new Error('دفتر سفارش خالی است');
   const bid=bids[0].p,ask=asks[0].p,mid=(bid+ask)/2,spreadPct=mid>0?(ask-bid)/mid*100:null;
   const bn=bids.reduce((s,x)=>s+x.p*x.q,0),an=asks.reduce((s,x)=>s+x.p*x.q,0),imbalance=bn+an>0?(bn-an)/(bn+an):0;
   return {exchange:ex,requestedExchange:first,fallbackUsed:ex!==first,bid,ask,mid,spreadPct:Number(spreadPct.toFixed(5)),imbalance:Number(imbalance.toFixed(5)),bidNotional:Number(bn.toFixed(4)),askNotional:Number(an.toFixed(4)),levels:{bids:bids.length,asks:asks.length}};
  }catch(e){if(strict||ex===exchanges[exchanges.length-1])throw e;}
 }
 throw new Error('دفتر سفارش در دسترس نیست');
}
function nearest(history,target,tol){let best=null,diff=Infinity;for(const p of history){const d=Math.abs(p.t-target);if(d<diff){diff=d;best=p;}}return best&&diff<=tol?best:null;}
function clamp(v,a,b){return Math.max(a,Math.min(b,v));}
function scoreOne(cur,h,now){const windows=[['m5',300000,150000],['m15',900000,240000],['h1',3600000,480000]];const changes={};for(const [k,ms,tol] of windows){const p=nearest(h,now-ms,tol);changes[k]=p?pct(cur.price,p.p):null;}
 const acceleration=changes.m5!==null&&changes.m15!==null?changes.m5-changes.m15/3:null;
 const recent=h.filter(x=>x.t>=now-900000&&x.p>0).map(x=>x.p);const rangePct=recent.length>=3?(Math.max(...recent)-Math.min(...recent))/Math.min(...recent)*100:null;
 const historyReady=changes.m5!==null&&changes.m15!==null,contextReady=changes.h1!==null;
 const notChasing=changes.m15!==null&&changes.h1!==null&&changes.m15<=1.8&&changes.h1<=4;
 const trendOK=changes.h1===null||changes.h1>=-0.8;
 const momentum=historyReady&&changes.m5>=0.03&&changes.m15>=0.08&&acceleration!==null&&acceleration>=0.015&&trendOK;
 const score=Number((clamp((changes.m5??0)*5,-1.2,1.5)+clamp((changes.m15??0)*2,-1,1.5)+clamp((changes.h1??0)*.18,-.8,.8)+clamp((acceleration??0)*8,-.8,1.4)-(notChasing?0:1)-(trendOK?0:.8)).toFixed(3));
 return {...cur,changes,accelerationPctPer5m:acceleration===null?null:Number(acceleration.toFixed(4)),rangePct,score,historyReady,contextReady,notChasing,trendOK,momentum,model:'stage16-dual-exchange-orderbook'};}
function summarizePerformance(signals){const entries=signals.filter(x=>x.signalType==='ENTRY');const r={total:entries.length,active:0,completed:0,exited:0,invalidated:0,expired:0,horizons:{}};for(const x of entries){if(x.status==='ACTIVE')r.active++;if(x.status==='COMPLETED')r.completed++;if(x.status==='EXITED')r.exited++;if(x.status==='INVALIDATED')r.invalidated++;if(x.status==='EXPIRED')r.expired++;}
 for(const h of EXPERIMENT.horizonsHours){const rows=entries.filter(x=>x.outcomes?.[`${h}h`]).map(x=>x.outcomes[`${h}h`]);r.horizons[`${h}h`]={count:rows.length,positive:rows.filter(x=>x.grossPct>0).length,averageGrossPct:rows.length?Number((rows.reduce((s,x)=>s+x.grossPct,0)/rows.length).toFixed(4)):null,evidence:rows.length===0?'داده کافی نیست':rows.length<20?'نمونه محدود':'نمونه در حال شکل‌گیری'};}return r;}
const PUSH_PREFIX = "push:subscription:";
const PUSH_PUBLIC_KEY = "BKWoC-rHi7_lrr0gVpCGWS79zA9eW761jgGsMN6BNrfhjL7obUYfKb4UrDAh2vM2iujOy_vFsFjFvCBc8FqfwJ0";
function b64uBytes(s) { const t=String(s).replace(/-/g,"+").replace(/_/g,"/"); const raw=atob(t+"=".repeat((4-t.length%4)%4)); return Uint8Array.from(raw,c=>c.charCodeAt(0)); }
function b64uText(s) { return b64u(new TextEncoder().encode(s)); }
function b64u(bytes) { let bin=""; for(const b of bytes)bin+=String.fromCharCode(b); return btoa(bin).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,""); }
function concatBytes(...parts) { const n=parts.reduce((a,b)=>a+b.length,0),o=new Uint8Array(n);let p=0;for(const x of parts){o.set(x,p);p+=x.length;}return o; }
async function sha256(data){return new Uint8Array(await crypto.subtle.digest("SHA-256",data));}
async function hkdfExpand(prk,info,length){
  const key=await crypto.subtle.importKey("raw",prk,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  let t=new Uint8Array(0),out=new Uint8Array(0),i=1;
  while(out.length<length){t=new Uint8Array(await crypto.subtle.sign("HMAC",key,concatBytes(t,info,new Uint8Array([i++]))));out=concatBytes(out,t);}
  return out.slice(0,length);
}
async function hkdfExtract(salt,ikm){
  const key=await crypto.subtle.importKey("raw",salt,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC",key,ikm));
}
function uint32be(n){return new Uint8Array([(n>>>24)&255,(n>>>16)&255,(n>>>8)&255,n&255]);}
async function vapidToken(endpoint,env){
  if(!env.PUSH_VAPID_PRIVATE_JWK)throw new Error("PUSH_VAPID_PRIVATE_JWK secret missing");
  const aud=new URL(endpoint).origin,now=Math.floor(Date.now()/1000);
  const head=b64uText(JSON.stringify({typ:"JWT",alg:"ES256"}));
  const body=b64uText(JSON.stringify({aud,exp:now+12*3600,sub:env.PUSH_VAPID_SUBJECT||"https://sweet-dawn-813a.zarem6727.workers.dev"}));
  const input=`${head}.${body}`;
  const key=await crypto.subtle.importKey("jwk",JSON.parse(env.PUSH_VAPID_PRIVATE_JWK),{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
  const sig=new Uint8Array(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key,new TextEncoder().encode(input)));
  return `${input}.${b64u(sig)}`;
}
async function encryptPush(subscription,payload){
  const clientPub=b64uBytes(subscription.keys.p256dh),auth=b64uBytes(subscription.keys.auth);
  const clientKey=await crypto.subtle.importKey("raw",clientPub,{name:"ECDH",namedCurve:"P-256"},false,[]);
  const serverPair=await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},true,["deriveBits"]);
  const serverPub=new Uint8Array(await crypto.subtle.exportKey("raw",serverPair.publicKey));
  const shared=new Uint8Array(await crypto.subtle.deriveBits({name:"ECDH",public:clientKey},serverPair.privateKey,256));
  const keyInfo=concatBytes(new TextEncoder().encode("WebPush: info\0"),clientPub,serverPub);
  const authPrk=await hkdfExtract(auth,shared);
  const ikm=await hkdfExpand(authPrk,keyInfo,32);
  const salt=crypto.getRandomValues(new Uint8Array(16));
  const prk=await hkdfExtract(salt,ikm);
  const cek=await hkdfExpand(prk,new TextEncoder().encode("Content-Encoding: aes128gcm\0"),16);
  const nonce=await hkdfExpand(prk,new TextEncoder().encode("Content-Encoding: nonce\0"),12);
  const plain=concatBytes(new TextEncoder().encode(JSON.stringify(payload)),new Uint8Array([2]));
  const aes=await crypto.subtle.importKey("raw",cek,{name:"AES-GCM"},false,["encrypt"]);
  const cipher=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,tagLength:128},aes,plain));
  return concatBytes(salt,uint32be(4096),new Uint8Array([serverPub.length]),serverPub,cipher);
}
async function sendWebPush(subscription,payload,env){
  const endpoint=String(subscription?.endpoint||"");
  if(!endpoint.startsWith("https://")||!subscription?.keys?.p256dh||!subscription?.keys?.auth)throw new Error("Invalid push subscription");
  const token=await vapidToken(endpoint,env),body=await encryptPush(subscription,payload);
  return fetch(endpoint,{method:"POST",headers:{
    "Authorization":`vapid t=${token}, k=${PUSH_PUBLIC_KEY}`,
    "Content-Encoding":"aes128gcm","Content-Type":"application/octet-stream",
    "TTL":"300","Urgency":"high"
  },body});
}
async function pushRoute(request,env,path){
  if(path==="/push/public-key"&&request.method==="GET")return out({ok:true,publicKey:PUSH_PUBLIC_KEY});
  if(path==="/push/subscribe"&&request.method==="POST"){
    if(!env.SCANNER_KV)return out({ok:false,error:"SCANNER_KV missing"},503);
    const data=await request.json(),sub=data?.subscription;
    if(!sub?.endpoint||!sub?.keys?.p256dh||!sub?.keys?.auth||!String(sub.endpoint).startsWith("https://"))return out({ok:false,error:"Invalid subscription"},400);
    const id=b64u(await sha256(new TextEncoder().encode(sub.endpoint)));
    await env.SCANNER_KV.put(PUSH_PREFIX+id,JSON.stringify(sub));
    return out({ok:true,saved:true});
  }
  if(path==="/push/unsubscribe"&&request.method==="POST"){
    if(!env.SCANNER_KV)return out({ok:false,error:"SCANNER_KV missing"},503);
    const data=await request.json(),endpoint=String(data?.endpoint||"");
    if(!endpoint.startsWith("https://"))return out({ok:false,error:"Invalid endpoint"},400);
    const id=b64u(await sha256(new TextEncoder().encode(endpoint)));
    await env.SCANNER_KV.delete(PUSH_PREFIX+id);
    return out({ok:true,removed:true});
  }
  if(path==="/push/test"&&request.method==="POST"){
    const data=await request.json(),sub=data?.subscription;
    if(!sub?.endpoint)return out({ok:false,error:"Subscription required"},400);
    try{const r=await sendWebPush(sub,{title:"زرآوا | اعلان آزمایشی",body:"اعلان گوشی با موفقیت فعال شده است.",url:"/",tag:"zarava-push-test",kind:"test"},env);return out({ok:r.status>=200&&r.status<300,status:r.status});}
    catch(e){return out({ok:false,error:e.message},502);}
  }
  return null;
}
async function dispatchEntryPushes(env,signals){
  if(!env.PUSH_VAPID_PRIVATE_JWK||!env.SCANNER_KV)return {sent:0,subscriptions:0,skipped:"push secrets or KV missing"};
  const keys=await env.SCANNER_KV.list({prefix:PUSH_PREFIX,limit:1000});
  let sent=0,failed=0;
  const subs=[];
  for(const k of keys.keys.slice(0,2)){const s=await env.SCANNER_KV.get(k.name,"json").catch(()=>null);if(s?.endpoint)subs.push({key:k.name,sub:s});}
  const pending=signals.filter(x=>x.signalType==="ENTRY"&&!x.pushSentAt&&x.status==="ACTIVE"&&(Date.now()-Number(x.issuedAt||0))<=15*60_000).slice(0,1);
  for(const signal of pending){
    const payload={title:`🟢 سیگنال خرید ${signal.symbol}`,body:`شکار سیگنال زرآوا · امتیاز ${signal.entryScore} · ورود فرضی با Ask. پیش از تصمیم، نمودار و ریسک را بررسی کن.`,url:"/",tag:`zarava-entry-${signal.id}`,kind:"entry",symbol:signal.symbol,issuedAt:signal.issuedAt};
    let delivered=0;
    for(const item of subs){
      try{
        const r=await sendWebPush(item.sub,payload,env);
        if(r.status===404||r.status===410){await env.SCANNER_KV.delete(item.key);continue;}
        if(r.ok)delivered++;else failed++;
      }catch(e){failed++;}
    }
    if(delivered>0){signal.pushSentAt=Date.now();signal.pushDelivered=delivered;sent+=delivered;}
  }
  return {sent,subscriptions:subs.length,pending:pending.length,failed};
}

async function scan(env){
 if(!env.SCANNER_KV)throw new Error('SCANNER_KV binding is missing');
 const started=Date.now(),now=started;
 const [all,tickerResult]=await Promise.all([markets(env),tickerSnapshots()]);
 const eligible=new Set(all),prices=tickerResult.prices.filter(x=>eligible.has(x.symbol));
 // Stage19: one consolidated KV document holds all scanner state.
 // Migrate legacy keys on first run, then stop writing separate keys.
 const stored=await env.SCANNER_KV.get(STATE_KEY,'json').catch(()=>null);
 let legacy={};
 if(!stored){
  const [h,b,c,st,sg,es]=await Promise.all([
   env.SCANNER_KV.get(HISTORY_KEY,'json').catch(()=>null),
   env.SCANNER_KV.get(BASELINES_KEY,'json').catch(()=>null),
   env.SCANNER_KV.get(CANDIDATE_STATE_KEY,'json').catch(()=>null),
   env.SCANNER_KV.get(COHORT_STREAK_KEY,'json').catch(()=>null),
   env.SCANNER_KV.get(SIGNALS_KEY,'json').catch(()=>null),
   env.SCANNER_KV.get(EXPERIMENT_START_KEY).catch(()=>null)
  ]);
  legacy={history:h,baselines:b,candidates:c,streaks:st,signals:sg,experimentStart:Number(es||0)};
 }
 const history=Array.isArray(stored?.history)?stored.history:(Array.isArray(legacy.history)?legacy.history:[]);
 const pointMap={};for(const x of prices)pointMap[x.symbol]={p:x.price,exchange:x.exchange,bid:x.bid,ask:x.ask};
 history.push({t:now,prices:pointMap});
 const kept=history.filter(x=>x.t>=now-4*3600000).slice(-60);
 const previousPoint=kept.filter(x=>x.t<now).slice(-1)[0]||null;
 const positivePrices=previousPoint?prices.filter(x=>Number(previousPoint.prices?.[x.symbol]?.p)>0&&x.price>Number(previousPoint.prices[x.symbol].p)):[];
 const volumeTargets=[...positivePrices].sort((a,b)=>(b.turnover24h||0)-(a.turnover24h||0)).slice(0,VOLUME_CHECK_BUDGET);
 const volumeBySymbol={};let volumeCursor=0;
 const volumeWorkers=Array.from({length:Math.min(8,volumeTargets.length)},async()=>{while(volumeCursor<volumeTargets.length){const x=volumeTargets[volumeCursor++];volumeBySymbol[x.symbol]=await volumeSnapshot(x.symbol,x.exchange);}});
 await Promise.all(volumeWorkers);
 const baselines=stored?.baselines||legacy.baselines||{};
 for(const x of prices){let base=baselines[x.symbol];if(!base||!(Number(base.p)>0)||now-Number(base.t||0)>BASELINE_TTL_MS)baselines[x.symbol]={p:x.price,t:now};}
 const prior=stored?.candidates||legacy.candidates||{};
 const streaks=stored?.streaks||legacy.streaks||{};
 const nextCandidates={...prior},nextStreaks={...streaks},ranked=[];
 for(const x of positivePrices){
  const volume=volumeBySymbol[x.symbol];
  if(!volume||volume.error)continue;
  const base=baselines[x.symbol],growth=pct(x.price,Number(base?.p));
  const aliases=[x.symbol,x.symbol.replace('-',''),x.symbol.replace('-','_')];
  const h=kept.filter(z=>z.t<now&&aliases.some(k=>z.prices?.[k])).map(z=>{const k=aliases.find(a=>z.prices?.[a]);return {t:z.t,p:Number(z.prices[k].p)};});
  const scored=scoreOne(x,h,now);
  scored.volume=volume;scored.positiveSincePreviousScanPct=Number(pct(x.price,Number(previousPoint.prices[x.symbol].p)).toFixed(5));
  scored.positiveAtScan=true;
  if(!scored.historyReady||(!volume.volumeSurge&&!scored.momentum))continue;
  const prev=prior[x.symbol]||{},fresh=now-Number(prev.lastSeen||0)<=10*60000;
  const streak=scored.momentum?(fresh?Number(streaks[x.symbol]||0)+1:1):0;nextStreaks[x.symbol]=streak;
  const tooExtended=(scored.changes.m15!==null&&scored.changes.m15>1.8)||(scored.changes.h1!==null&&scored.changes.h1>4);
  const phase=tooExtended?'LATE':scored.accelerationPctPer5m>=.04?'ACCELERATION':scored.momentum?'EARLY':'WARMING';
  const quality=Number((scored.score+Math.max(0,Math.min(.7,(growth||0)*.08))-(tooExtended?1:0)).toFixed(3));
  const watch=(scored.momentum||volume.volumeSurge)&&!tooExtended;
  if(!watch&&(growth??0)<5)continue;
  nextCandidates[x.symbol]={symbol:x.symbol,exchange:x.exchange,firstSeenAt:base?.t||now,firstSeenPrice:base?.p||x.price,state:watch?'ACCELERATING':phase,lastSeen:now,lastPrice:x.price,sinceFirstSeenPct:Number((growth||0).toFixed(4)),phase,score:quality,priority:quality+(watch?1:0),streak,signal:watch?'WATCH':'NO_ENTRY',historyReady:true,positiveAtScan:true,positiveSincePreviousScanPct:scored.positiveSincePreviousScanPct,volume5mRatio:volume.volume5mRatio,volume15mRatio:volume.volume15mRatio,volumeSurge:volume.volumeSurge};
  ranked.push({...scored,baselinePrice:base?.p??null,baselineAt:base?.t??null,raceGrowthPct:growth===null?null:Number(growth.toFixed(4)),phase,cohortCandidate:watch,cohortStreak:streak,qualityScore:quality,signal:watch?'WATCH':'NO_ENTRY',entryAsk:null,lastBid:null,book:null});
 }
 ranked.sort((a,b)=>b.qualityScore-a.qualityScore);
 const depthTargets=ranked.filter(x=>x.signal==='WATCH').slice(0,DEPTH_BUDGET);
 const books={};
 let cursor=0;
 const workers=Array.from({length:Math.min(8,depthTargets.length)},async()=>{while(cursor<depthTargets.length){const x=depthTargets[cursor++];try{books[x.symbol]=await orderBook(x.symbol,x.exchange);}catch(e){books[x.symbol]={error:String(e.message||e),exchange:x.exchange};}}});
 await Promise.all(workers);
 for(const x of ranked){
  const b=books[x.symbol];
  if(b&&!b.error){x.book=b;x.entryAsk=b.ask;x.lastBid=b.bid;x.spreadPct=b.spreadPct;x.imbalance=b.imbalance;
   const entryReady=x.signal==='WATCH'&&x.volume?.volumeSurge&&x.momentum&&x.contextReady&&x.cohortStreak>=2&&x.changes.m5>=.055&&x.changes.m15>=.12&&x.accelerationPctPer5m>=.025&&
    x.spreadPct<=.20&&x.imbalance>=.10&&x.trendOK&&!((x.changes.m15??0)>1.8)&&!((x.changes.h1??0)>4)&&x.score>=.75;
   x.signal=entryReady?'ENTRY':'WATCH';
   x.entryReason=entryReady?'شتاب مثبت در دو اسکن متوالی + تأیید دفتر سفارش + اسپرد مناسب':'';
  }else{x.book=b||{error:'برای این نماد دفتر سفارش دریافت نشد'};x.entryAsk=x.ask||null;x.lastBid=x.bid||null;x.lastNetApproxPct=(x.ask>0&&x.bid>0)?Number(pct(x.bid,x.ask).toFixed(4)):null;x.signal='WATCH';}
  const c=nextCandidates[x.symbol];if(c){c.signal=x.signal;c.state=x.signal==='ENTRY'?'ENTRY':x.phase==='LATE'?'LATE':'ACCELERATING';c.priority=x.qualityScore+(x.signal==='ENTRY'?3:1);}
 }
 const entrySignals=ranked.filter(x=>x.signal==='ENTRY'),earlyWatch=ranked.filter(x=>x.signal==='WATCH');
 let experimentStart=Number(stored?.experimentStart||legacy.experimentStart||0);
 if(!experimentStart)experimentStart=now;
 const saved=stored?.signals||legacy.signals,signals=Array.isArray(saved)?saved:[];
 for(const x of entrySignals){
  if(signals.some(z=>z.symbol===x.symbol&&z.status==='ACTIVE'))continue;
  signals.push({id:`${x.symbol}:${now}`,symbol:x.symbol,exchange:x.exchange,issuedAt:now,entryAsk:x.book.ask,entryPrice:x.book.ask,lastBid:x.book.bid,lastPrice:x.book.bid,observations:1,mfePct:0,maePct:0,entryScore:x.qualityScore,entryChanges:x.changes,entrySpreadPct:x.spreadPct,entryImbalance:x.imbalance,signalType:'ENTRY',signal:'ENTRY',status:'ACTIVE',lastNetApproxPct:pct(x.book.bid,x.book.ask),outcomes:{}});
 }
 for(const z of signals.filter(x=>x.signalType==='ENTRY'&&x.status==='ACTIVE')){
  z.entryAsk=Number(z.entryAsk||z.entryPrice||0);
  const q=ranked.find(x=>x.symbol===z.symbol),b=books[z.symbol];
  if(!b||b.error)continue;
  const ret=pct(b.bid,Number(z.entryAsk));z.lastBid=b.bid;z.lastPrice=b.bid;z.lastObservedAt=now;z.observations=Number(z.observations||0)+1;
  z.lastNetApproxPct=Number(ret.toFixed(4));z.mfePct=Math.max(Number(z.mfePct||0),ret);z.maePct=Math.min(Number(z.maePct||0),ret);
  const elapsed=now-z.issuedAt;
  for(const h of EXPERIMENT.horizonsHours){const k=`${h}h`;if(elapsed>=h*3600000&&!z.outcomes[k])z.outcomes[k]={elapsedMs:elapsed,price:b.bid,grossPct:Number(ret.toFixed(4)),mfePct:z.mfePct,maePct:z.maePct,completedAt:now};}
  if(ret<=ENTRY_STOP_PCT){z.status='EXITED';z.closedAt=now;z.exitPrice=b.bid;z.exitReturnPct=Number(ret.toFixed(4));z.closeReason='حد افت فرضی ۲٪ فعال شد';}
  else if(z.outcomes['12h']){z.status='COMPLETED';z.closedAt=now;z.exitPrice=b.bid;z.exitReturnPct=Number(ret.toFixed(4));z.closeReason='پایان افق ارزیابی ۱۲ ساعته';}
 }
 const trimmed=signals.slice(-SIGNAL_HISTORY_LIMIT);
 const pushResult=await dispatchEntryPushes(env,trimmed).catch(e=>({sent:0,error:e.message}));
 const result={ok:true,version:'stage20-positive-volume-filter',startedAt:new Date(started).toISOString(),completedAt:new Date().toISOString(),durationMs:Date.now()-started,
  exchanges:tickerResult.health,
  universe:{exchangeUsdtMarkets:marketMemoryMeta?.exchangeUsdtMarkets??all.length,tabdealMarkets:marketMemoryMeta?.tabdealMarkets??null,tabdealAssets:marketMemoryMeta?.tabdealAssets??null,activeUsdtMarkets:all.length,eligibleUsdtMarkets:all.length,priceChecksThisRun:prices.length,priceSuccess:prices.length,priceFailed:Math.max(0,all.length-prices.length),depthBudget:DEPTH_BUDGET,depthChecked:Object.keys(books).length,depthSuccess:Object.values(books).filter(x=>!x.error).length,depthFailed:Object.values(books).filter(x=>x.error).length,positiveAtScan:positivePrices.length,volumeChecks:Object.keys(volumeBySymbol).length,volumeSurges:Object.values(volumeBySymbol).filter(x=>x?.volumeSurge).length,volumeCheckBudget:VOLUME_CHECK_BUDGET,selectionBasis:marketMemoryMeta?.selectionBasis||'فقط دارایی‌های فهرست‌شده در تبدیل که بازار فعال Spot USDT در Bybit یا KuCoin دارند.'},
  sampling:{interval:'5 minutes cron',historyPoints:kept.length,historyWindowHours:4,priceSource:'تیکر لحظه‌ای Bybit/KuCoin؛ فقط قیمت بالاتر از اسکن قبلی وارد پایش می‌شود؛ کندل ۵ دقیقه برای حجم' ,timeframes:['5m','15m','1h'],baselineRule:'اولین قیمت معتبر مشاهده‌شده برای هر نماد؛ خط پایه حداکثر ۷ روز ثابت می‌ماند؛ شرط رشد ۵٪ مانع شکار زودهنگام نیست.'},
  model:{name:'Stage20 Positive-Price + Volume-Surge Early Hunt',principle:'فقط نمادهای مثبت نسبت به اسکن قبلی؛ تأیید افزایش حجم ۵ و ۱۵ دقیقه‌ای؛ سپس شتاب و دفتر سفارش.',entryRules:{minM5Pct:.055,minM15Pct:.12,minAccelerationPct:.025,confirmationScans:2,minBookImbalance:.10,maxSpreadPct:.20,maxM15Pct:1.8,maxH1Pct:4,stopPct:ENTRY_STOP_PCT},stages:{WARMING:'تاریخچه کافی نیست',EARLY:'نشانه‌های اولیه حرکت',ACCELERATION:'شتاب در حال تقویت',LATE:'حرکت بیش از حد کشیده شده'}},
  experiment:{...EXPERIMENT,startedAt:new Date(experimentStart).toISOString(),acceptingNewSignals:true},paperPerformance:summarizePerformance(trimmed),push:pushResult,entrySignals,top5:ranked.slice(0,5),earlyWatch,candidateBoard:Object.values(nextCandidates).filter(x=>now-Number(x.lastSeen||0)<3600000&&['ENTRY','ACCELERATING','LATE'].includes(x.state)).sort((a,b)=>b.priority-a.priority),ranked:ranked.slice(0,100),
  notes:['فقط نمادهایی وارد نامزدی می‌شوند که قیمت آخرین معامله‌شان از قیمت ثبت‌شده در اسکن قبلی بیشتر باشد.','برای حداکثر ۱۲۰ نماد مثبت با بیشترین گردش مالی ۲۴ ساعته، نسبت حجم کندل ۵ دقیقه و ۱۵ دقیقه بررسی می‌شود؛ سیگنال ورود به افزایش حجم نیاز دارد.','فقط دارایی‌های فهرست‌شده در بازارهای فعال تبدیل که در Bybit یا KuCoin بازار Spot USDT دارند پایش می‌شوند.','سیگنال ورود فقط پس از دو اسکن متوالی و تأیید دفتر سفارش صادر می‌شود.','ورود فرضی با Ask و ارزش‌گذاری/خروج با Bid انجام می‌شود.','نمادهای XAUT، PAXG و استیبل‌کوین‌ها حذف هستند.','رشد ۵٪ شرط ورود به رقابت نیست؛ مدل تلاش می‌کند پیش از آن نامزدها را شناسایی کند.','هیچ سفارش واقعی ثبت نمی‌شود.']};
 // Exactly one regular KV write per scan: history, baselines, candidates,
 // streaks, paper signals, experiment start and latest result are consolidated.
 const nextState={history:kept,baselines,candidates:nextCandidates,streaks:nextStreaks,
  signals:trimmed,experimentStart,latest:result,updatedAt:now};
 const stateJson=JSON.stringify(nextState);
 if(stateJson.length>24*1024*1024)throw new Error('Scanner state is too large for one KV value; reduce retained history/signals.');
 try{
  await env.SCANNER_KV.put(STATE_KEY,stateJson,{expirationTtl:8*86400});
  result.persistence={saved:true,mode:'single-consolidated-kv-write'};
 }catch(e){
  const message=String(e?.message||e);
  if(/KV put\(\) limit exceeded|limit exceeded for the day/i.test(message)){
   result.persistence={saved:false,mode:'quota-exhausted',warning:'اسکن انجام شد اما سهمیه نوشتن روزانه KV تمام شده؛ تاریخچه این نوبت ذخیره نشد.'};
   result.warnings=[...(result.warnings||[]),'KV write quota exhausted: this scan result is live only and was not persisted.'];
  }else throw e;
 }
 return result;
}
export default {async fetch(request,env,ctx){
 const url=new URL(request.url),path=url.pathname.replace(/\/+$/,'')||'/';
 try{
  if(request.method==='OPTIONS')return new Response(null,{status:204,headers:JSON_HEADERS});

  const pushed=await pushRoute(request,env,path);if(pushed)return pushed;
  if(request.method!=='GET')return out({ok:false,error:'GET only'},405);
  if(path==='/ping')return out({ok:true,time:new Date().toISOString(),version:'stage20-positive-volume-filter'});
  if(path==='/tabdeal-health'){const d=await tabdealAssets();return out({ok:true,tabdealMarkets:d.rawMarkets,tabdealAssets:d.assets.size,sampleAssets:[...d.assets].slice(0,30)});}
  if(path==='/markets'){const m=await markets(env);return out({ok:true,version:'stage20-positive-volume-filter',source:marketMemoryMeta,count:m.length,markets:m});}
  if(path==='/exchange-health'){const d=await tickerSnapshots();return out({ok:true,exchanges:d.health,priceSymbols:d.prices.length});}
  if(path==='/depth-analysis'){
   const symbol=url.searchParams.get('symbol');if(!symbol)return out({ok:false,error:'symbol is required'},400);
   const rawExchange=String(url.searchParams.get('exchange')||'').trim().toLowerCase();
   if(rawExchange&&!['bybit','kucoin'].includes(rawExchange))return out({ok:false,error:'exchange must be bybit or kucoin',received:rawExchange},400);
   const requestedExchange=rawExchange==='kucoin'?'KuCoin':'Bybit';
   const book=await orderBook(symbol,requestedExchange,Boolean(rawExchange));
   return out({ok:true,symbol:canonical(symbol),book});
  }
  if(path==='/scan'||path==='/scan-now')return out(await scan(env));
  if(path==='/latest-scan'){if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);const state=await env.SCANNER_KV.get(STATE_KEY,'json');const v=state?.latest||await env.SCANNER_KV.get('scan:latest','json').catch(()=>null);if(!v)return out({ok:false,error:'No scan saved yet'},404);return out(v);}
  if(path==='/signals'||path==='/performance'){
   if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);
   const state=await env.SCANNER_KV.get(STATE_KEY,'json');
   const rows=filterSignals(state?.signals||await env.SCANNER_KV.get(SIGNALS_KEY,'json').catch(()=>[]));
   const started=Number(state?.experimentStart||await env.SCANNER_KV.get(EXPERIMENT_START_KEY).catch(()=>0)||0);
   return out({ok:true,experiment:{...EXPERIMENT,startedAt:started?new Date(started).toISOString():null,acceptingNewSignals:true},signals:path==='/signals'?rows.slice().reverse():undefined,performance:summarizePerformance(rows),serverTime:new Date().toISOString()});
  }
  if(path==='/candidates'){if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);const state=await env.SCANNER_KV.get(STATE_KEY,'json');const c=state?.candidates||await env.SCANNER_KV.get(CANDIDATE_STATE_KEY,'json')||{};return out({ok:true,candidates:Object.values(c).sort((a,b)=>Number(b.priority||0)-Number(a.priority||0)),serverTime:new Date().toISOString()});}
  if(path==='/history-status'){if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);const state=await env.SCANNER_KV.get(STATE_KEY,'json');const h=state?.history||await env.SCANNER_KV.get(HISTORY_KEY,'json');return out({ok:true,points:h?.length||0,oldest:h?.[0]?.t?new Date(h[0].t).toISOString():null,newest:h?.at(-1)?.t?new Date(h.at(-1).t).toISOString():null});}
  if(env?.ASSETS?.fetch)return env.ASSETS.fetch(request);
  return out({ok:false,error:'Route not found',path},404);
 }catch(e){return out({ok:false,error:e?.name==='AbortError'?'Upstream timeout':String(e?.message||e),time:new Date().toISOString()},502);}
},async scheduled(event,env,ctx){if(env.SCANNER_KV)ctx.waitUntil(scan(env).catch(e=>{console.error('Scheduled scanner failed:',e?.message||e);}));}};
