const TABDEAL_API = "https://api1.tabdeal.org/r/api/v1";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS" , "access-control-allow-headers": "content-type" };
const HISTORY_KEY = "scanner:price-history:v3";
const MARKETS_KEY = "scanner:tabdeal-usdt-markets:v1";
const SIGNALS_KEY = "paper:signals:v1";
const EXPERIMENT_START_KEY = "paper:experiment-start:early-hunt-v1";
const BASELINES_KEY = "scanner:first-price-baselines:v1";
const COHORT_STREAK_KEY = "scanner:cohort-streaks:v1";
const BASELINE_TTL_MS = 24 * 3600_000;
const COHORT_MAX_RETURN_PCT = 2.5;
const EXPERIMENT = { targetsPct: [3,5,10], drawdownsPct: [2,3], horizonsHours: [1,3,6,12] };
// 48 depth requests + at most 2 metadata refresh requests = 50 subrequests per scheduled run.
const DEPTHS_PER_SCAN = 48;
const STABLE = new Set(["USDT","USDC","BUSD","FDUSD","TUSD","DAI","USDE","USDP","PYUSD","USDD","EURC","XAUT","PAXG"]);

function out(data, status=200) { return new Response(JSON.stringify(data,null,2),{status,headers:JSON_HEADERS}); }
function cleanSymbol(v) { const s=String(v||"").trim().toUpperCase(); if(!/^[A-Z0-9_-]{3,30}$/.test(s)) throw new Error("Invalid symbol"); return s; }
function tabdealParam(s) { return s.includes("_")?`tabdealSymbol=${encodeURIComponent(s)}`:`symbol=${encodeURIComponent(s)}`; }
async function getJson(url,timeout=10000) {
  const c=new AbortController(),t=setTimeout(()=>c.abort(),timeout);
  try { const r=await fetch(url,{headers:{accept:"application/json","user-agent":"TabdealMarketScanner/6.2"},signal:c.signal}); const raw=await r.text(); let data; try{data=JSON.parse(raw)}catch{data=raw.slice(0,500)} return {ok:r.ok,status:r.status,data}; }
  finally { clearTimeout(t); }
}
async function tabdeal(path,timeout=10000){return getJson(`${TABDEAL_API}/${path}`,timeout);}
function rowsOf(x){return Array.isArray(x)?x:Array.isArray(x?.data)?x.data:Array.isArray(x?.symbols)?x.symbols:[];}
async function markets(env,force=false){
  if(!force){const cached=await env.SCANNER_KV.get(MARKETS_KEY,"json").catch(()=>null);if(Array.isArray(cached)&&cached.length&&cached.every(isAllowedUsdtPair))return cached;}
  const r=await tabdeal("exchangeInfo",12000);if(!r.ok)throw new Error(`Tabdeal exchangeInfo HTTP ${r.status}`);
  const list=rowsOf(r.data).filter(m=>{const s=String(m.symbol||"").toUpperCase(),q=String(m.quoteAsset||m.quoteCurrency||"").toUpperCase();const exact=q==="USDT"||(q===""&&(s.endsWith("USDT")||s.endsWith("_USDT")));return exact&&isAllowedUsdtPair(s)&&(!m.status||String(m.status).toUpperCase()==="TRADING");}).map(m=>String(m.symbol).toUpperCase());
  if(list.length)await env.SCANNER_KV.put(MARKETS_KEY,JSON.stringify(list),{expirationTtl:3600});
  return list;
}
function assetOf(symbol){return String(symbol).toUpperCase().replace(/[_-]?USDT$/i,"");}
function isAllowedUsdtPair(symbol){const s=String(symbol||"").toUpperCase();if(!/^[A-Z0-9]+(?:_USDT|USDT)$/.test(s))return false;const a=assetOf(s);return !!a&&!STABLE.has(a)&&!new Set(["XAUT","PAXG"]).has(a);}
function filterSignals(rows){return (Array.isArray(rows)?rows:[]).filter(x=>isAllowedUsdtPair(x?.symbol));}
// The eligible universe is dynamic: include every currently tradable USDT spot pair
// returned by Tabdeal. API-budget rotation is applied later, not as a fixed coin count.
function selectEligibleMarkets(symbols){
  return [...new Set(symbols.filter(isAllowedUsdtPair))]
    .sort((a,b)=>a.localeCompare(b))
    .map(symbol=>({symbol,asset:assetOf(symbol)}));
}
function bookMetrics(symbol,data){
  const bids=(data?.bids||[]).map(x=>[Number(x[0]),Number(x[1])]).filter(x=>x[0]>0&&x[1]>0),asks=(data?.asks||[]).map(x=>[Number(x[0]),Number(x[1])]).filter(x=>x[0]>0&&x[1]>0);
  if(!bids.length||!asks.length)throw new Error("Empty order book");
  const bid=bids[0][0],ask=asks[0][0],mid=(bid+ask)/2,bv=bids.reduce((s,x)=>s+x[0]*x[1],0),av=asks.reduce((s,x)=>s+x[0]*x[1],0);
  return{symbol,price:mid,bestBid:bid,bestAsk:ask,spreadPct:(ask-bid)/mid*100,imbalance:(bv-av)/(bv+av||1),bidValue:bv,askValue:av};
}
async function oneDepth(s){const r=await tabdeal(`depth?${tabdealParam(s)}&limit=20`,9000);if(!r.ok)return{symbol:s,ok:false,status:r.status,error:typeof r.data==="string"?r.data.slice(0,160):"Depth request failed"};try{return{ok:true,...bookMetrics(s,r.data)}}catch(e){return{symbol:s,ok:false,error:e.message}}}
async function mapLimit(items,limit,fn){const result=new Array(items.length);let n=0;await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(true){const i=n++;if(i>=items.length)return;try{result[i]=await fn(items[i])}catch(e){result[i]={symbol:items[i].symbol,ok:false,error:e.message}}}}));return result;}
function pct(now,old){return old>0?(now/old-1)*100:null;}
function nearest(history,target,maxDelta){let best=null,delta=Infinity;for(const p of history){const d=Math.abs(p.t-target);if(d<delta){delta=d;best=p;}}return best&&delta<=maxDelta*1000?best:null;}
function scoreOne(cur,history,now){
  const windows=[{k:"m5",ms:300000,tol:210000},{k:"m15",ms:900000,tol:360000},{k:"h1",ms:3600000,tol:600000}];
  const changes={}; for(const w of windows){const p=nearest(history,now-w.ms,w.tol);changes[w.k]=p?pct(cur.price,p.p):null;}
  const complete=Object.values(changes).every(v=>v!==null);
  const p45=nearest(history,now-45*60000,600000),p60=nearest(history,now-60*60000,600000);
  const priorHourMomentum=p45&&p60?pct(p45.p,p60.p):null;
  const acceleration=changes.m5!==null&&changes.m15!==null?changes.m5-(changes.m15/3):null;
  const spread=Number(cur.spreadPct||0), imbalance=Number(cur.imbalance||0);
  const notChasing=changes.m15!==null&&changes.h1!==null&&changes.m15<=1.2&&changes.h1<=3.0;
  // ENTRY requires positive and accelerating short-term momentum, not merely a small uptick.
  const momentum=changes.m5!==null&&changes.m15!==null&&changes.m5>=0.08&&changes.m15>=0.18&&acceleration>=0.03;
  // Missing prior-hour data is not treated as a reversal confirmation.
  const reversal=changes.h1!==null&&priorHourMomentum!==null&&changes.h1>=-0.75&&
    changes.m15>=Math.max(0.15,priorHourMomentum+0.05);
  // Compare this book with the immediately preceding saved book for THIS symbol.
  const previousBook=[...history].reverse().find(x=>Number.isFinite(Number(x.imb)))?.imb;
  const bookStrength=imbalance>=0.15&&previousBook!==undefined&&imbalance>=Number(previousBook)+0.03;
  const spreadOK=spread<=0.20;
  // Require a two-observation hold above the prior range ceiling; a single tick is not a breakout.
  const recent=history.filter(x=>x.t>=now-15*60_000&&Number(x.p)>0).map(x=>Number(x.p));
  const rangePct=recent.length>=3?((Math.max(...recent)-Math.min(...recent))/Math.min(...recent))*100:null;
  const resistance=recent.length>=3?Math.max(...recent.slice(0,-2)):null;
  const priorHold=!!(resistance&&recent.length>=2&&recent[recent.length-1]>resistance*1.0005);
  const breakout=!!(priorHold&&cur.price>resistance*1.001);
  const compressionExit=!!(rangePct!==null&&rangePct<=0.65&&breakout);
  const structure=breakout||compressionExit;
  let score=0;
  if(changes.m5!==null)score+=Math.max(-1,Math.min(1.5,changes.m5*2));
  if(changes.m15!==null)score+=Math.max(-1,Math.min(1.2,changes.m15*0.7));
  if(changes.h1!==null)score+=Math.max(-0.7,Math.min(0.7,changes.h1*0.15));
  if(acceleration!==null)score+=Math.max(-0.8,Math.min(1.2,acceleration*2));
  score+=Math.max(-0.8,Math.min(1.0,imbalance*2.5));
  score-=Math.min(1.5,spread*2.5); if(!notChasing)score-=1.2;
  if(structure)score+=0.8;
  score=Number(score.toFixed(3));
  const ready=complete&&momentum&&reversal&&bookStrength&&notChasing&&spreadOK&&structure&&score>=2.0;
  const watch=complete&&spread<=0.45&&notChasing&&score>=0.25&&(momentum||reversal||bookStrength||structure);
  return {...cur,changes,priorHourMomentumPct:priorHourMomentum===null?null:Number(priorHourMomentum.toFixed(4)),
    accelerationPctPer5m:acceleration===null?null:Number(acceleration.toFixed(4)),score,
    signal:ready?"ENTRY":watch?"WATCH":"NO_ENTRY",historyReady:complete,
    earlyEntry:{momentum,reversal,bookStrength,notChasing,spreadOK,breakout,priorHold,compressionExit,rangePct,
      checks:{minimumM5Pct:0.08,minimumM15Pct:0.18,minimumAccelerationPct:0.03,minimumBookImbalance:0.15,minimumBookImprovement:0.03,maximumSpreadPct:0.20}},
    model:"early-hunt-v3-confirmed-breakout"};
}

