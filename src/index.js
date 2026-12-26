const TABDEAL_API = "https://api1.tabdeal.org/r/api/v1";
const OKX_API = "https://www.okx.com/api/v5/market";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const HISTORY_KEY = "scanner:price-history:v3";
const MARKETS_KEY = "scanner:tabdeal-usdt-markets:v1";
const UNIVERSE_KEY = "scanner:top50-universe:v1";
const TOP_N = 50;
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
  if(!force){const cached=await env.SCANNER_KV.get(MARKETS_KEY,"json").catch(()=>null);if(Array.isArray(cached)&&cached.length)return cached;}
  const r=await tabdeal("exchangeInfo",12000);if(!r.ok)throw new Error(`Tabdeal exchangeInfo HTTP ${r.status}`);
  const list=rowsOf(r.data).filter(m=>{const s=String(m.symbol||"").toUpperCase(),q=String(m.quoteAsset||m.quoteCurrency||"").toUpperCase();return(q==="USDT"||s.endsWith("USDT")||s.endsWith("_USDT"))&&(!m.status||String(m.status).toUpperCase()==="TRADING");}).map(m=>String(m.symbol).toUpperCase());
  if(list.length)await env.SCANNER_KV.put(MARKETS_KEY,JSON.stringify(list),{expirationTtl:3600});
  return list;
}
async function externalTop50(env,symbols,force=false){
  if(!force){const cached=await env.SCANNER_KV.get(UNIVERSE_KEY,"json").catch(()=>null);if(Array.isArray(cached)&&cached.length)return cached;}
  const r=await getJson(`${OKX_API}/tickers?instType=SPOT`,12000);if(!r.ok||r.data?.code!=="0"||!Array.isArray(r.data?.data))throw new Error(`OKX ticker ranking unavailable HTTP ${r.status}`);
  const allowed=new Map(symbols.map(s=>[s.replace(/[_-]?USDT$/i,"").toUpperCase(),s]));const seen=new Set();
  const list=r.data.data.map(x=>{const m=String(x.instId||"").match(/^([A-Z0-9]+)-USDT$/);if(!m)return null;const asset=m[1],symbol=allowed.get(asset),qv=Number(x.volCcy24h);if(!symbol||seen.has(asset)||!Number.isFinite(qv)||qv<=0)return null;seen.add(asset);return{symbol,asset,externalQuoteTurnover24h:qv};}).filter(Boolean).sort((a,b)=>b.externalQuoteTurnover24h-a.externalQuoteTurnover24h).slice(0,TOP_N);
  if(list.length)await env.SCANNER_KV.put(UNIVERSE_KEY,JSON.stringify(list),{expirationTtl:900});
  return list;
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
  // With a 5-minute sampling interval, a genuine 1-minute return cannot be measured.
  const windows=[{k:"m5",ms:300000,tol:180000},{k:"m15",ms:900000,tol:240000},{k:"h1",ms:3600000,tol:480000}];
  const changes={m1:null};for(const w of windows){const p=nearest(history,now-w.ms,w.tol);changes[w.k]=p?pct(cur.price,p.p):null;}
  const complete=[changes.m5,changes.m15,changes.h1].every(v=>v!==null);
  const acceleration=changes.m5!==null&&changes.m15!==null?changes.m5-(changes.m15/3):null;
  const spreadPenalty=Math.min(8,Math.max(0,(cur.spreadPct||0)*4));
  const raw=(changes.m5??0)*1.8+(changes.m15??0)*0.9+(changes.h1??0)*0.2+(acceleration??0)*1.2+(cur.imbalance??0)*5-spreadPenalty;
  const score=Number(raw.toFixed(3));
  const bullish=complete&&changes.m5>0&&changes.m15>0&&cur.imbalance>0&&cur.spreadPct<=0.8&&score>0;
  return{...cur,changes,accelerationPctPer5m:acceleration===null?null:Number(acceleration.toFixed(4)),score,signal:bullish?"BULLISH_CANDIDATE":"WATCH",historyReady:complete};
}
async function scan(env){
  if(!env.SCANNER_KV)throw new Error("SCANNER_KV binding is missing");
  const started=Date.now(),all=await markets(env),universe=await externalTop50(env,all);
  if(!universe.length)throw new Error("No matching USDT markets found");
  // Rotate through the 50-market universe: 48 depth calls per run, covering all 50 over two runs.
  const cursorKey="scanner:rotation-cursor:v1",cursor=Number(await env.SCANNER_KV.get(cursorKey)||0)%universe.length;
  const batch=Array.from({length:Math.min(DEPTHS_PER_SCAN,universe.length)},(_,i)=>universe[(cursor+i)%universe.length]);
  await env.SCANNER_KV.put(cursorKey,String((cursor+batch.length)%universe.length),{expirationTtl:7*86400});
  const books=await mapLimit(batch,6,x=>oneDepth(x.symbol)),ok=books.filter(x=>x.ok),now=Date.now();
  const old=await env.SCANNER_KV.get(HISTORY_KEY,"json").catch(()=>null),history=Array.isArray(old)?old:[];
  const snapshot={t:now,prices:Object.fromEntries(ok.map(x=>[x.symbol,{p:x.price,imb:x.imbalance,spread:x.spreadPct}]))};
  history.push(snapshot);const kept=history.filter(x=>x.t>=now-65*60*1000).slice(-20);
  await env.SCANNER_KV.put(HISTORY_KEY,JSON.stringify(kept),{expirationTtl:3*86400});
  const ranked=ok.filter(x=>!STABLE.has(x.symbol.replace(/[_-]?USDT$/i,"").toUpperCase())).map(x=>{
    const prior=kept.filter(h=>h.t<now&&h.prices?.[x.symbol]).map(h=>({t:h.t,p:h.prices[x.symbol].p}));return scoreOne(x,prior,now);
  }).sort((a,b)=>b.score-a.score);
  const top5=ranked.filter(x=>x.signal==="BULLISH_CANDIDATE").slice(0,5);
  const result={ok:true,version:"stage6.2-top50-5min",startedAt:new Date(started).toISOString(),completedAt:new Date().toISOString(),durationMs:Date.now()-started,
    universe:{tabdealUsdtMarkets:all.length,externalMatchedTop50:universe.length,depthCheckedThisRun:batch.length,depthSuccess:ok.length,depthFailed:books.length-ok.length,rotationCursor:cursor,selectionBasis:"OKX external 24h USDT spot turnover selects the 50-market universe only; it is not used in signal scoring."},
    sampling:{interval:"5 minutes",coverage:"48 markets per run; remaining markets rotate into the next run",priceSource:"Tabdeal order-book midpoint (best bid/ask average)",historyPoints:kept.length,historyWindowMinutes:65},
    scoreMethod:"5m/15m/1h momentum + 5m acceleration + Tabdeal order-book imbalance - spread penalty; no volume indicator.",top5,ranked:ranked.slice(0,30),failures:books.filter(x=>!x.ok),
    notes:["A genuine 1-minute return is unavailable with 5-minute sampling; changes.m1 is null.","5m/15m/1h changes use saved Tabdeal midpoint snapshots.","A candidate is withheld until all three lookback windows have valid history.","Order-book imbalance measures resting orders, not executed buyer flow.","Research-only signals; no orders are placed."]};
  await env.SCANNER_KV.put("scan:latest",JSON.stringify(result),{expirationTtl:7*86400});
  await env.SCANNER_KV.put(`scan:${now}`,JSON.stringify(result),{expirationTtl:7*86400});
  return result;
}
export default{
  async fetch(request,env){const u=new URL(request.url),path=u.pathname.replace(/\/+$/ ,"")||"/";try{
    if(request.method!=="GET")return out({ok:false,error:"GET only"},405);
    if(path==="/ping")return out({ok:true,time:new Date().toISOString(),version:"stage6.2-top50-5min"});
    if(path==="/markets"){const m=await markets(env);return out({ok:true,count:m.length,markets:m});}
    if(path==="/depth-analysis"){const s=cleanSymbol(u.searchParams.get("symbol")||"BTCUSDT");return out(await oneDepth(s));}
    if(path==="/scan"||path==="/scan-now")return out(await scan(env));
    if(path==="/latest-scan"){if(!env.SCANNER_KV)return out({ok:false,error:"SCANNER_KV missing"},503);const x=await env.SCANNER_KV.get("scan:latest","json");return out(x||{ok:false,error:"No scan saved yet"},x?200:404);}
    if(path==="/history-status"){const h=env.SCANNER_KV?await env.SCANNER_KV.get(HISTORY_KEY,"json"):null;return out({ok:true,points:h?.length||0,oldest:h?.[0]?.t?new Date(h[0].t).toISOString():null,newest:h?.at(-1)?.t?new Date(h.at(-1).t).toISOString():null});}
    return out({name:"Tabdeal Market Scanner",version:"stage6.2-top50-5min",tradingEnabled:false,storageConfigured:Boolean(env.SCANNER_KV),endpoints:["/ping","/markets","/scan","/latest-scan","/history-status","/depth-analysis?symbol=BTCUSDT"],schedule:"Every 5 minutes; lookbacks: 5m, 15m, 1h."});
  }catch(e){return out({ok:false,error:e?.name==="AbortError"?"Upstream timeout":e.message,time:new Date().toISOString()},502);}},
  async scheduled(event,env,ctx){if(!env.SCANNER_KV)return;ctx.waitUntil(scan(env));}
};
