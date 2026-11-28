
const MARKET_URL = "https://turkishlirarates.com/data/v1/rates.json";
const TEFAS_URL = "https://www.tefas.gov.tr/api/funds/fonGnlBlgSiraliGetir";
const YAHOO_URL = "https://query1.finance.yahoo.com/v8/finance/chart/";

const WATCHLIST = [
  "THYAO", "ASELS", "TUPRS", "BIMAS",
  "GARAN", "AKBNK", "ISCTR", "KCHOL",
  "SAHOL", "FROTO", "EREGL", "SISE"
];

const json = (data, status = 200) => new Response(
  JSON.stringify(data),
  {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  }
);

const num = v => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : null;
};

const first = (...values) =>
  values.find(v => v !== undefined && v !== null && v !== "");

const dateTR = d => new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Istanbul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
}).format(d);

const compactDate = d => dateTR(d).replaceAll("-", "");

function cleanSymbol(symbol) {
  const s = String(symbol || "")
    .toUpperCase()
    .replace(/\.IS$/, "")
    .replace(/[^A-Z0-9.]/g, "");

  if (!s) throw new Error("Hisse kodu gerekli.");
  return s;
}

// --------------------------------------------------
// TEFAS
// --------------------------------------------------

const tefasHeaders = {
  "accept": "application/json, text/plain, */*",
  "content-type": "application/json",
  "origin": "https://www.tefas.gov.tr",
  "referer": "https://www.tefas.gov.tr/tr/fon-karsilastirma",
  "user-agent": "Mozilla/5.0"
};

function listFromTefas(data) {
  if (Array.isArray(data)) return data;

  for (const key of [
    "data", "Data", "fonlar", "funds",
    "items", "result", "Result"
  ]) {
    if (Array.isArray(data?.[key])) return data[key];
  }

  return [];
}

function normalizeFund(x, fallbackDate) {
  return {
    code: String(first(
      x.code, x.fonKodu, x.fonKod,
      x.FONKODU, x.kod, ""
    )).trim().toUpperCase(),

    name: String(first(
      x.name, x.fonAdi, x.fonUnvan,
      x.FONUNVAN, x.unvan, ""
    )).trim(),

    price: num(first(
      x.price, x.fiyat, x.sonFiyat, x.FIYAT
    )),

    date: String(first(
      x.date, x.tarih, x.fiyatTarih,
      x.TARIH, fallbackDate
    )),

    fundType: String(first(
      x.fundType, x.fonTipi, x.fonTur,
      "Yatırım Fonu"
    )),

    totalValue: num(first(
      x.totalValue, x.portfoyBuyukluk,
      x.portfoyDeger
    )),

    investorCount: num(first(
      x.investorCount, x.kisiSayisi,
      x.yatirimciSayisi
    ))
  };
}

async function requestTefas(date) {
  const body = {
    fonTipi: "YAT",
    fonKodu: "",
    basTarih: date,
    bitTarih: date,
    basSira: 1,
    bitSira: 100000,
    dil: "TR"
  };

  const response = await fetch(TEFAS_URL, {
    method: "POST",
    headers: tefasHeaders,
    body: JSON.stringify(body)
  });

  const raw = await response.text();

  if (!response.ok) {
    throw new Error(
      `TEFAS HTTP ${response.status}` +
      (response.status === 429 ? " (istek sınırı)" : "")
    );
  }

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("TEFAS geçerli veri döndürmedi.");
  }

  if (data?.errorMessage || data?.ErrorMessage) {
    throw new Error(String(
      data.errorMessage || data.ErrorMessage
    ));
  }

  return listFromTefas(data)
    .map(x => normalizeFund(x, date))
    .filter(x => x.code && x.price !== null);
}

