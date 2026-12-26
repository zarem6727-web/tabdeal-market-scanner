const TABDEAL_API = "https://api1.tabdeal.org/r/api/v1";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS" };
const HISTORY_KEY = "scanner:price-history:v3";
const MARKETS_KEY = "scanner:tabdeal-usdt-markets:v1";
const TOP_N = 50;
const SIGNALS_KEY = "paper:signals:v1";
const EXPERIMENT_START_KEY = "paper:experiment-start:v1";
const EXPERIMENT = { target1: 3, target2: 5, target10Legacy: 10, target15Legacy: 15, stop: -5, horizonsHours: [1,3,6,12,24,48], days: 7 };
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
function assetOf(symbol){return String(symbol).toUpperCase().replace(/[_-]?USDT$/i,"");}
const PRIORITY_ASSETS=["BTC","ETH","BNB","SOL","XRP","ADA","DOGE","TRX","TON","AVAX","LINK","DOT","LTC","BCH","ETC","ATOM","NEAR","APT","ARB","OP","SUI","FIL","ICP","UNI","AAVE","MKR","CRV","INJ","SEI","TIA"];
function selectTop50FromTabdeal(symbols){
  const eligible=symbols.filter(s=>!STABLE.has(assetOf(s)));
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

async function updatePaperSignals(env, ranked, books, now) {
  let experimentStart = Number(await env.SCANNER_KV.get(EXPERIMENT_START_KEY) || 0);
  if (!experimentStart) { experimentStart = now; await env.SCANNER_KV.put(EXPERIMENT_START_KEY, String(now), { expirationTtl: 30 * 86400 }); }
  const experimentEnd = experimentStart + EXPERIMENT.days * 86400_000;
  const saved = await env.SCANNER_KV.get(SIGNALS_KEY, "json").catch(() => null);
  const signals = Array.isArray(saved) ? saved : [];
  const bySymbol = new Map(books.filter(x => x.ok).map(x => [x.symbol, x]));
  // Capture every qualifying candidate once; retain all signals, including those that later fail.
  for (const x of ranked.filter(x => x.signal === "BULLISH_CANDIDATE")) {
    const recent = signals.find(z => z.symbol === x.symbol && !z.closedAt && now - z.issuedAt < 6 * 3600_000);
    if (!recent) signals.push({ id: `${x.symbol}:${now}`, symbol: x.symbol, asset: assetOf(x.symbol), issuedAt: now,
      entryAsk: x.bestAsk, entryMid: x.price, entryBid: x.bestBid, spreadPct: x.spreadPct,
      signalType: "BUY", target3At: null, target5At: null, target10At: null, target15At: null, stop5At: null,
      target3Pct: 3, target5Pct: 5, stopPct: -5, observations: 0, mfePct: 0, maePct: 0,
      status: "ACTIVE", tradeStatus: "OPEN", exitIssuedAt: null, exitReason: null, outcomes: {} });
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
    if (ret >= 3 && !z.target3At) z.target3At = now;
    if (ret >= 5 && !z.target5At) z.target5At = now;
    if (ret >= 10 && !z.target10At) z.target10At = now;
    if (ret >= 15 && !z.target15At) z.target15At = now;
    if (ret <= -5 && !z.stop5At) z.stop5At = now;
    const momentum = ranked.find(x => x.symbol === z.symbol);
    if (!z.exitIssuedAt && (ret >= 5 || ret <= -5 || (momentum && momentum.signal !== "BULLISH_CANDIDATE" && momentum.score <= 0))) {
      z.exitIssuedAt = now;
      z.exitPriceBid = q.bestBid;
      z.exitReturnPct = Number(ret.toFixed(4));
      z.exitReason = ret >= 5 ? "TAKE_PROFIT_5" : ret <= -5 ? "STOP_LOSS_5" : "MOMENTUM_WEAKENED";
      z.tradeStatus = "EXIT_SIGNALLED";
    }
    for (const h of EXPERIMENT.horizonsHours) {
      const key = `${h}h`;
      if (elapsed >= h * 3600_000 && !z.outcomes[key]) z.outcomes[key] = { elapsedMs: elapsed, bid: q.bestBid, grossPct: Number(ret.toFixed(4)),
        target3Reached: !!z.target3At, target5Reached: !!z.target5At,
        target10Reached: !!z.target10At, target15Reached: !!z.target15At, stop5Reached: !!z.stop5At,
        mfePct: Number(z.mfePct.toFixed(4)), maePct: Number(z.maePct.toFixed(4)), completedAt: now };
    }
    if (z.outcomes["48h"]) z.status = "COMPLETE";
  }
  const cutoff = now - 10 * 86400_000;
  const kept = signals.filter(z => z.issuedAt >= cutoff).slice(-500);
  await env.SCANNER_KV.put(SIGNALS_KEY, JSON.stringify(kept), { expirationTtl: 14 * 86400 });
  return { signals: kept, experimentStart, experimentEnd, acceptingNewSignals: true };
}
function summarizePerformance(signals) {
  const result = { total: signals.length, active: signals.filter(x=>x.status==="ACTIVE").length, completed: signals.filter(x=>x.status==="COMPLETE").length, horizons: {} };
  for (const h of EXPERIMENT.horizonsHours) {
    const rows = signals.filter(x=>x.outcomes?.[`${h}h`]).map(x=>x.outcomes[`${h}h`]);
    const avg = rows.length ? rows.reduce((a,x)=>a+x.grossPct,0)/rows.length : null;
    const wins = rows.filter(x=>x.grossPct>0).length;
    result.horizons[`${h}h`] = { count: rows.length, positive: wins, negative: rows.filter(x=>x.grossPct<0).length,
      winRatePct: rows.length ? Number((wins/rows.length*100).toFixed(2)) : null,
      target3: rows.filter(x=>x.target3Reached).length, target5: rows.filter(x=>x.target5Reached).length,
      target10: rows.filter(x=>x.target10Reached).length, target15: rows.filter(x=>x.target15Reached).length,
      stop5: rows.filter(x=>x.stop5Reached).length, averageGrossPct: avg===null?null:Number(avg.toFixed(4)) };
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
  const ranked=ok.filter(x=>!STABLE.has(x.symbol.replace(/[_-]?USDT$/i,"").toUpperCase())).map(x=>{
    const prior=kept.filter(h=>h.t<now&&h.prices?.[x.symbol]).map(h=>({t:h.t,p:h.prices[x.symbol].p}));return scoreOne(x,prior,now);
  }).sort((a,b)=>b.score-a.score);
  const top5=ranked.filter(x=>x.signal==="BULLISH_CANDIDATE").slice(0,5).map(x=>({...x,
    signalType:"BUY", recommendation:"BUY_SPOT", issuedAt:now, entryAsk:x.bestAsk,
    target1Price:Number((x.bestAsk*1.03).toPrecision(12)), target2Price:Number((x.bestAsk*1.05).toPrecision(12)),
    stopPrice:Number((x.bestAsk*0.95).toPrecision(12)), riskReward1:0.6, riskReward2:1,
    executionNote:"سیگنال پیشنهادی خرید اسپات؛ قیمت ورود بر اساس Ask زمان اسکن است. قبل از تصمیم، قیمت و کارمزد را بررسی کن."}));
  const paperState=await updatePaperSignals(env,ranked,books,now);
  const paperSignals=paperState.signals;
  const exitSignals=paperSignals.filter(z=>z.exitIssuedAt && z.exitIssuedAt>=now-6*60*1000).map(z=>({
    symbol:z.symbol,asset:z.asset,signalType:"SELL_EXIT",recommendation:"SELL_OR_CLOSE_SPOT",issuedAt:z.exitIssuedAt,
    entryAsk:z.entryAsk,exitBid:z.exitPriceBid,returnPct:z.exitReturnPct,reason:z.exitReason,
    message:z.exitReason==="TAKE_PROFIT_5"?"هدف سود ۵٪ لمس شد؛ بررسی خروج و حفظ سود.":z.exitReason==="STOP_LOSS_5"?"حد افت ۵٪ لمس شد؛ بررسی خروج و کنترل ریسک.":"شتاب صعودی تضعیف شد؛ بررسی خروج از موقعیت."}));
  const result={ok:true,version:"stage6.6-live-buy-sell",startedAt:new Date(started).toISOString(),completedAt:new Date().toISOString(),durationMs:Date.now()-started,
    universe:{tabdealUsdtMarkets:all.length,selectedTop50:universe.length,depthCheckedThisRun:batch.length,depthSuccess:ok.length,depthFailed:books.length-ok.length,rotationCursor:cursor,selectionBasis:"Selected directly from Tabdeal exchangeInfo: major-asset priority list, then alphabetical order; no external exchange dependency and no volume used in signal scoring."},
    sampling:{interval:"5 minutes",coverage:"up to 48 markets per run; remaining markets rotate into the next run",priceSource:"Tabdeal order-book midpoint (best bid/ask average)",historyPoints:kept.length,historyWindowMinutes:65},
    scoreMethod:"5m/15m/1h momentum + 5m acceleration + Tabdeal order-book imbalance - spread penalty; no volume indicator.",signalRules:{buy:"Positive 5m and 15m momentum, positive order-book imbalance, spread <= 0.8%, positive score and complete history.",target1Pct:3,target2Pct:5,stopLossPct:-5,exit:"Target/stop touched or momentum weakens with non-positive score."},experiment:{...EXPERIMENT,startedAt:new Date(paperState.experimentStart).toISOString(),endsAt:new Date(paperState.experimentEnd).toISOString(),acceptingNewSignals:true,signalMode:"LIVE_BUY_SELL_ALERTS_WITH_CONTINUOUS_PAPER_TRACKING"},paperPerformance:summarizePerformance(paperSignals),top5,exitSignals,ranked:ranked.slice(0,30),failures:books.filter(x=>!x.ok),
    notes:["A genuine 1-minute return is unavailable with 5-minute sampling; changes.m1 is null.","The 50-market universe is selected from Tabdeal exchangeInfo using a fixed major-asset priority list and alphabetical fallback; it is not a live liquidity ranking.","5m/15m/1h changes use saved Tabdeal midpoint snapshots.","A candidate is withheld until all three lookback windows have valid history.","Order-book imbalance measures resting orders, not executed buyer flow.","Live signal alerts are displayed; no orders are placed. Historical paper tracking remains enabled."]};
  await env.SCANNER_KV.put("scan:latest",JSON.stringify(result),{expirationTtl:7*86400});
  await env.SCANNER_KV.put(`scan:${now}`,JSON.stringify(result),{expirationTtl:7*86400});
  return result;
}
export default{
  async fetch(request,env){const u=new URL(request.url),path=u.pathname.replace(/\/+$/ ,"")||"/";try{
    if(request.method==="OPTIONS")return new Response(null,{status:204,headers:JSON_HEADERS});
    if(request.method!=="GET")return out({ok:false,error:"GET only"},405);
    if(path==="/ping")return out({ok:true,time:new Date().toISOString(),version:"stage6.6-live-buy-sell"});
    if(path==="/markets"){const m=await markets(env);return out({ok:true,count:m.length,markets:m});}
    if(path==="/depth-analysis"){const s=cleanSymbol(u.searchParams.get("symbol")||"BTCUSDT");return out(await oneDepth(s));}
    if(path==="/scan"||path==="/scan-now")return out(await scan(env));
    if(path==="/latest-scan"){if(!env.SCANNER_KV)return out({ok:false,error:"SCANNER_KV missing"},503);const x=await env.SCANNER_KV.get("scan:latest","json");return out(x||{ok:false,error:"No scan saved yet"},x?200:404);}
    if(path==="/live-signals"){const x=env.SCANNER_KV?await env.SCANNER_KV.get("scan:latest","json"):null;const ageMs=x?.completedAt?Date.now()-Date.parse(x.completedAt):Infinity;const fresh=ageMs>=0&&ageMs<=12*60*1000;const signals=fresh?[...(x?.top5||[]),...(x?.exitSignals||[])]:[];return out({ok:true,mode:"LIVE_BUY_SELL_SIGNAL_DISPLAY",signals,buys:fresh?(x?.top5||[]):[],exits:fresh?(x?.exitSignals||[]):[],scannedAt:x?.completedAt||null,ageMs:Number.isFinite(ageMs)?ageMs:null,isFresh:fresh,serverTime:new Date().toISOString(),note:fresh?"Research alerts only; no orders are placed.":"Latest scan is stale; no active signal is shown."});}
    if(path==="/signals"||path==="/performance"){const a=env.SCANNER_KV?await env.SCANNER_KV.get(SIGNALS_KEY,"json"):[];const rows=Array.isArray(a)?a:[];const started=Number(await env.SCANNER_KV.get(EXPERIMENT_START_KEY)||0);return out({ok:true,experiment:{...EXPERIMENT,startedAt:started?new Date(started).toISOString():null,endsAt:started?new Date(started+EXPERIMENT.days*86400000).toISOString():null},signals:path==="/signals"?rows.slice().reverse():undefined,performance:summarizePerformance(rows),serverTime:new Date().toISOString()});}
    if(path==="/history-status"){const h=env.SCANNER_KV?await env.SCANNER_KV.get(HISTORY_KEY,"json"):null;return out({ok:true,points:h?.length||0,oldest:h?.[0]?.t?new Date(h[0].t).toISOString():null,newest:h?.at(-1)?.t?new Date(h.at(-1).t).toISOString():null});}
    return out({name:"Tabdeal Market Scanner",version:"stage6.6-live-buy-sell",tradingEnabled:false,storageConfigured:Boolean(env.SCANNER_KV),endpoints:["/ping","/markets","/scan","/latest-scan","/history-status","/live-signals","/signals","/performance","/depth-analysis?symbol=BTCUSDT"],schedule:"Every 5 minutes; live BUY/SELL alerts; lookbacks: 5m, 15m, 1h."});
  }catch(e){return out({ok:false,error:e?.name==="AbortError"?"Upstream timeout":e.message,time:new Date().toISOString()},502);}},
  async scheduled(event,env,ctx){if(!env.SCANNER_KV)return;ctx.waitUntil(scan(env));}
};