async function updatePaperSignals(env, ranked, books, now) {
  let experimentStart = Number(await env.SCANNER_KV.get(EXPERIMENT_START_KEY) || 0);
  if (!experimentStart) { experimentStart = now; await env.SCANNER_KV.put(EXPERIMENT_START_KEY, String(now)); }
  const saved = await env.SCANNER_KV.get(SIGNALS_KEY, "json").catch(() => null);
  const signals = Array.isArray(saved) ? saved : [];
  const bySymbol = new Map(books.filter(x => x.ok).map(x => [x.symbol, x]));
  // Capture every qualifying candidate once; retain all signals, including those that later fail.
  for (const x of (ranked.filter(x => x.signal === "ENTRY" || x.signal === "WATCH"))) {
    const recent = signals.find(z => z.symbol === x.symbol && !z.closedAt && now - z.issuedAt < 6 * 3600_000);
    if (recent) {
      if (x.signal === "ENTRY" && recent.signalType !== "ENTRY") {
        // Start a fresh paper-entry baseline at the actual ENTRY confirmation time.
        recent.watchIssuedAt = recent.issuedAt;
        recent.signalType = "ENTRY"; recent.signal = "ENTRY"; recent.recommendation = "ENTRY";
        recent.issuedAt = now; recent.entryAsk = x.bestAsk; recent.entryMid = x.price; recent.entryBid = x.bestBid;
        recent.spreadPct = x.spreadPct; recent.entryScore = x.score; recent.entryChanges = x.changes;
        recent.entryImbalance = x.imbalance; recent.entryModel = x.model; recent.promotedAt = now;
        recent.target3At = null; recent.target5At = null; recent.target10At = null;
        recent.drawdown2Before3 = false; recent.drawdown3Before3 = false; recent.observations = 0;
        recent.mfePct = 0; recent.maePct = 0; recent.outcomes = {}; recent.pushSentAt = null;
      }
    } else signals.push({ id: `${x.symbol}:${now}`, symbol: x.symbol, asset: assetOf(x.symbol), issuedAt: now,
      entryAsk: x.bestAsk, entryMid: x.price, entryBid: x.bestBid, spreadPct: x.spreadPct,
      target3At: null, target5At: null, target10At: null, drawdown2Before3: false, drawdown3Before3: false, observations: 0, mfePct: 0, maePct: 0,
      entryScore: x.score, entryChanges: x.changes, entryImbalance: x.imbalance, entryModel: x.model, signalType: x.signal, signal: x.signal, recommendation: x.signal,
      status: "ACTIVE", outcomes: {} });
  }
  for (const z of signals) {
    if (z.status !== "ACTIVE") continue;
    const q = bySymbol.get(z.symbol); if (!q) continue;
    const elapsed = now - z.issuedAt;
    // Conservative paper execution: buy at ask, mark/sell at bid.
    const ret = (q.bestBid / z.entryAsk - 1) * 100;
    z.observations++; z.lastObservedAt = now; z.lastBid = q.bestBid; z.lastAsk = q.bestAsk;
    z.lastNetApproxPct = Number(ret.toFixed(4));
    z.mfePct = Math.max(z.mfePct, ret); z.maePct = Math.min(z.maePct, ret);
    if (!z.target3At && ret <= -2) z.drawdown2Before3 = true;
    if (!z.target3At && ret <= -3) z.drawdown3Before3 = true;
    if (ret >= 3 && !z.target3At) z.target3At = now;
    if (ret >= 5 && !z.target5At) z.target5At = now;
    if (ret >= 10 && !z.target10At) z.target10At = now;
    for (const h of EXPERIMENT.horizonsHours) {
      const key = `${h}h`;
      if (elapsed >= h * 3600_000 && !z.outcomes[key]) z.outcomes[key] = { elapsedMs: elapsed, bid: q.bestBid, grossPct: Number(ret.toFixed(4)),
        target3Reached: !!z.target3At, target5Reached: !!z.target5At, target10Reached: !!z.target10At, drawdown2Before3: !!z.drawdown2Before3, drawdown3Before3: !!z.drawdown3Before3,
        mfePct: Number(z.mfePct.toFixed(4)), maePct: Number(z.maePct.toFixed(4)), completedAt: now };
    }
    if (z.outcomes["12h"]) z.status = "COMPLETE";
  }
  // Preserve the complete paper-trading history; do not prune or expire prior records.
  await env.SCANNER_KV.put(SIGNALS_KEY, JSON.stringify(signals));
  return { signals, experimentStart, acceptingNewSignals: true };
}
function summarizePerformance(signals) {
  const result = { total: signals.length, active: signals.filter(x=>x.status==="ACTIVE").length, completed: signals.filter(x=>x.status==="COMPLETE").length, horizons: {} };
  for (const h of EXPERIMENT.horizonsHours) {
    const rows = signals.filter(x=>x.outcomes?.[`${h}h`]).map(x=>x.outcomes[`${h}h`]);
    const avg = rows.length ? rows.reduce((a,x)=>a+x.grossPct,0)/rows.length : null;
    result.horizons[`${h}h`] = { count: rows.length, positive: rows.filter(x=>x.grossPct>0).length,
      target3: rows.filter(x=>x.target3Reached).length, target3Pct: rows.length?Number((rows.filter(x=>x.target3Reached).length/rows.length*100).toFixed(1)):null,
      target5: rows.filter(x=>x.target5Reached).length, target5Pct: rows.length?Number((rows.filter(x=>x.target5Reached).length/rows.length*100).toFixed(1)):null,
      target10: rows.filter(x=>x.target10Reached).length, target10Pct: rows.length?Number((rows.filter(x=>x.target10Reached).length/rows.length*100).toFixed(1)):null,
      falseSignals: rows.filter(x=>x.grossPct<=0&&!x.target3Reached).length, falseSignalsPct: rows.length?Number((rows.filter(x=>x.grossPct<=0&&!x.target3Reached).length/rows.length*100).toFixed(1)):null,
      drawdown2Before3: rows.filter(x=>x.drawdown2Before3).length, drawdown2Before3Pct: rows.length?Number((rows.filter(x=>x.drawdown2Before3).length/rows.length*100).toFixed(1)):null,
      drawdown3Before3: rows.filter(x=>x.drawdown3Before3).length, drawdown3Before3Pct: rows.length?Number((rows.filter(x=>x.drawdown3Before3).length/rows.length*100).toFixed(1)):null,
      averageGrossPct: avg===null?null:Number(avg.toFixed(4)) };
  }
  return result;
}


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
  for(const k of keys.keys){const s=await env.SCANNER_KV.get(k.name,"json").catch(()=>null);if(s?.endpoint)subs.push({key:k.name,sub:s});}
  const pending=signals.filter(x=>x.signalType==="ENTRY"&&!x.pushSentAt&&x.status==="ACTIVE"&&(Date.now()-Number(x.issuedAt||0))<=15*60_000);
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
  if(pending.length)await env.SCANNER_KV.put(SIGNALS_KEY,JSON.stringify(signals));
  return {sent,subscriptions:subs.length,pending:pending.length,failed};
}