async function getTefasFunds() {
  const cache = caches.default;
  const cacheKey = new Request(
    "https://vestra-cache.internal/api/funds/all"
  );

  const cached = await cache.match(cacheKey);
  if (cached) return cached.json();

  const now = new Date();
  let funds = [];
  let usedDate = "";
  let lastError = null;

  for (let back = 0; back < 11; back++) {
    const d = new Date(now.getTime() - back * 86400000);
    const date = compactDate(d);

    try {
      funds = await requestTefas(date);

      if (funds.length) {
        usedDate =
          date.slice(0, 4) + "-" +
          date.slice(4, 6) + "-" +
          date.slice(6, 8);
        break;
      }
    } catch (e) {
      lastError = e;

      if (String(e.message).includes("429")) {
        await new Promise(resolve =>
          setTimeout(resolve, 900 * (back + 1))
        );
      }
    }
  }

  if (!funds.length) {
    throw new Error(
      lastError?.message ||
      "TEFAS son günlerde fon verisi döndürmedi."
    );
  }

  const result = {
    status: "ok",
    source: "TEFAS",
    date: usedDate,
    fetchedAt: new Date().toISOString(),
    count: funds.length,
    funds
  };

  await cache.put(
    cacheKey,
    new Response(JSON.stringify(result), {
      headers: {
        "content-type": "application/json",
        "cache-control": "public, max-age=900"
      }
    })
  );

  return result;
}

// --------------------------------------------------
// DÖVİZ VE KIYMETLİ MADEN
// --------------------------------------------------

function byCode(arr, code) {
  return (arr || []).find(
    x => String(x.code || "").toUpperCase() === code
  );
}

function normalizeMarket(raw) {
  const market = raw?.market || raw;
  const currencies = market?.currencies || [];
  const metals = market?.gold_silver || market?.metals || [];
  const c = {};

  for (const code of ["USD", "EUR", "GBP", "CHF"]) {
    const x = byCode(currencies, code);

    if (x) {
      c[code] = {
        buy: num(x.buy),
        sell: num(x.sell),
        change_24h: x.change_24h == null
          ? null : num(x.change_24h) * 100
      };
    }
  }

  const g = byCode(metals, "XAU_GRAM") ||
    metals.find(x => /gram altın/i.test(x.name?.tr || ""));

  const s = byCode(metals, "XAG_GRAM") ||
    metals.find(x => /gram gümüş/i.test(x.name?.tr || ""));

  const o = byCode(metals, "XAU_OUNCE") ||
    metals.find(x => /ons altın/i.test(x.name?.tr || ""));

  const q = byCode(metals, "XAU_QUARTER") ||
    metals.find(x => /çeyrek/i.test(x.name?.tr || ""));

  const metal = {};

  if (g) metal.GOLD = {
    buy: num(g.buy),
    sell: num(g.sell),
    change_24h: g.change_24h == null
      ? null : num(g.change_24h) * 100
  };

  if (s) metal.SILVER = {
    buy: num(s.buy),
    sell: num(s.sell),
    change_24h: s.change_24h == null
      ? null : num(s.change_24h) * 100
  };

  if (o) metal.ONS = {
    buy: num(o.buy),
    sell: num(o.sell),
    change_24h: o.change_24h == null
      ? null : num(o.change_24h) * 100
  };

  const otherPrices = {};

  if (q) otherPrices["Çeyrek altın"] = {
    buy: num(q.buy),
    sell: num(q.sell),
    change_24h: q.change_24h == null
      ? null : num(q.change_24h) * 100
  };

  return {
    status: market?.status === "down" ? "offline" : "live",
    source: "TurkishLiraRates",
    sourceUrl: "https://turkishlirarates.com/",
    fetchedAt:
      raw?.generated ||
      market?.checked ||
      new Date().toISOString(),
    updatedAt: market?.updated || null,
    currencies: c,
    metals: metal,
    otherPrices,
    sourceStatus: market?.status || "unknown"
  };
}

async function marketData() {
  const r = await fetch(MARKET_URL, {
    headers: { "accept": "application/json" },
    cf: { cacheTtl: 30, cacheEverything: true }
  });

  if (!r.ok) {
    throw new Error("Piyasa kaynağı HTTP " + r.status);
  }

  const data = normalizeMarket(await r.json());

  if (
    !Object.keys(data.currencies).length &&
    !Object.keys(data.metals).length
  ) {
    throw new Error("Piyasa kaynağı boş veri döndürdü.");
  }

  return data;
}

