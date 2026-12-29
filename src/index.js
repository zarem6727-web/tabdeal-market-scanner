import { onRequest as agahQuote } from './api/agah-quote.js';
import { onRequest as tsetmcQuote } from './api/tsetmc-quote.js';
import { onRequest as tsetmcDiagnostic } from './api/tsetmc-diagnostic.js';
import { onRequest as xautQuote } from './api/xaut-quote.js';
import { onRequest as cryptoQuote } from './api/crypto-quote.js';
import { onRequest as tabdealSpotMarkets } from './api/tabdeal-spot-markets.js';
import { onRequest as tabdealSpotQuote } from './api/tabdeal-spot-quote.js';
import { onRequest as tabdealFuturesMarkets } from './api/tabdeal-futures-markets.js';
import { onRequest as tabdealFuturesQuote } from './api/tabdeal-futures-quote.js';

const PORTFOLIO_API_ROUTES = new Map([
  ['/api/agah-quote', agahQuote],
  ['/api/tsetmc-quote', tsetmcQuote],
  ['/api/tsetmc-diagnostic', tsetmcDiagnostic],
  ['/api/xaut-quote', xautQuote],
  ['/api/crypto-quote', cryptoQuote],
  ['/api/tabdeal-spot-markets', tabdealSpotMarkets],
  ['/api/tabdeal-spot-quote', tabdealSpotQuote],
  ['/api/tabdeal-futures-markets', tabdealFuturesMarkets],
  ['/api/tabdeal-futures-quote', tabdealFuturesQuote],
]);

