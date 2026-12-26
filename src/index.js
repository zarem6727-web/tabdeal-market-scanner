const TABDEAL_API = "https://api1.tabdeal.org/r/api/v1";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" };
const HISTORY_KEY = "scanner:price-history:v3";
const MARKETS_KEY = "scanner:tabdeal-usdt-markets:v1";
const TOP_N = 50;
const SIGNALS_KEY = "paper:signals:v1";
const EXPERIMENT_START_KEY = "paper:experiment-start:early-hunt-v1";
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
const PRIORITY_ASSETS=["BTC","ETH","BNB","SOL","XRP","ADA","DOGE","TRX","TON","AVAX","LINK","DOT","LTC","BCH","ETC","ATOM","NEAR","APT","ARB","OP","SUI","FIL","ICP","UNI","AAVE","MKR","CRV","INJ","SEI","TIA"];
function selectTop50FromTabdeal(symbols){
  const eligible=symbols.filter(isAllowedUsdtPair);
  const priority=new Map(PRIORITY_ASSETS.map((a,i)=>[a,i]));
  return eligible.sort((a,b)=>{
    const aa=assetOf(a),bb=assetOf(b),pa=priority.has(aa)?priority.get(aa):999,pb=priority.has(bb)?priority.get(bb):999;
    return pa-pb||aa.localeCompare(bb);
  }).slice(0,TOP_N).map(symbol=>({symbol,asset:assetOf(symbol)}));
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
  const notChasing=changes.m15!==null&&changes.h1!==null&&changes.m15<=1.8&&changes.h1<=4.0;
  const momentum=changes.m5!==null&&changes.m15!==null&&changes.m5>0&&changes.m15>0&&acceleration>0;
  const reversal=changes.h1!==null&&changes.h1>-1.5&&changes.m15>0&&
    (priorHourMomentum===null||priorHourMomentum<=0||changes.m15>priorHourMomentum/3);
  const previousBook=history.filter(x=>x.imb!==undefined).slice(-1)[0]?.imb;
  const bookStrength=imbalance>=0.08&&(previousBook===undefined||imbalance>Number(previousBook));
  const spreadOK=spread<=0.35;
  // Detect a compact 15-minute range and a close above its prior observed ceiling.
  const recent=history.filter(x=>x.t>=now-15*60_000&&Number(x.p)>0).map(x=>Number(x.p));
  const rangePct=recent.length>=2?((Math.max(...recent)-Math.min(...recent))/Math.min(...recent))*100:null;
  const resistance=recent.length>=2?Math.max(...recent.slice(0,-1)):null;
  const breakout=!!(resistance&&cur.price>resistance*1.0005);
  const compressionExit=!!(rangePct!==null&&rangePct<=0.8&&breakout);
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
  const ready=complete&&momentum&&reversal&&bookStrength&&notChasing&&spreadOK&&structure&&score>=1.8;
  const watch=complete&&spread<=0.6&&notChasing&&score>=0.35&&(momentum||reversal||bookStrength||structure);
  return {...cur,changes,accelerationPctPer5m:acceleration===null?null:Number(acceleration.toFixed(4)),score,
    signal:ready?"ENTRY":watch?"WATCH":"NO_ENTRY",historyReady:complete,
    earlyEntry:{momentum,reversal,bookStrength,notChasing,spreadOK,breakout,compressionExit,rangePct},model:"early-hunt-v2"};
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
      if (x.signal === "ENTRY" && recent.signalType !== "ENTRY") { recent.signalType = x.signal; recent.recommendation = x.signal; recent.entryScore = x.score; recent.promotedAt = now; }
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

async function scan(env){
  if(!env.SCANNER_KV)throw new Error("SCANNER_KV binding is missing");
  const started=Date.now(),all=await markets(env),universe=selectTop50FromTabdeal(all);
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
  const ranked=ok.filter(x=>isAllowedUsdtPair(x.symbol)).map(x=>{
    const prior=kept.filter(h=>h.t<now&&h.prices?.[x.symbol]).map(h=>({t:h.t,p:h.prices[x.symbol].p,imb:h.prices[x.symbol].imb}));return scoreOne(x,prior,now);
  }).sort((a,b)=>b.score-a.score);
  const top5=ranked.filter(x=>x.signal==="ENTRY").slice(0,5);
  const earlyWatch=ranked.filter(x=>x.signal==="WATCH").slice(0,10);
  const paperState=await updatePaperSignals(env,ranked,books,now);
  const paperSignals=paperState.signals;
  const result={ok:true,version:"stage8-early-hunt-usdt",startedAt:new Date(started).toISOString(),completedAt:new Date().toISOString(),durationMs:Date.now()-started,
    universe:{tabdealUsdtMarkets:all.length,selectedTop50:universe.length,depthCheckedThisRun:batch.length,depthSuccess:ok.length,depthFailed:books.length-ok.length,rotationCursor:cursor,selectionBasis:"Selected directly from Tabdeal exchangeInfo: major-asset priority list, then alphabetical order; no external exchange dependency and no volume used in signal scoring."},
    sampling:{interval:"5 minutes",coverage:"up to 48 markets per run; remaining markets rotate into the next run",priceSource:"Tabdeal order-book midpoint (best bid/ask average)",historyPoints:kept.length,historyWindowMinutes:65},
    scoreMethod:"early-hunt-v2: 5m/15m accelerating momentum, 1h reversal signs, order-book buy imbalance, early price location, spread, and observed compression breakout; outcomes at 1h/3h/6h/12h.",experiment:{...EXPERIMENT,startedAt:new Date(paperState.experimentStart).toISOString(),acceptingNewSignals:true},paperPerformance:summarizePerformance(paperSignals),top5,earlyWatch,ranked:ranked.slice(0,30),failures:books.filter(x=>!x.ok),
    notes:["A genuine 1-minute return is unavailable with 5-minute sampling; changes.m1 is null.","The 50-market universe is selected from Tabdeal exchangeInfo using a fixed major-asset priority list and alphabetical fallback; it is not a live liquidity ranking.","5m/15m/1h changes use saved Tabdeal midpoint snapshots.","A candidate is withheld until all three lookback windows have valid history.","Early-hunt model uses 5m/15m acceleration, 1h reversal signs, order-book imbalance, spread, price extension, and observed compression breakout. Paper evaluation tracks 3%, 5%, 10% targets and 2%/3% drawdowns.","Order-book imbalance measures resting orders, not executed buyer flow.","Research-only signals; no orders are placed.","Only eligible USDT spot pairs are emitted; historical KV records are preserved and filtered at read time."]};
  await env.SCANNER_KV.put("scan:latest",JSON.stringify(result),{expirationTtl:7*86400});
  await env.SCANNER_KV.put(`scan:${now}`,JSON.stringify(result),{expirationTtl:7*86400});
  return result;
}
export default{
  async fetch(request,env){const u=new URL(request.url),path=u.pathname.replace(/\/+$/ ,"")||"/";try{
    if(request.method==="OPTIONS")return new Response(null,{status:204,headers:JSON_HEADERS});
    if(request.method!=="GET")return out({ok:false,error:"GET only"},405);
    if(path==="/ping")return out({ok:true,time:new Date().toISOString(),version:"stage8-early-hunt-usdt"});
    if(path==="/markets"){const m=(await markets(env)).filter(isAllowedUsdtPair);return out({ok:true,count:m.length,markets:m});}
    if(path==="/depth-analysis"){const s=cleanSymbol(u.searchParams.get("symbol")||"BTCUSDT");if(!isAllowedUsdtPair(s))return out({ok:false,error:"Only eligible USDT spot pairs are allowed"},400);return out(await oneDepth(s));}
    if(path==="/scan"||path==="/scan-now")return out(await scan(env));
    if(path==="/latest-scan"){if(!env.SCANNER_KV)return out({ok:false,error:"SCANNER_KV missing"},503);const x=await env.SCANNER_KV.get("scan:latest","json");if(!x)return out({ok:false,error:"No scan saved yet"},404);const safe={...x,top5:(x.top5||[]).filter(y=>isAllowedUsdtPair(y.symbol)),earlyWatch:(x.earlyWatch||[]).filter(y=>isAllowedUsdtPair(y.symbol)),ranked:(x.ranked||[]).filter(y=>isAllowedUsdtPair(y.symbol))};return out(safe);}
    if(path==="/signals"||path==="/performance"){const a=env.SCANNER_KV?await env.SCANNER_KV.get(SIGNALS_KEY,"json"):[];const rows=filterSignals(a);const started=Number(await env.SCANNER_KV.get(EXPERIMENT_START_KEY)||0);return out({ok:true,experiment:{...EXPERIMENT,startedAt:started?new Date(started).toISOString():null,acceptingNewSignals:true},signals:path==="/signals"?rows.slice().reverse():undefined,performance:summarizePerformance(rows),serverTime:new Date().toISOString()});}
    if(path==="/history-status"){const h=env.SCANNER_KV?await env.SCANNER_KV.get(HISTORY_KEY,"json"):null;return out({ok:true,points:h?.length||0,oldest:h?.[0]?.t?new Date(h[0].t).toISOString():null,newest:h?.at(-1)?.t?new Date(h.at(-1).t).toISOString():null});}
    return out({name:"Tabdeal Market Scanner",version:"stage8-early-hunt-usdt",tradingEnabled:false,storageConfigured:Boolean(env.SCANNER_KV),endpoints:["/ping","/markets","/scan","/latest-scan","/history-status","/signals","/performance","/depth-analysis?symbol=BTCUSDT"],schedule:"Every 5 minutes; early-hunt-v2 lookbacks: 5m, 15m, 1h."});
  }catch(e){return out({ok:false,error:e?.name==="AbortError"?"Upstream timeout":e.message,time:new Date().toISOString()},502);}},
  async scheduled(event,env,ctx){if(!env.SCANNER_KV)return;ctx.waitUntil(scan(env));}
};