// --------------------------------------------------
// YAHOO FINANCE
// --------------------------------------------------

async function yahooChart(symbol, range = "1y") {
  const clean = cleanSymbol(symbol);

  const ranges = {
    "1y": { range: "1y", interval: "1d" },
    "5y": { range: "5y", interval: "1wk" },
    "10y": { range: "10y", interval: "1mo" }
  };

  const config = ranges[range] || ranges["1y"];

  const url =
    YAHOO_URL +
    encodeURIComponent(clean + ".IS") +
    `?range=${config.range}&interval=${config.interval}`;

  const response = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0",
      "accept": "application/json"
    },
    cf: { cacheTtl: 300, cacheEverything: true }
  });

  if (!response.ok) {
    throw new Error("Hisse veri kaynağı HTTP " + response.status);
  }

  const payload = await response.json();
  const result = payload?.chart?.result?.[0];

  if (!result) {
    throw new Error("Hisse geçmiş verisi bulunamadı: " + clean);
  }

  const timestamps = result.timestamp || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  const points = [];

  for (let i = 0; i < timestamps.length; i++) {
    const close = num(closes[i]);

    if (close !== null && close > 0) {
      points.push({
        time: timestamps[i],
        date: new Date(timestamps[i] * 1000).toISOString(),
        close
      });
    }
  }

  if (points.length < 10) {
    throw new Error("Yeterli geçmiş fiyat verisi bulunamadı.");
  }

  return {
    symbol: clean,
    currency: result.meta?.currency || "TRY",
    marketTime: result.meta?.regularMarketTime
      ? new Date(
          result.meta.regularMarketTime * 1000
        ).toISOString()
      : null,
    points,
    source: "Yahoo Finance (gecikmeli olabilir)"
  };
}

async function stockData(symbol) {
  const data = await yahooChart(symbol, "1y");
  const last = data.points[data.points.length - 1];

  return {
    symbol: data.symbol,
    price: last.close,
    currency: data.currency,
    marketTime: data.marketTime,
    source: data.source
  };
}

// --------------------------------------------------
// TEKNİK ANALİZ
// --------------------------------------------------

function average(values) {
  return values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : null;
}

function movingAverage(values, period) {
  if (values.length < period) return null;
  return average(values.slice(-period));
}