const GATE='https://api.gateio.ws/api/v4';
const TABDEAL='https://api1.tabdeal.org';
const JSON_HEADERS={"content-type":"application/json; charset=utf-8","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-methods":"GET, POST, OPTIONS","access-control-allow-headers":"content-type"};
const STATE_KEY='scanner:state:stage27-price-race-evaluation-v1';
const BASELINE_TTL_MS=7*86400000, QUALIFICATION_MS=15*60000, QUALIFICATION_PCT=5, COHORT_TTL_MS=24*3600000;
const PRICE_HISTORY_LIMIT=180, RANK_HISTORY_LIMIT=1440;
const EVAL_HORIZONS=[15,30,60,180,360,720,1440].map(minutes=>({minutes,ms:minutes*60000}));
const MAX_SIGNAL_EVENTS=500;
let marketMemory=null,marketMemoryAt=0,marketMemoryMeta=null;
const STABLE=new Set(['USDT','USDC','BUSD','FDUSD','TUSD','DAI','USDE','USDP','PYUSD','USDD','EURC','XAUT','PAXG']);
function out(data,status=200){return new Response(JSON.stringify(data,null,2),{status,headers:JSON_HEADERS});}
function canonical(s){s=String(s||'').trim().toUpperCase().replace(/_/g,'-');return s.endsWith('-USDT')?s:(s.endsWith('USDT')?s.slice(0,-4)+'-USDT':s);}
function assetOf(s){return canonical(s).replace(/-USDT$/,'');}
function isAllowedUsdtPair(s){const c=canonical(s);const a=assetOf(c);return /^[A-Z0-9]+-USDT$/.test(c)&&!!a&&!STABLE.has(a);}
function pct(now,old){return old>0?(now/old-1)*100:null;}
async function getJson(url,label,timeout=15000){
 const c=new AbortController(),t=setTimeout(()=>c.abort(),timeout);
 try{const r=await fetch(url,{headers:{accept:'application/json'},signal:c.signal});let d;try{d=await r.json();}catch{d=null;}if(!r.ok)throw new Error(`${label} HTTP ${r.status}`);return d;}
 finally{clearTimeout(t);}
}
function tabdealRows(payload){const root=payload?.data??payload?.result??payload;if(Array.isArray(root))return root;for(const k of ['symbols','markets','data','list'])if(Array.isArray(root?.[k]))return root[k];return [];}
function tabdealBaseAsset(row){
 const base=String(row?.baseAsset??row?.baseCurrency??row?.base??'').trim().toUpperCase();if(base&&/^[A-Z0-9]{1,20}$/.test(base))return base;
 const raw=String(row?.symbol??row?.tabdealSymbol??'').trim().toUpperCase();if(raw.includes('_'))return raw.split('_')[0].replace(/[^A-Z0-9]/g,'');
 for(const q of ['USDT','USDC','IRT','BTC','ETH','BNB','TRX','TON','DAI'])if(raw.endsWith(q)&&raw.length>q.length)return raw.slice(0,-q.length).replace(/[^A-Z0-9]/g,'');return '';
}
function tabdealRowActive(row){const status=String(row?.status??row?.state??'').toUpperCase();if(['HALT','BREAK','END_OF_DAY','CLOSE','CLOSED','DISABLED','INACTIVE','DELISTED'].includes(status))return false;if(row?.enableTrading===false||row?.isSpotTradingAllowed===false||row?.active===false)return false;return true;}
function tabdealQuoteAsset(row){const q=String(row?.quoteAsset??row?.quoteCurrency??row?.quoteCoin??row?.quote??'').trim().toUpperCase();if(q)return q;const raw=String(row?.symbol??row?.tabdealSymbol??'').trim().toUpperCase().replace(/_/g,'');for(const x of ['USDT','USDC','IRT','BTC','ETH','BNB','TRX','TON','DAI'])if(raw.endsWith(x)&&raw.length>x.length)return x;return '';}
function tabdealMarketSymbol(row){const raw=String(row?.symbol??row?.tabdealSymbol??'').trim().toUpperCase();if(raw)return canonical(raw);const b=tabdealBaseAsset(row),q=tabdealQuoteAsset(row);return b&&q?canonical(b+q):'';}
async function tabdealAssets(){
 const payload=await getJson(`${TABDEAL}/r/api/v1/exchangeInfo`,'Tabdeal exchangeInfo');const rows=tabdealRows(payload);if(!rows.length)throw new Error('فهرست بازارهای تبدیل خالی یا با ساختار ناشناخته است.');
 const activeMarketRows=[],allMarketRows=[];
 for(const row of rows){if(!row||typeof row!=='object')continue;const asset=tabdealBaseAsset(row);if(!asset||STABLE.has(asset))continue;const active=tabdealRowActive(row);const m={baseAsset:asset,quoteAsset:tabdealQuoteAsset(row)||null,symbol:String(row?.symbol??row?.tabdealSymbol??'')||null,status:row?.status??row?.state??null,active};allMarketRows.push(m);if(active)activeMarketRows.push(m);}
 const usdt=activeMarketRows.filter(x=>x.quoteAsset==='USDT').map(x=>tabdealMarketSymbol(x)).filter(x=>x&&isAllowedUsdtPair(x));const list=[...new Set(usdt)].sort();
 if(list.length<50)throw new Error(`فهرست فعال Spot-USDT تبدیل ناقص به نظر می‌رسد؛ فقط ${list.length} بازار معتبر شناسایی شد.`);
 return {list,rawMarkets:rows.length,activeMarketRows,allMarketRows};
}
async function markets(force=false){
 if(!force&&Array.isArray(marketMemory)&&marketMemory.length&&Date.now()-marketMemoryAt<5*60000)return marketMemory;
 const d=await tabdealAssets();marketMemory=d.list;marketMemoryAt=Date.now();marketMemoryMeta={source:'Tabdeal exchangeInfo',tabdealMarkets:d.rawMarkets,tabdealActiveMarkets:d.activeMarketRows.length,tabdealActiveUsdtMarkets:d.list.length,selectionBasis:'تمام بازارهای فعال Spot-USDT تبدیل؛ مستقل از پوشش منبع قیمت.'};return marketMemory;
}
async function gateTickerSnapshots(universe){
 const payload=await getJson(`${GATE}/spot/tickers`,'Gate.io spot tickers',20000);
 if(!Array.isArray(payload)||!payload.length)throw new Error('Gate.io پاسخ معتبر و غیرخالی برای تیکرهای اسپات برنگرداند.');
 const map=new Map();
 for(const row of payload){const symbol=canonical(row?.currency_pair??'');const price=Number(row?.last);if(!isAllowedUsdtPair(symbol)||!(price>0)||!Number.isFinite(price))continue;map.set(symbol,{symbol,price,source:'Gate.io',exchangeTime:null});}
 const eligible=new Set(universe),prices=[...map.values()].filter(x=>eligible.has(x.symbol));
 return {prices,health:{source:'Gate.io Spot REST',endpoint:'/api/v4/spot/tickers',tickerRows:payload.length,spotUsdtTickers:map.size,universeSize:universe.length,priceSymbols:prices.length,priceMissing:Math.max(0,universe.length-prices.length),sourceCount:1,otherPriceSourcesUsed:false}};
}
function nearest(history,target,tolerance){let best=null,delta=Infinity;for(const p of history){const d=Math.abs(p.t-target);if(d<delta){delta=d;best=p;}}return best&&delta<=tolerance?best:null;}
function round(v,n=4){return v===null||v===undefined||!Number.isFinite(Number(v))?null:Number(Number(v).toFixed(n));}
function makeSignalId(symbol,at){return `${symbol.replace(/[^A-Z0-9-]/g,'')}:${at}`;}
function createSignal(item,price,now){
 const id=makeSignalId(item.symbol,item.qualifiedAt||now);
 return {id,symbol:item.symbol,source:'Gate.io Spot',signalAt:item.qualifiedAt||now,signalPrice:Number(item.qualifiedPrice||price),baselineAt:item.baselineAt,baselinePrice:Number(item.baselinePrice),growthFromBaselinePct:round(pct(Number(item.qualifiedPrice||price),Number(item.baselinePrice))),firstTop10Rank:null,firstTop10At:null,change5mAtSignal:item.change5mPct??null,change15mAtSignal:item.change15mPct??null,peakPrice:Number(item.qualifiedPrice||price),troughPrice:Number(item.qualifiedPrice||price),mfePct:0,maePct:0,lastPrice:Number(price),lastSeenAt:now,observations:0,checkpoints:{},status:'PENDING',dataGaps:[]};
}
function updateSignalEvaluation(event,price,now){
 if(!(price>0))return;
 event.lastPrice=price;event.lastSeenAt=now;event.observations=Number(event.observations||0)+1;
 if(price>Number(event.peakPrice||0))event.peakPrice=price;
 if(!(Number(event.troughPrice)>0)||price<Number(event.troughPrice))event.troughPrice=price;
 event.mfePct=round(Math.max(Number(event.mfePct||0),pct(Number(event.peakPrice),Number(event.signalPrice))||0));
 event.maePct=round(Math.min(Number(event.maePct||0),pct(Number(event.troughPrice),Number(event.signalPrice))||0));
 const elapsed=now-Number(event.signalAt);
 for(const h of EVAL_HORIZONS){
  const key=`${h.minutes}m`;
  if(!event.checkpoints[key]&&elapsed>=h.ms){
   event.checkpoints[key]={targetMinutes:h.minutes,actualMinutes:round(elapsed/60000,2),at:now,price,returnPct:round(pct(price,Number(event.signalPrice))),mfePct:event.mfePct,maePct:event.maePct};
  }
 }
 event.status=event.checkpoints['1440m']?'COMPLETE':'PENDING';
}
function summarizeEvaluations(events,now){
 const horizons=EVAL_HORIZONS.map(h=>{const key=`${h.minutes}m`,ready=events.filter(e=>e.checkpoints?.[key]);const returns=ready.map(e=>Number(e.checkpoints[key].returnPct)).filter(Number.isFinite);return {horizonMinutes:h.minutes,completed:ready.length,pending:events.filter(e=>!e.checkpoints?.[key]).length,averageReturnPct:returns.length?round(returns.reduce((a,b)=>a+b,0)/returns.length):null,positive:returns.filter(x=>x>0).length,negative:returns.filter(x=>x<0).length};});
 const closed=events.filter(e=>e.status==='COMPLETE');
 return {totalSignals:events.length,pending24h:events.filter(e=>e.status!=='COMPLETE').length,completed24h:closed.length,averageMfePct:events.length?round(events.reduce((a,e)=>a+Number(e.mfePct||0),0)/events.length):null,averageMaePct:events.length?round(events.reduce((a,e)=>a+Number(e.maePct||0),0)/events.length):null,horizons,successRate:null,successDefinition:'هنوز آستانه موفقیت/شکست با کاربر تعیین نشده؛ فعلاً بازده خام و MFE/MAE گزارش می‌شود.',updatedAt:new Date(now).toISOString()};
}
async function scan(env){
 if(!env.SCANNER_KV)throw new Error('SCANNER_KV binding is missing');
 const started=Date.now(),now=started;
 const universe=await markets();
 const ticks=await gateTickerSnapshots(universe);
 const prices=ticks.prices,priceMap=new Map(prices.map(x=>[x.symbol,x.price]));
 const previous=await env.SCANNER_KV.get(STATE_KEY,'json').catch(()=>null);
 const baselines={...(previous?.baselines||{})},cohort={...(previous?.cohort||{})};
 const history=Array.isArray(previous?.priceHistory)?previous.priceHistory:[];
 const rankHistory=Array.isArray(previous?.rankHistory)?previous.rankHistory:[];
 const signalEvents=Array.isArray(previous?.signalEvents)?previous.signalEvents:[];
 const eventIds=new Set(signalEvents.map(e=>e.id));
 const audit=[];
 for(const symbol of universe){
  const price=priceMap.get(symbol);
  if(!(price>0)){audit.push({symbol,reason:'NO_PRICE_FROM_SINGLE_SOURCE',detail:'این نماد در فهرست فعال تبدیل وجود دارد، اما Gate.io برای آن جفت Spot-USDT قیمت برنگرداند.'});continue;}
  let base=baselines[symbol];
  if(!base||!(Number(base.price)>0)||now-Number(base.at||0)>BASELINE_TTL_MS){base={price,at:now,source:'Gate.io'};baselines[symbol]=base;}
 }
 const snapshot={t:now,prices:Object.fromEntries(prices.map(x=>[x.symbol,x.price]))};
 const keptHistory=[...history,snapshot].filter(x=>Number(x.t)>=now-3*3600000).slice(-PRICE_HISTORY_LIMIT);
 const candidates=[];
 for(const x of prices){
  const base=baselines[x.symbol];if(!base)continue;
  const elapsed=now-Number(base.at),growth=pct(x.price,Number(base.price));
  let item=cohort[x.symbol];
  if(item&&now-Number(item.qualifiedAt||0)>COHORT_TTL_MS){item.status='EXPIRED';item.lastPrice=x.price;item.lastSeenAt=now;continue;}
  if(!item&&elapsed>=QUALIFICATION_MS&&growth!==null&&growth>=QUALIFICATION_PCT){
   item={symbol:x.symbol,qualifiedAt:now,baselineAt:base.at,baselinePrice:base.price,qualifiedPrice:x.price,peakPrice:x.price,peakAt:now,status:'QUALIFIED',observations:0};cohort[x.symbol]=item;
  }
  if(!item)continue;
  if(x.price>Number(item.peakPrice||0)){item.peakPrice=x.price;item.peakAt=now;}
  const pricePoints=keptHistory.filter(h=>h.t<now&&Number(h.prices?.[x.symbol])>0).map(h=>({t:h.t,p:Number(h.prices[x.symbol])}));
  const p5=nearest(pricePoints,now-300000,120000),p15=nearest(pricePoints,now-900000,240000);
  const change5=p5?pct(x.price,p5.p):null,change15=p15?pct(x.price,p15.p):null;
  const drawdown=pct(x.price,Number(item.peakPrice||x.price));
  const acceleration=change5!==null&&change15!==null?change5-(change15/3):null;
  const continuing=change5!==null&&change15!==null&&change5>0&&change15>0;
  item.lastSeenAt=now;item.lastPrice=x.price;item.currentGrowthPct=round(growth);item.change5mPct=round(change5);item.change15mPct=round(change15);item.drawdownFromPeakPct=round(drawdown);item.accelerationPct=round(acceleration);item.observations=Number(item.observations||0)+1;item.status=continuing?'CONTINUING':(change5!==null&&change5<0?'PULLBACK':'PAUSED');
  candidates.push({symbol:x.symbol,price:x.price,baselinePrice:Number(base.price),baselineAt:base.at,elapsedMinutes:round(elapsed/60000,2),growthFromBaselinePct:round(growth),change5mPct:round(change5),change15mPct:round(change15),drawdownFromPeakPct:round(drawdown),accelerationPct:round(acceleration),qualifiedAt:item.qualifiedAt,status:item.status,continuing,observations:item.observations,source:'Gate.io'});
 }
 // هر عبور از فیلتر فقط یک رویداد مستقل می‌سازد؛ نتیجه‌های ناموفق هم نگه‌داری می‌شوند.
 for(const item of Object.values(cohort)){
  if(!item?.symbol||!item.qualifiedAt)continue;
  const id=makeSignalId(item.symbol,item.qualifiedAt);
  if(!eventIds.has(id)&&Number(item.qualifiedPrice)>0){
   const ev=createSignal({...item,symbol:item.symbol},Number(item.lastPrice||item.qualifiedPrice),now);
   signalEvents.push(ev);eventIds.add(id);
  }
 }
 const currentEventBySymbol=new Map();
 for(const ev of signalEvents){
  if(now-Number(ev.signalAt)>24*3600000)continue;
  const current=priceMap.get(ev.symbol);
  if(current>0)updateSignalEvaluation(ev,current,now);
  else if(!ev.dataGaps.includes(new Date(now).toISOString().slice(0,16)))ev.dataGaps.push(new Date(now).toISOString().slice(0,16));
  const prev=currentEventBySymbol.get(ev.symbol);
  if(!prev||Number(ev.signalAt)>Number(prev.signalAt))currentEventBySymbol.set(ev.symbol,ev);
 }
 const keptSignals=signalEvents.slice(-MAX_SIGNAL_EVENTS);
 const statusOrder={CONTINUING:0,PAUSED:1,PULLBACK:2,EXPIRED:3};
 candidates.sort((a,b)=>(statusOrder[a.status]??9)-(statusOrder[b.status]??9)||(Number(b.change5mPct??-999)-Number(a.change5mPct??-999))||(Number(b.accelerationPct??-999)-Number(a.accelerationPct??-999))||(Number(b.change15mPct??-999)-Number(a.change15mPct??-999))||(Number(b.drawdownFromPeakPct??-999)-Number(a.drawdownFromPeakPct??-999))||(Number(b.growthFromBaselinePct??-999)-Number(a.growthFromBaselinePct??-999)));
 const rankedCandidates=candidates.map((x,i)=>({...x,rank:i+1}));
 const continuing=rankedCandidates.filter(x=>x.continuing),top10=continuing.slice(0,10);
 const rankPoint={t:now,leaders:top10.map(x=>({symbol:x.symbol,rank:x.rank,price:x.price,growthFromBaselinePct:x.growthFromBaselinePct,change5mPct:x.change5mPct,change15mPct:x.change15mPct})),ranked:rankedCandidates.map(x=>({symbol:x.symbol,rank:x.rank,status:x.status,price:x.price,growthFromBaselinePct:x.growthFromBaselinePct,change5mPct:x.change5mPct,change15mPct:x.change15mPct,accelerationPct:x.accelerationPct,drawdownFromPeakPct:x.drawdownFromPeakPct}))};
 const keptRanks=[...rankHistory,rankPoint].slice(-RANK_HISTORY_LIMIT);
 for(const leader of top10){const ev=currentEventBySymbol.get(leader.symbol);if(ev&&ev.firstTop10Rank===null){ev.firstTop10Rank=leader.rank;ev.firstTop10At=now;}}
 const evaluationSummary=summarizeEvaluations(keptSignals,now);
 const activeCohort=Object.values(cohort).filter(x=>now-Number(x.qualifiedAt||0)<=COHORT_TTL_MS);
 const missing=universe.filter(s=>!priceMap.has(s));
 const result={ok:true,version:'stage27-price-race-evaluation',startedAt:new Date(started).toISOString(),completedAt:new Date().toISOString(),durationMs:Date.now()-started,
  source:ticks.health,universe:{source:'Tabdeal active Spot-USDT markets',total:universe.length,priced:prices.length,missing:missing.length,missingSymbols:missing.slice(0,100)},
  race:{qualification:{minimumElapsedMinutes:15,minimumGrowthPct:5,baseline:'اولین قیمت معتبر Gate.io پس از شروع پایش؛ ثابت تا ۷ روز'},qualifiedTotal:activeCohort.length,continuingTotal:continuing.length,pausedTotal:candidates.filter(x=>x.status==='PAUSED').length,pullbackTotal:candidates.filter(x=>x.status==='PULLBACK').length,top10,qualifiedCandidates:candidates.slice(0,100)},
  audit:{universeSymbols:universe.length,pricedSymbols:prices.length,missingPriceSymbols:missing.length,missingSamples:missing.slice(0,100).map(symbol=>({symbol,reason:'NO_PRICE_FROM_SINGLE_SOURCE'})),notYetQualified:prices.filter(x=>{const b=baselines[x.symbol];return b&&(now-b.at<QUALIFICATION_MS||pct(x.price,b.price)<QUALIFICATION_PCT);}).length},
  evaluation:{summary:evaluationSummary,method:'ثبت قیمت سیگنال و به‌روزرسانی MFE/MAE در هر اسکن؛ ثبت اولین قیمت مشاهده‌شده پس از هر افق ۱۵m،۳۰m،۱h،۳h،۶h،۱۲h و ۲۴h. این زمان ممکن است به اندازه فاصله اسکن از زمان هدف دیرتر باشد.',signals:keptSignals.slice(-100)},
  sampling:{recommendedCron:'* * * * *',interval:'1 minute',priceHistoryPoints:keptHistory.length,priceHistoryWindowHours:3,rankHistoryPoints:keptRanks.length,rankHistoryWindowScans:RANK_HISTORY_LIMIT},
  rankingRule:'ابتدا ادامه‌دارها؛ سپس رشد ۵ دقیقه، شتاب (تغییر ۵ دقیقه منهای یک‌سوم تغییر ۱۵ دقیقه)، رشد ۱۵ دقیقه، افت از سقف و در پایان رشد تجمعی. این ترتیب اولویت‌گذاری شفاف است و وزن عددی تأییدنشده‌ای اعمال نمی‌کند. هیچ حجم، گردش مالی، دفتر سفارش یا داده Futures در رتبه‌بندی دخالت ندارد.',
  notes:['Universe از تمام بازارهای فعال Spot-USDT تبدیل ساخته می‌شود.','قیمت فقط از یک منبع، Gate.io Spot REST، خوانده می‌شود؛ برای نمادهای بدون قیمت، fallback به صرافی دیگر انجام نمی‌شود و نماد در گزارش کمبود قیمت باقی می‌ماند.','قیمت اولین مشاهده معتبر هر نماد مبنای ثابت است. ورود به رقابت فقط پس از گذشت حداقل ۱۵ دقیقه و رشد تجمعی حداقل ۵٪ ممکن است.','ادامه‌دار بودن به معنی مثبت بودن تغییر قیمت نسبت به نمونه حدود ۵ دقیقه و ۱۵ دقیقه قبل است.','رتبه‌بندی صرفاً بر پایه تغییرات قیمت است؛ حجم، نقدشوندگی و دفتر سفارش استفاده نمی‌شود.','این نسخه فقط پایش و ثبت داده انجام می‌دهد و هیچ سفارش واقعی صادر نمی‌کند.','هر سیگنال برای ۲۴ ساعت ارزیابی می‌شود؛ نتیجه‌های منفی حذف نمی‌شوند. بازده در افق‌های ۱۵ دقیقه تا ۲۴ ساعت، بیشترین رشد پس از سیگنال (MFE) و بیشترین افت (MAE) ثبت می‌شود.','تا پیش از توافق روی تعریف موفقیت/شکست، نرخ موفقیت محاسبه نمی‌شود و فقط داده خام گزارش می‌شود.']};
 const nextState={baselines,cohort,priceHistory:keptHistory,rankHistory:keptRanks,signalEvents:keptSignals,latest:result,updatedAt:now};
 const serialized=JSON.stringify(nextState);if(serialized.length>24*1024*1024)throw new Error('حجم تاریخچه از حد مجاز یک مقدار KV بیشتر شده است.');
 await env.SCANNER_KV.put(STATE_KEY,serialized,{expirationTtl:8*86400});
 result.persistence={saved:true,key:STATE_KEY,bytes:serialized.length};
 return result;
}
export default {async fetch(request,env,ctx){
 const url=new URL(request.url),path=url.pathname.replace(/\/+$/,'')||'/';
 try{
  if(request.method==='OPTIONS')return new Response(null,{status:204,headers:JSON_HEADERS});
  const portfolioApi=PORTFOLIO_API_ROUTES.get(path);
  if(portfolioApi){if(request.method!=='GET')return out({ok:false,message:'فقط درخواست خواندنی GET مجاز است.'},405);return await portfolioApi({request,env,params:{},data:{}});}
  if(request.method!=='GET')return out({ok:false,error:'GET only'},405);
  if(path==='/ping')return out({ok:true,time:new Date().toISOString(),version:'stage27-price-race-evaluation'});
  if(path==='/tabdeal-health'){const d=await tabdealAssets();return out({ok:true,source:'Tabdeal exchangeInfo',tabdealMarkets:d.rawMarkets,tabdealActiveMarkets:d.activeMarketRows.length,activeSpotUsdtMarkets:d.list.length,sample:d.list.slice(0,30)});}
  if(path==='/markets'){const m=await markets(true);return out({ok:true,version:'stage27-price-race-evaluation',source:marketMemoryMeta,count:m.length,markets:m});}
  if(path==='/exchange-health'||path==='/source-check'){const m=await markets();const t=await gateTickerSnapshots(m);return out({ok:true,version:'stage27-price-race-evaluation',...t.health,missingSymbols:m.filter(s=>!new Set(t.prices.map(x=>x.symbol)).has(s)).slice(0,150)});}
  if(path==='/scan'||path==='/scan-now')return out(await scan(env));
  if(path==='/latest-scan'||path==='/race'){if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);const state=await env.SCANNER_KV.get(STATE_KEY,'json');if(!state?.latest)return out({ok:false,error:'No scan saved yet'},404);return out(state.latest);}
  if(path==='/race-history'){if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);const state=await env.SCANNER_KV.get(STATE_KEY,'json');const symbol=canonical(url.searchParams.get('symbol')||'');const rows=state?.rankHistory||[];const filtered=symbol?rows.filter(x=>(x.ranked||x.leaders||[]).some(y=>y.symbol===symbol)):rows;return out({ok:true,symbol:symbol||null,points:filtered.length,history:filtered});}
  if(path==='/race-audit'){if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);const state=await env.SCANNER_KV.get(STATE_KEY,'json');return out({ok:true,audit:state?.latest?.audit||null,universe:state?.latest?.universe||null,qualification:state?.latest?.race?.qualification||null,updatedAt:state?.updatedAt||null});}
  if(path==='/growth-cohort'){if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);const state=await env.SCANNER_KV.get(STATE_KEY,'json');return out({ok:true,mode:'15m-5pct-price-race',cohort:Object.values(state?.cohort||{}),latest:state?.latest?.race||null});}
  if(path==='/signal-performance'||path==='/signal-events'){
   if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);
   const state=await env.SCANNER_KV.get(STATE_KEY,'json');const events=Array.isArray(state?.signalEvents)?state.signalEvents:[];
   const symbol=canonical(url.searchParams.get('symbol')||'');const filtered=symbol?events.filter(e=>e.symbol===symbol):events;
   return out({ok:true,version:'stage27-price-race-evaluation',summary:summarizeEvaluations(filtered,Date.now()),events:filtered.slice(-200)});
  }
  if(path==='/signal-event'){
   if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);
   const state=await env.SCANNER_KV.get(STATE_KEY,'json');const symbol=canonical(url.searchParams.get('symbol')||'');
   if(!symbol)return out({ok:false,error:'symbol query is required'},400);
   const events=(state?.signalEvents||[]).filter(e=>e.symbol===symbol);
   return out({ok:true,symbol,events});
  }
  if(path==='/history-status'){if(!env.SCANNER_KV)return out({ok:false,error:'SCANNER_KV missing'},503);const s=await env.SCANNER_KV.get(STATE_KEY,'json');return out({ok:true,priceHistoryPoints:s?.priceHistory?.length||0,rankHistoryPoints:s?.rankHistory?.length||0,updatedAt:s?.updatedAt?new Date(s.updatedAt).toISOString():null});}
  if(env?.ASSETS?.fetch)return env.ASSETS.fetch(request);
  return out({ok:false,error:'Route not found',path},404);
 }catch(e){return out({ok:false,error:e?.name==='AbortError'?'Upstream timeout':String(e?.message||e),time:new Date().toISOString()},502);}
 },async scheduled(event,env,ctx){if(env.SCANNER_KV)ctx.waitUntil(scan(env).catch(e=>{console.error('Scheduled price-race scanner failed:',e?.message||e);}));}};
