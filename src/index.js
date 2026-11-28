
// VESTRA Cloudflare Worker — Market, TEFAS, BIST and technical opportunity scanner
// Arsa/tarla ve konut modülleri HTML tarafında korunur; bu Worker mevcut API'leri sağlar.
const MARKET_URL = "https://turkishlirarates.com/data/v1/rates.json";
const TEFAS_URL = "https://www.tefas.gov.tr/api/funds/fonGnlBlgSiraliGetir";
const YAHOO_URL = "https://query1.finance.yahoo.com/v8/finance/chart/";
const DEFAULT_WATCHLIST = ["THYAO","ASELS","BIMAS","TUPRS","AKBNK","YKBNK","ISCTR","EREGL","FROTO","GARAN","SAHOL","KCHOL"];
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type":"application/json; charset=utf-8", "cache-control":"no-store", "x-content-type-options":"nosniff" } });
const num = v => { if (v === null || v === undefined || v === "") return null; const n = Number(String(v).replace(",", ".")); return Number.isFinite(n) ? n : null; };
const first = (...v) => v.find(x => x !== undefined && x !== null && x !== "");
const trDate = d => new Intl.DateTimeFormat("en-CA", { timeZone:"Europe/Istanbul", year:"numeric", month:"2-digit", day:"2-digit" }).format(d);
const compactDate = d => trDate(d).replaceAll("-", "");
const tefasHeaders = { "accept":"application/json, text/plain, */*", "content-type":"application/json", "origin":"https://www.tefas.gov.tr", "referer":"https://www.tefas.gov.tr/tr/fon-karsilastirma", "user-agent":"Mozilla/5.0 (compatible; VESTRA/1.0)" };
function listFromTefas(data) {
  if (Array.isArray(data)) return data;
  for (const k of ["data","Data","fonlar","funds","items","result","Result"]) if (Array.isArray(data?.[k])) return data[k];
  return [];
}
function normalizeFund(x, fallbackDate) {
  return {
    code:String(first(x.code,x.fonKodu,x.fonKod,x.FONKODU,x.kod,"")).trim().toUpperCase(),
    name:String(first(x.name,x.fonAdi,x.fonUnvan,x.FONUNVAN,x.unvan,"")).trim(),
    price:num(first(x.price,x.fiyat,x.sonFiyat,x.FIYAT)),
    date:String(first(x.date,x.tarih,x.fiyatTarih,x.TARIH,fallbackDate)),
    fundType:String(first(x.fundType,x.fonTipi,x.fonTur,x.FONTIPI,"Yatırım Fonu")),
    totalValue:num(first(x.totalValue,x.portfoyBuyukluk,x.portfoyDeger,x.PORTFOYBUYUKLUK)),
    shareCount:num(first(x.shareCount,x.tedPaySayisi,x.paySayisi,x.TEDPAYSAYISI)),
    investorCount:num(first(x.investorCount,x.kisiSayisi,x.yatirimciSayisi,x.KISISAYISI))
  };
}
async function requestTefas(date) {
  const body = { fonTipi:"YAT", fonKodu:"", basTarih:date, bitTarih:date, basSira:1, bitSira:100000, dil:"TR" };
  const response = await fetch(TEFAS_URL,{method:"POST",headers:tefasHeaders,body:JSON.stringify(body)});
  const raw = await response.text();
  if (!response.ok) throw new Error(`TEFAS HTTP ${response.status}${response.status===429?" (istek sınırı)":""}`);
  let data; try { data=JSON.parse(raw); } catch { throw new Error("TEFAS geçerli JSON döndürmedi."); }
  if (data?.errorMessage || data?.ErrorMessage) throw new Error(String(data.errorMessage||data.ErrorMessage));
  const rows=listFromTefas(data).map(x=>normalizeFund(x,date)).filter(x=>x.code&&x.price!==null&&x.price>0);
  return rows;
}
async function getTefasFunds() {
  const cache=caches.default;
  const key=new Request("https://vestra-cache.internal/api/funds/all-v2");
  const cached=await cache.match(key);
  if(cached) return await cached.json();
  const now=new Date(); let funds=[],usedDate="",lastError=null;
  // TEFAS only publishes business-day prices. Move back over recent dates; stop immediately on 429.
  for(let back=0;back<8;back++){
    const d=new Date(now.getTime()-back*86400000),date=compactDate(d);
    try{ funds=await requestTefas(date); if(funds.length){usedDate=`${date.slice(0,4)}-${date.slice(4,6)}-${date.slice(6,8)}`;break;} }
    catch(e){lastError=e;if(String(e.message).includes("429"))break;}
  }
  if(!funds.length) throw new Error(lastError?.message||"TEFAS son yayımlanan iş günü için fon verisi döndürmedi.");
  const result={status:"ok",source:"TEFAS",date:usedDate,fetchedAt:new Date().toISOString(),count:funds.length,funds};
  await cache.put(key,new Response(JSON.stringify(result),{headers:{"content-type":"application/json","cache-control":"public, max-age=900"}}));
  return result;
}
function byCode(arr,code){return (arr||[]).find(x=>String(x.code||"").toUpperCase()===code);}
function normalizeMarket(raw){
  const market=raw?.market||raw, currencies=market?.currencies||[], metals=market?.gold_silver||market?.metals||[], c={};
  for(const code of ["USD","EUR","GBP","CHF"]){const x=byCode(currencies,code);if(x)c[code]={buy:num(x.buy),sell:num(x.sell),change_24h:x.change_24h==null?null:num(x.change_24h)*100};}
  const find=(code,rx)=>byCode(metals,code)||metals.find(x=>rx.test(x.name?.tr||x.name?.en||x.name||""));
  const g=find("XAU_GRAM",/gram altın/i),s=find("XAG_GRAM",/gram gümüş/i),o=find("XAU_OUNCE",/ons altın/i),q=find("XAU_QUARTER",/çeyrek/i);
  const metal={},otherPrices={};
  if(g)metal.GOLD={buy:num(g.buy),sell:num(g.sell),change_24h:g.change_24h==null?null:num(g.change_24h)*100};
  if(s)metal.SILVER={buy:num(s.buy),sell:num(s.sell),change_24h:s.change_24h==null?null:num(s.change_24h)*100};
  if(o)metal.ONS={buy:num(o.buy),sell:num(o.sell),change_24h:o.change_24h==null?null:num(o.change_24h)*100};
  if(q)otherPrices["Çeyrek altın"]={buy:num(q.buy),sell:num(q.sell),change_24h:q.change_24h==null?null:num(q.change_24h)*100};
  return {status:market?.status==="down"?"offline":"live",source:"TurkishLiraRates",sourceUrl:"https://turkishlirarates.com/",fetchedAt:raw?.generated||market?.checked||new Date().toISOString(),updatedAt:market?.updated||null,currencies:c,metals:metal,otherPrices,sourceStatus:market?.status||"unknown"};
}
async function marketData(){
 const r=await fetch(MARKET_URL,{headers:{accept:"application/json"},cf:{cacheTtl:30,cacheEverything:true}});
 if(!r.ok)throw new Error("Piyasa veri kaynağı HTTP "+r.status);
 const raw=await r.json(),data=normalizeMarket(raw);
 if(!Object.keys(data.currencies).length&&!Object.keys(data.metals).length)throw new Error("Piyasa kaynağı boş veri döndürdü.");
 if(data.status!=="live")throw new Error("Piyasa veri kaynağı çevrimdışı.");
 return data;
}
async function yahooChart(symbol,range="6mo",interval="1d"){
 const clean=String(symbol||"").toUpperCase().replace(/[^A-Z0-9.]/g,"").replace(/\.IS$/ ,"");
 if(!clean)throw new Error("Hisse kodu gerekli.");
 const r=await fetch(YAHOO_URL+encodeURIComponent(clean+".IS")+`?range=${range}&interval=${interval}`,{headers:{"user-agent":"Mozilla/5.0","accept":"application/json"},cf:{cacheTtl:120,cacheEverything:true}});
 if(!r.ok)throw new Error("Yahoo Finance HTTP "+r.status+" · "+clean);
 const j=await r.json(),result=j?.chart?.result?.[0];
 if(!result)throw new Error("Hisse verisi bulunamadı: "+clean);
 const q=result.indicators?.quote?.[0]||{},closes=(q.close||[]).map(num).filter(x=>x!==null&&x>0);
 return {symbol:clean,price:num(result.meta?.regularMarketPrice)??closes.at(-1)??null,currency:result.meta?.currency||"TRY",marketTime:result.meta?.regularMarketTime?new Date(result.meta.regularMarketTime*1000).toISOString():null,closes,source:"Yahoo Finance (gecikmeli olabilir)"};
}
async function stockData(symbol){const d=await yahooChart(symbol,"5d","1d");if(d.price===null)throw new Error("Geçerli hisse fiyatı bulunamadı: "+d.symbol);return {symbol:d.symbol,price:d.price,currency:d.currency,marketTime:d.marketTime,source:d.source};}
function average(a){return a.length?a.reduce((s,x)=>s+x,0)/a.length:null;}
function rsi(values,period=14){if(values.length<=period)return null;let gains=0,losses=0;for(let i=values.length-period;i<values.length;i++){const delta=values[i]-values[i-1];if(delta>0)gains+=delta;else losses-=delta;}if(losses===0)return 100;const rs=(gains/period)/(losses/period);return 100-(100/(1+rs));}
function analyzeHistory(d){
 const c=d.closes;if(c.length<55||d.price===null)return null;
 const last=c.at(-1),prev=c.at(-2),sma20=average(c.slice(-20)),sma50=average(c.slice(-50)),momentum5=(last/c.at(-6)-1)*100,rs=rsi(c);
 const trend=last>sma20&&sma20>sma50?"Yükseliş":last<sma20&&sma20<sma50?"Düşüş":"Yatay / karışık";
 let score=0,reasons=[];
 if(last>sma20){score+=25;reasons.push("Fiyat 20 günlük ortalamanın üzerinde.");}else{score-=15;reasons.push("Fiyat 20 günlük ortalamanın altında.");}
 if(sma20>sma50){score+=25;reasons.push("20 günlük ortalama 50 günlük ortalamanın üzerinde.");}else{score-=15;reasons.push("Kısa vadeli ortalama uzun vadeli ortalamanın altında.");}
 if(momentum5>0){score+=15;reasons.push("Son 5 işlem gününde pozitif momentum.");}else{score-=10;reasons.push("Son 5 işlem gününde negatif momentum.");}
 if(rs>=45&&rs<=65){score+=20;reasons.push("RSI aşırı alım bölgesinde değil, dengeli aralıkta.");}else if(rs<35){score+=8;reasons.push("RSI düşük; tepki ihtimali kadar düşüş riski de izlenmeli.");}else if(rs>70){score-=15;reasons.push("RSI yüksek; aşırı alım riski var.");}
 if(last>prev){score+=5;reasons.push("Son kapanış bir önceki kapanışın üzerinde.");}
 score=Math.max(0,Math.min(100,score));
 const category=(last>sma20&&sma20>sma50&&momentum5>0&&rs>=40&&rs<=68&&score>=65)?"opportunity":(last<sma50&&rs<45)?"risk":"watch";
 return {symbol:d.symbol,price:d.price,rsi:Number(rs.toFixed(1)),score,confidence:null,trend,riskLevel:category==="risk"?"Yüksek":category==="opportunity"?"Orta":"Orta / Belirsiz",reasons,source:d.source,marketTime:d.marketTime,signal:category==="opportunity"?"ALIM FIRSATI":category==="risk"?"RİSKLİ GÖRÜNÜM":"İZLE",signalType:category,momentum5:Number(momentum5.toFixed(2)),sma20:Number(sma20.toFixed(2)),sma50:Number(sma50.toFixed(2))};
}
async function opportunityScan(env){
 const configured=String(env.VESTRA_WATCHLIST||"").split(",").map(x=>x.trim().toUpperCase()).filter(Boolean);
 const symbols=[...new Set(configured.length?configured:DEFAULT_WATCHLIST)].slice(0,25);
 const settled=await Promise.allSettled(symbols.map(s=>yahooChart(s,"6mo","1d")));
 const groups={opportunities:[],watch:[],risk:[]},errors=[];
 settled.forEach((res,i)=>{
  if(res.status==="rejected"){errors.push({symbol:symbols[i],message:res.reason?.message||"Veri alınamadı"});return;}
  const item=analyzeHistory(res.value);if(!item){errors.push({symbol:symbols[i],message:"Yeterli geçmiş fiyat verisi yok"});return;}
  groups[item.signalType==="opportunity"?"opportunities":item.signalType==="risk"?"risk":"watch"].push(item);
 });
 return {status:"ok",source:"Yahoo Finance historical daily data",scannedAt:new Date().toISOString(),scannedCount:settled.length-errors.length,requestedCount:symbols.length,opportunities:groups.opportunities,watch:groups.watch,risk:groups.risk,errors,message:"Teknik tarama yaklaşık 6 aylık günlük fiyat geçmişine dayanır. Fiyatlar gecikmeli olabilir; bu sonuçlar kesin alım/satım tavsiyesi değildir."};
}
export default {
 async fetch(request,env){
  const url=new URL(request.url);
  if(request.method==="OPTIONS")return new Response(null,{status:204,headers:{"access-control-allow-origin":"*","access-control-allow-methods":"GET,OPTIONS","access-control-allow-headers":"content-type"}});
  try{
   if(url.pathname==="/api/status")return json({app:"VESTRA",version:"4.1.0",status:"online",databaseConnected:!!env.DB,liveDataConnected:"checked_on_request",modules:{bist:"Yahoo Finance (gecikmeli olabilir)",funds:"TEFAS son yayımlanan fon verisi",currency:"TurkishLiraRates",opportunities:"6 aylık günlük teknik tarama",realEstate:"manuel takip"},message:"VESTRA API hazır."});
   if(url.pathname==="/api/market"&&request.method==="GET")return json(await marketData());
   if(url.pathname==="/api/stock"&&request.method==="GET")return json(await stockData(url.searchParams.get("symbol")));
   if(url.pathname==="/api/opportunities"&&request.method==="GET")return json(await opportunityScan(env));
   if(url.pathname==="/api/funds"&&request.method==="GET"){
    const result=await getTefasFunds(),q=(url.searchParams.get("search")||"").trim().toLocaleUpperCase("tr-TR");
    const funds=q?result.funds.filter(f=>f.code.includes(q)||f.name.toLocaleUpperCase("tr-TR").includes(q)):result.funds;
    return json({...result,funds:funds.slice(0,500),filteredCount:funds.length});
   }
   if(url.pathname==="/api/fund"&&request.method==="GET"){
    const code=(url.searchParams.get("code")||"").trim().toUpperCase();if(!code)return json({status:"error",message:"Fon kodu gerekli."},400);
    const result=await getTefasFunds(),fund=result.funds.find(f=>f.code===code);
    if(!fund)return json({status:"error",message:"Fon bulunamadı: "+code},404);
    return json({...fund,source:"TEFAS",fetchedAt:result.fetchedAt});
   }
   if(url.pathname.startsWith("/api/"))return json({status:"error",message:"API yolu bulunamadı."},404);
   if(env.ASSETS)return env.ASSETS.fetch(request);
   return new Response("VESTRA assets binding is not configured.",{status:500});
  }catch(e){return json({status:"error",message:e?.message||"Beklenmeyen sunucu hatası."},502);}
 }
};