function calculateRSI(values, period = 14) {
  if (values.length <= period) return null;

  const changes = [];

  for (let i = 1; i < values.length; i++) {
    changes.push(values[i] - values[i - 1]);
  }

  const recent = changes.slice(-period);
  let gains = 0;
  let losses = 0;

  for (const change of recent) {
    if (change > 0) gains += change;
    if (change < 0) losses += Math.abs(change);
  }

  const avgGain = gains / period;
  const avgLoss = losses / period;

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function calculateMaxDrawdown(values) {
  let peak = values[0];
  let maxDrawdown = 0;

  for (const value of values) {
    if (value > peak) peak = value;

    const drawdown = (value - peak) / peak;

    if (drawdown < maxDrawdown) {
      maxDrawdown = drawdown;
    }
  }

  return maxDrawdown * 100;
}

function calculateVolatility(values) {
  if (values.length < 3) return null;

  const returns = [];

  for (let i = 1; i < values.length; i++) {
    returns.push(
      (values[i] - values[i - 1]) / values[i - 1]
    );
  }

  const mean = average(returns);
  const variance = average(
    returns.map(x => Math.pow(x - mean, 2))
  );

  return Math.sqrt(variance) * Math.sqrt(252) * 100;
}

function analyzeSeries(data) {
  const values = data.points.map(x => x.close);
  const price = values[values.length - 1];
  const startPrice = values[0];

  const sma20 = movingAverage(values, 20);
  const sma50 = movingAverage(values, 50);
  const sma200 = movingAverage(values, 200);

  const rsi = calculateRSI(values);
  const drawdown = calculateMaxDrawdown(values);
  const volatility = calculateVolatility(values);

  const periodReturn =
    ((price - startPrice) / startPrice) * 100;

  let trend = "Yatay";

  if (sma50 !== null && sma200 !== null) {
    if (price > sma200 && sma50 > sma200) {
      trend = "Yükseliş";
    } else if (price < sma200 && sma50 < sma200) {
      trend = "Düşüş";
    }
  }

  let score = 0;
  const reasons = [];

  if (sma200 !== null && price > sma200) {
    score += 2;
    reasons.push("Fiyat 200 dönemlik ortalamanın üzerinde.");
  }

  if (sma50 !== null && sma200 !== null && sma50 > sma200) {
    score += 2;
    reasons.push("50 dönemlik ortalama 200 dönemlik ortalamanın üzerinde.");
  }

  if (sma20 !== null && price > sma20) {
    score += 1;
    reasons.push("Fiyat kısa vadeli ortalamanın üzerinde.");
  }

  if (rsi !== null && rsi >= 40 && rsi <= 65) {
    score += 1;
    reasons.push("RSI dengeli bölgede.");
  }

  if (rsi !== null && rsi < 30) {
    reasons.push("RSI aşırı satım bölgesinde; düşüşün nedeni ayrıca incelenmeli.");
  }

  if (rsi !== null && rsi > 75) {
    score -= 2;
    reasons.push("RSI aşırı alım bölgesinde.");
  }

  if (volatility !== null && volatility > 55) {
    score -= 1;
    reasons.push("Fiyat oynaklığı yüksek.");
  }

  if (trend === "Düşüş") {
    score -= 3;
    reasons.push("Uzun vadeli teknik eğilim aşağı yönlü.");
  }

  let signal = "BEKLE";
  let signalType = "wait";

  if (score >= 5 && trend === "Yükseliş") {
    signal = "ALIM FIRSATI";
    signalType = "opportunity";
  } else if (score >= 3) {
    signal = "İZLE / KADEMELİ ALIMI DEĞERLENDİR";
    signalType = "watch";
  } else if (score <= 0 || trend === "Düşüş") {
    signal = "RİSKLİ";
    signalType = "risk";
  }

  let riskLevel = "Orta";

  if (volatility !== null && volatility > 55) {
    riskLevel = "Yüksek";
  } else if (volatility !== null && volatility < 20) {
    riskLevel = "Düşük";
  }

  const confidence = Math.max(
    20,
    Math.min(90, 40 + score * 8)
  );

  return {
    symbol: data.symbol,
    price,
    currency: data.currency,
    source: data.source,
    marketTime: data.marketTime,
    periodReturn: Number(periodReturn.toFixed(2)),
    sma20: sma20 === null ? null : Number(sma20.toFixed(3)),
    sma50: sma50 === null ? null : Number(sma50.toFixed(3)),
    sma200: sma200 === null ? null : Number(sma200.toFixed(3)),
    rsi: rsi === null ? null : Number(rsi.toFixed(2)),
    volatility: volatility === null
      ? null : Number(volatility.toFixed(2)),
    maxDrawdown: Number(drawdown.toFixed(2)),
    trend,
    riskLevel,
    score,
    signal,
    signalType,
    confidence,
    reasons,
    fundamentalAnalysis: {
      available: false,
      message: "Şirket bilançosu, nakit akışı ve değerleme verileri bu analizde henüz doğrulanmıyor. Teknik sinyal tek başına alım kararı için yeterli değildir."
    },
    disclaimer: "Bu otomatik teknik tarama yatırım tavsiyesi veya getiri garantisi değildir."
  };
}

async function stockAnalysis(symbol, range) {
  const data = await yahooChart(symbol, range);
  const analysis = analyzeSeries(data);

  return {
    status: "ok",
    range,
    analysis,
    history: data.points,
    fetchedAt: new Date().toISOString()
  };
}

// --------------------------------------------------
// OTOMATİK FIRSAT TARAMA
// --------------------------------------------------

async function scanOpportunities() {
  const results = [];
  const errors = [];

  for (const symbol of WATCHLIST) {
    try {
      const data = await yahooChart(symbol, "1y");
      const analysis = analyzeSeries(data);

      results.push(analysis);
    } catch (error) {
      errors.push({
        symbol,
        message: error.message
      });
    }
  }

  const opportunities = results.filter(
    x => x.signalType === "opportunity"
  );

  const watch = results.filter(
    x => x.signalType === "watch"
  );

  const risk = results.filter(
    x => x.signalType === "risk"
  );

  return {
    status: "ok",
    scannedAt: new Date().toISOString(),
    source: "Yahoo Finance",
    scannedCount: results.length,
    opportunityCount: opportunities.length,
    watchCount: watch.length,
    riskCount: risk.length,
    opportunities,
    watch,
    risk,
    all: results,
    errors,
    limitations: [
      "Tarama teknik fiyat verilerine dayanır.",
      "Şirket bilançosu ve temel değerleme henüz doğrulanmamaktadır.",
      "Fonlar için geçmiş performans serisi bu taramaya dahil değildir.",
      "Sinyaller otomatik değerlendirmedir; yatırım tavsiyesi değildir."
    ]
  };
}

// --------------------------------------------------
// API ROUTES
// --------------------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    try {
      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, OPTIONS",
            "access-control-allow-headers": "Content-Type"
          }
        });
      }

      if (path === "/api/status" && method === "GET") {
        return json({
          app: "VESTRA",
          version: "6.0.0",
          status: "online",
          databaseConnected: !!env.DB,
          features: {
            market: true,
            tefasFunds: true,
            stockPrices: true,
            historicalAnalysis: true,
            technicalSignals: true,
            opportunityScanner: true,
            inAppAlerts: "frontend integration required",
            browserNotifications: "frontend permission required",
            pushNotifications: "push server configuration required",
            fundamentalAnalysis: false
          },
          watchlist: WATCHLIST,
          message: "VESTRA analiz API hazır."
        });
      }

      if (path === "/api/market" && method === "GET") {
        return json(await marketData());
      }

      if (path === "/api/stock" && method === "GET") {
        return json(
          await stockData(url.searchParams.get("symbol"))
        );
      }

      if (
        (path === "/api/stock/analysis" ||
         path === "/api/stock/history") &&
        method === "GET"
      ) {
        const symbol = url.searchParams.get("symbol");
        const range = url.searchParams.get("range") || "1y";

        if (!["1y", "5y", "10y"].includes(range)) {
          return json({
            status: "error",
            message: "range yalnızca 1y, 5y veya 10y olabilir."
          }, 400);
        }

        return json(await stockAnalysis(symbol, range));
      }

      if (path === "/api/opportunities" && method === "GET") {
        return json(await scanOpportunities());
      }

      if (path === "/api/funds" && method === "GET") {
        const result = await getTefasFunds();

        const q = (
          url.searchParams.get("search") || ""
        ).trim().toLocaleUpperCase("tr-TR");

        const funds = q
          ? result.funds.filter(f =>
              f.code.includes(q) ||
              f.name.toLocaleUpperCase("tr-TR").includes(q)
            )
          : result.funds;

        return json({
          ...result,
          funds: funds.slice(0, 500),
          filteredCount: funds.length
        });
      }

      if (path === "/api/fund" && method === "GET") {
        const code = (
          url.searchParams.get("code") || ""
        ).trim().toUpperCase();

        if (!code) {
          return json({
            message: "Fon kodu gerekli."
          }, 400);
        }

        const result = await getTefasFunds();
        const fund = result.funds.find(f => f.code === code);

        if (!fund) {
          return json({
            message: "Fon bulunamadı: " + code
          }, 404);
        }

        return json({
          ...fund,
          source: "TEFAS",
          fetchedAt: result.fetchedAt
        });
      }

      if (path.startsWith("/api/")) {
        return json({
          status: "error",
          message: "API yolu bulunamadı."
        }, 404);
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response(
        "VESTRA assets binding is not configured.",
        { status: 500 }
      );

    } catch (error) {
      return json({
        status: "error",
        message: error?.message || "Beklenmeyen sunucu hatası."
      }, 502);
    }
  }
};