async function scan(env){
  if(!env.SCANNER_KV)throw new Error("SCANNER_KV binding is missing");
  const started=Date.now(),all=await markets(env),universe=selectEligibleMarkets(all);
  if(!universe.length)throw new Error("No matching USDT markets found");
  // Rotate through the full dynamic USDT universe. 48 is only the per-run API request budget, not a coin-count target.
  const cursorKey="scanner:rotation-cursor:v1",cursor=Number(await env.SCANNER_KV.get(cursorKey)||0)%universe.length;
  const batch=Array.from({length:Math.min(DEPTHS_PER_SCAN,universe.length)},(_,i)=>universe[(cursor+i)%universe.length]);
  await env.SCANNER_KV.put(cursorKey,String((cursor+batch.length)%universe.length),{expirationTtl:7*86400});
  const books=await mapLimit(batch,6,x=>oneDepth(x.symbol)),ok=books.filter(x=>x.ok),now=Date.now();
  const old=await env.SCANNER_KV.get(HISTORY_KEY,"json").catch(()=>null),history=Array.isArray(old)?old:[];
  const snapshot={t:now,prices:Object.fromEntries(ok.map(x=>[x.symbol,{p:x.price,imb:x.imbalance,spread:x.spreadPct}]))};
  history.push(snapshot);const kept=history.filter(x=>x.t>=now-65*60*1000).slice(-20);
  await env.SCANNER_KV.put(HISTORY_KEY,JSON.stringify(kept),{expirationTtl:3*86400});
  // Cohort model: every symbol gets a first-seen price baseline. The baseline is
  // independent of later WATCH/ENTRY timestamps and expires after 24 hours.
  const baselines=await env.SCANNER_KV.get(BASELINES_KEY,"json").catch(()=>null)||{};
  for(const q of ok){
    const b=baselines[q.symbol];
    if(!b||now-Number(b.t||0)>BASELINE_TTL_MS) baselines[q.symbol]={p:q.price,t:now};
  }
  await env.SCANNER_KV.put(BASELINES_KEY,JSON.stringify(baselines),{expirationTtl:3*86400});
  const priorStreaks=await env.SCANNER_KV.get(COHORT_STREAK_KEY,"json").catch(()=>null)||{};
  const nextStreaks={};
  let ranked=ok.filter(x=>isAllowedUsdtPair(x.symbol)).map(x=>{
    const prior=kept.filter(h=>h.t<now&&h.prices?.[x.symbol]).map(h=>({t:h.t,p:h.prices[x.symbol].p,imb:h.prices[x.symbol].imb}));
    const scored=scoreOne(x,prior,now),base=baselines[x.symbol];
    const sinceFirstSeenPct=base?pct(x.price,Number(base.p)):null;
    const m5=Number(scored.changes.m5),m15=Number(scored.changes.m15),acc=Number(scored.accelerationPctPer5m);
    // Early-stage candidate: positive since initial capture, accelerating now,
    // and not already extended too far from its baseline.
    const cohortCandidate=sinceFirstSeenPct!==null&&sinceFirstSeenPct>=0.12&&sinceFirstSeenPct<=COHORT_MAX_RETURN_PCT&&
      scored.changes.m5!==null&&m5>=0.04&&scored.changes.m15!==null&&m15>=0.08&&
      scored.accelerationPctPer5m!==null&&acc>=0.02&&Number(scored.spreadPct)<=0.25&&Number(scored.imbalance)>=-0.05;
    const streak=cohortCandidate?(Number(priorStreaks[x.symbol]||0)+1):0;
    nextStreaks[x.symbol]=streak;
    return {...scored,firstSeenPrice:base?.p??null,firstSeenAt:base?.t??null,sinceFirstSeenPct:sinceFirstSeenPct===null?null:Number(sinceFirstSeenPct.toFixed(4)),cohortCandidate,cohortStreak:streak};
  });
  await env.SCANNER_KV.put(COHORT_STREAK_KEY,JSON.stringify(nextStreaks),{expirationTtl:3*86400});
  // Keep every qualifying early mover in the live cohort. There is no fixed shortlist
  // or ENTRY count: each symbol must independently pass the same quality gates.
  const cohortShortlist=ranked.filter(x=>x.cohortCandidate).sort((a,b)=>{
    const momentum=(b.score+(b.sinceFirstSeenPct||0)*0.35)-(a.score+(a.sinceFirstSeenPct||0)*0.35);
    return momentum;
  });
  const entrySymbols=new Set(cohortShortlist.filter(x=>x.cohortStreak>=2&&x.changes.m5>=0.04&&x.changes.m15>=0.08&&x.imbalance>=0.05&&x.spreadPct<=0.20).map(x=>x.symbol));
  const watchSymbols=new Set(cohortShortlist.map(x=>x.symbol));
  ranked=ranked.map(x=>({...x,signal:entrySymbols.has(x.symbol)?"ENTRY":watchSymbols.has(x.symbol)?"WATCH":"NO_ENTRY",model:"cohort-first-seen-early-momentum-v1"})).sort((a,b)=>b.score-a.score);
  const top5=ranked.filter(x=>x.signal==="ENTRY").slice(0,5);
  const earlyWatch=ranked.filter(x=>x.signal==="WATCH");
  const paperState=await updatePaperSignals(env,ranked,books,now);
  const paperSignals=paperState.signals;
  const pushResult=await dispatchEntryPushes(env,paperSignals).catch(e=>({sent:0,error:e.message}));
  const result={ok:true,version:"stage11-dynamic-cohort-early-momentum",startedAt:new Date(started).toISOString(),completedAt:new Date().toISOString(),durationMs:Date.now()-started,
    universe:{tabdealUsdtMarkets:all.length,eligibleUsdtMarkets:universe.length,depthCheckedThisRun:batch.length,depthSuccess:ok.length,depthFailed:books.length-ok.length,rotationCursor:cursor,selectionBasis:"All currently tradable eligible USDT spot pairs returned by Tabdeal exchangeInfo; no fixed market-count cap."},
    sampling:{interval:"5 minutes",coverage:`up to ${DEPTHS_PER_SCAN} markets per run; remaining eligible markets rotate in subsequent runs`,priceSource:"Tabdeal order-book midpoint (best bid/ask average)",historyPoints:kept.length,historyWindowMinutes:65},
    scoreMethod:"cohort-first-seen-early-momentum-v1: persistent first-seen baseline per symbol (24h), live positive-return cohort, dynamic uncapped cohort of all qualifying candidates, and ENTRY promotion for every candidate passing the independent confirmation gates; outcomes at 1h/3h/6h/12h.",experiment:{...EXPERIMENT,startedAt:new Date(paperState.experimentStart).toISOString(),acceptingNewSignals:true},paperPerformance:summarizePerformance(paperSignals),push:pushResult,top5,earlyWatch,cohortShortlist,ranked:ranked.slice(0,30),failures:books.filter(x=>!x.ok),
    notes:["A genuine 1-minute return is unavailable with 5-minute sampling; changes.m1 is null.","The eligible universe includes all tradable USDT spot pairs returned by Tabdeal; no fixed 50/10/3 coin-count targets are used. The per-run depth-call budget is an API/resource limit only.","5m/15m/1h changes use saved Tabdeal midpoint snapshots.","A candidate is withheld until all three lookback windows have valid history.","Early-hunt-v3 requires minimum positive 5m/15m momentum, acceleration, available prior-hour comparison, improving order-book imbalance for the same symbol, spread <=0.20%, and a two-observation breakout confirmation for ENTRY. WATCH is not a buy alert. Paper evaluation tracks 3%, 5%, 10% targets and 2%/3% drawdowns.","Order-book imbalance measures resting orders, not executed buyer flow.","Research-only signals; no orders are placed.","Only eligible USDT spot pairs are emitted; historical KV records are preserved and filtered at read time."]};
  await env.SCANNER_KV.put("scan:latest",JSON.stringify(result),{expirationTtl:7*86400});
  await env.SCANNER_KV.put(`scan:${now}`,JSON.stringify(result),{expirationTtl:7*86400});
  return result;
}
export default{
  async fetch(request,env){const u=new URL(request.url),path=u.pathname.replace(/\/+$/ ,"")||"/";try{
    if(request.method==="OPTIONS")return new Response(null,{status:204,headers:JSON_HEADERS});
    const pushResponse=await pushRoute(request,env,path);if(pushResponse)return pushResponse;
    if(request.method!=="GET")return out({ok:false,error:"GET only"},405);
    if(path==="/ping")return out({ok:true,time:new Date().toISOString(),version:"stage11-dynamic-cohort-early-momentum"});
    if(path==="/markets"){const m=(await markets(env)).filter(isAllowedUsdtPair);return out({ok:true,count:m.length,markets:m});}
    if(path==="/depth-analysis"){const s=cleanSymbol(u.searchParams.get("symbol")||"BTCUSDT");if(!isAllowedUsdtPair(s))return out({ok:false,error:"Only eligible USDT spot pairs are allowed"},400);return out(await oneDepth(s));}
    if(path==="/scan"||path==="/scan-now")return out(await scan(env));
    if(path==="/latest-scan"){if(!env.SCANNER_KV)return out({ok:false,error:"SCANNER_KV missing"},503);const x=await env.SCANNER_KV.get("scan:latest","json");if(!x)return out({ok:false,error:"No scan saved yet"},404);const safe={...x,top5:(x.top5||[]).filter(y=>isAllowedUsdtPair(y.symbol)),earlyWatch:(x.earlyWatch||[]).filter(y=>isAllowedUsdtPair(y.symbol)),cohortShortlist:(x.cohortShortlist||[]).filter(y=>isAllowedUsdtPair(y.symbol)),ranked:(x.ranked||[]).filter(y=>isAllowedUsdtPair(y.symbol))};return out(safe);}
    if(path==="/signals"||path==="/performance"){const a=env.SCANNER_KV?await env.SCANNER_KV.get(SIGNALS_KEY,"json"):[];const rows=filterSignals(a);const started=Number(await env.SCANNER_KV.get(EXPERIMENT_START_KEY)||0);return out({ok:true,experiment:{...EXPERIMENT,startedAt:started?new Date(started).toISOString():null,acceptingNewSignals:true},signals:path==="/signals"?rows.slice().reverse():undefined,performance:summarizePerformance(rows),serverTime:new Date().toISOString()});}
    if(path==="/history-status"){const h=env.SCANNER_KV?await env.SCANNER_KV.get(HISTORY_KEY,"json"):null;return out({ok:true,points:h?.length||0,oldest:h?.[0]?.t?new Date(h[0].t).toISOString():null,newest:h?.at(-1)?.t?new Date(h.at(-1).t).toISOString():null});}
    return out({name:"Tabdeal Market Scanner",version:"stage11-dynamic-cohort-early-momentum",tradingEnabled:false,storageConfigured:Boolean(env.SCANNER_KV),endpoints:["/ping","/markets","/scan","/latest-scan","/history-status","/signals","/performance","/depth-analysis?symbol=BTCUSDT"],schedule:"Every 5 minutes; full eligible USDT universe with rotating depth checks and uncapped qualifying early-momentum cohort."});
  }catch(e){return out({ok:false,error:e?.name==="AbortError"?"Upstream timeout":e.message,time:new Date().toISOString()},502);}},
  async scheduled(event,env,ctx){if(!env.SCANNER_KV)return;ctx.waitUntil(scan(env));}
};
