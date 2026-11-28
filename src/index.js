
// ============================================================
// VESTRA 4.2 — COMPLETE CLOUDFLARE WORKER
// TEFAS retry + stale cache fallback + BIST + market + signals
// ============================================================

const MARKET_URL = "https://turkishlirarates.com/data/v1/rates.json";
const TEFAS_URL = "https://www.tefas.gov.tr/api/funds/fonGnlBlgSiraliGetir";
const YAHOO_URL = "https://query1.finance.yahoo.com/v8/finance/chart/";

const DEFAULT_WATCHLIST = [
  "THYAO", "ASELS", "BIMAS", "TUPRS",
  "AKBNK", "YKBNK", "ISCTR", "EREGL",
  "FROTO", "GARAN", "SAHOL", "KCHOL"
];

const json = (data, status = 200) => new Response(
  JSON.stringify(data),
  {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*"
    }
  }
);

const num = value => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(String(value).replace(",", "."));
  return Number.isFinite(n) ? n : null;
};

const first = (...values) =>
  values.find(value => value !== undefined && value !== null && value !== "");

const trDate = date =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);

const compactDate = date => trDate(date).replaceAll("-", "");

const tefasHeaders = {
  "accept": "application/json, text/plain, */*",
  "content-type": "application/json",
  "origin": "https://www.tefas.gov.tr",
  "referer": "https://www.tefas.gov.tr/tr/fon-karsilastirma",
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"
};

// ============================================================
// TEFAS DATA NORMALIZATION
// ============================================================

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

function normalizeFund(item, fallbackDate) {
  return {
    code: String(first(
      item.code,
      item.fonKodu,
      item.fonKod,
      item.FONKODU,
      item.kod,
      ""
    )).trim().toUpperCase(),

    name: String(first(
      item.name,
      item.fonAdi,
      item.fonUnvan,
      item.FONUNVAN,
      item.unvan,
      ""
    )).trim(),

    price: num(first(
      item.price,
      item.fiyat,
      item.sonFiyat,
      item.FIYAT
    )),

    date: String(first(
      item.date,
      item.tarih,
      item.fiyatTarih,
      item.TARIH,
      fallbackDate
    )),

    fundType: String(first(
      item.fundType,
      item.fonTipi,
      item.fonTur,
      item.FONTIPI,
      "Yatırım Fonu"
    )),

    totalValue: num(first(
      item.totalValue,
      item.portfoyBuyukluk,
      item.portfoyDeger,
      item.PORTFOYBUYUKLUK
    )),

    shareCount: num(first(
      item.shareCount,
      item.tedPaySayisi,
      item.paySayisi,
      item.TEDPAYSAYISI
    )),

    investorCount: num(first(
      item.investorCount,
      item.kisiSayisi,
      item.yatirimciSayisi,
      item.KISISAYISI
    ))
  };
}

// ============================================================
// TEFAS REQUEST WITH RETRY
// ============================================================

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

  let lastError = null;

  // 429 durumunda kontrollü yeniden deneme
  const delays = [1500, 3000, 6000];

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const response = await fetch(TEFAS_URL, {
        method: "POST",
        headers: tefasHeaders,
        body: JSON.stringify(body)
      });

      const raw = await response.text();

      if (response.status === 429) {
        throw new Error("TEFAS HTTP 429 (istek sınırı)");
      }

      if (!response.ok) {
        throw new Error("TEFAS HTTP " + response.status);
      }

      let data;

      try {
        data = JSON.parse(raw);
      } catch {
        throw new Error("TEFAS geçerli JSON döndürmedi.");
      }

      if (data?.errorMessage || data?.ErrorMessage) {
        throw new Error(String(
          data.errorMessage || data.ErrorMessage
        ));
      }

      const rows = listFromTefas(data)
        .map(item => normalizeFund(item, date))
        .filter(item =>
          item.code &&
          item.price !== null &&
          item.price > 0
        );

      return rows;

    } catch (error) {
      lastError = error;

      const is429 = String(error?.message || "").includes("429");

      if (!is429 || attempt === delays.length) {
        break;
      }

      await new Promise(resolve =>
        setTimeout(resolve, delays[attempt])
      );
    }
  }

  throw lastError || new Error("TEFAS verisi alınamadı.");
}

// ============================================================
// TEFAS CACHE MANAGEMENT
// ============================================================

function cacheRequest(key) {
  return new Request(
    "https://vestra-cache.internal/api/funds/" + key
  );
}

async function readFundCache(cache, key) {
  try {
    const response = await cache.match(cacheRequest(key));

    if (!response) return null;

    const data = await response.json();

    if (
      data &&
      Array.isArray(data.funds) &&
      data.funds.length > 0
    ) {
      return data;
    }

    return null;

  } catch {
    return null;
  }
}

async function saveFundCache(cache, result) {
  const response = new Response(
    JSON.stringify(result),
    {
      headers: {
        "content-type": "application/json",
        "cache-control": "public, max-age=21600"
      }
    }
  );

  // Yeni ve eski cache anahtarlarını birlikte güncelle.
  await Promise.allSettled([
    cache.put(cacheRequest("all-v2"), response.clone()),
    cache.put(cacheRequest("all"), response.clone())
  ]);
}

async function getTefasFunds() {
  const cache = caches.default;

  // Önce yeni ve eski sürümün cache kayıtlarını bul.
  const cachedV2 = await readFundCache(cache, "all-v2");
  const cachedOld = await readFundCache(cache, "all");

  const cached = cachedV2 || cachedOld;

  let funds = [];
  let usedDate = "";
  let lastError = null;

  const now = new Date();

  // Son 11 takvim günü içinde yayımlanan iş günü verisini ara.
  for (let back = 0; back < 11; back++) {
    const dateObject = new Date(
      now.getTime() - back * 86400000
    );

    const date = compactDate(dateObject);

    try {
      const rows = await requestTefas(date);

      if (rows.length > 0) {
        funds = rows;

        usedDate =
          date.slice(0, 4) + "-" +
          date.slice(4, 6) + "-" +
          date.slice(6, 8);

        break;
      }

    } catch (error) {
      lastError = error;

      // 429 durumunda başka tarihleri arka arkaya
      // sorgulayarak TEFAS üzerindeki yükü artırma.
      if (String(error?.message || "").includes("429")) {
        break;
      }
    }
  }

  // Canlı veri alındıysa cache'i güncelle.
  if (funds.length > 0) {
    const result = {
      status: "ok",
      source: "TEFAS",
      date: usedDate,
      fetchedAt: new Date().toISOString(),
      count: funds.length,
      stale: false,
      funds
    };

    await saveFundCache(cache, result);

    return result;
  }

  // TEFAS yanıt vermiyorsa son başarılı veriyi
  // kendi gerçek yayın tarihiyle göster.
  if (cached && cached.funds?.length) {
    return {
      ...cached,
      status: "ok",
      stale: true,
      cacheWarning: "TEFAS şu anda yanıt vermiyor. Son başarılı veri gösteriliyor.",
      lastAttemptAt: new Date().toISOString()
    };
  }

  throw new Error(
    lastError?.message ||
    "TEFAS son yayımlanan iş günü için fon verisi döndürmedi."
  );
}

// ============================================================
// MARKET DATA
// ============================================================

function byCode(array, code) {
  return (array || []).find(item =>
    String(item.code || "").toUpperCase() === code
  );
}

function normalizeMarket(raw) {
  const market = raw?.market || raw;

  const currencies = market?.currencies || [];
  const metals =
    market?.gold_silver ||
    market?.metals ||
    [];

  const currencyData = {};

  for (const code of ["USD", "EUR", "GBP", "CHF"]) {
    const item = byCode(currencies, code);

    if (item) {
      currencyData[code] = {
        buy: num(item.buy),
        sell: num(item.sell),
        change_24h:
          item.change_24h == null
            ? null
            : num(item.change_24h) * 100
      };
    }
  }

  const findMetal = (code, pattern) =>
    byCode(metals, code) ||
    metals.find(item =>
      pattern.test(
        item.name?.tr ||
        item.name?.en ||
        item.name ||
        ""
      )
    );

  const gold = findMetal("XAU_GRAM", /gram altın/i);
  const silver = findMetal("XAG_GRAM", /gram gümüş/i);
  const ounce = findMetal("XAU_OUNCE", /ons altın/i);
  const quarter = findMetal("XAU_QUARTER", /çeyrek/i);

  const metalData = {};
  const otherPrices = {};

  if (gold) {
    metalData.GOLD = {
      buy: num(gold.buy),
      sell: num(gold.sell),
      change_24h:
        gold.change_24h == null
          ? null
          : num(gold.change_24h) * 100
    };
  }

  if (silver) {
    metalData.SILVER = {
      buy: num(silver.buy),
      sell: num(silver.sell),
      change_24h:
        silver.change_24h == null
          ? null
          : num(silver.change_24h) * 100
    };
  }

  if (ounce) {
    metalData.ONS = {
      buy: num(ounce.buy),
      sell: num(ounce.sell),
      change_24h:
        ounce.change_24h == null
          ? null
          : num(ounce.change_24h) * 100
    };
  }

  if (quarter) {
    otherPrices["Çeyrek altın"] = {
      buy: num(quarter.buy),
      sell: num(quarter.sell),
      change_24h:
        quarter.change_24h == null
          ? null
          : num(quarter.change_24h) * 100
    };
  }

  return {
    status: market?.status === "down" ? "offline" : "live",
    source: "TurkishLiraRates",
    sourceUrl: "https://turkishlirarates.com/",
    fetchedAt:
      raw?.generated ||
      market?.checked ||
      new Date().toISOString(),
    updatedAt: market?.updated || null,
    currencies: currencyData,
    metals: metalData,
    otherPrices,
    sourceStatus: market?.status || "unknown"
  };
}

async function marketData() {
  const response = await fetch(MARKET_URL, {
    headers: {
      "accept": "application/json"
    },
    cf: {
      cacheTtl: 30,
      cacheEverything: true
    }
  });

  if (!response.ok) {
    throw new Error(
      "Piyasa veri kaynağı HTTP " + response.status
    );
  }

  const raw = await response.json();
  const data = normalizeMarket(raw);

  if (
    !Object.keys(data.currencies).length &&
    !Object.keys(data.metals).length
  ) {
    throw new Error("Piyasa kaynağı boş veri döndürdü.");
  }

  if (data.status !== "live") {
    throw new Error("Piyasa veri kaynağı çevrimdışı.");
  }

  return data;
}

// ============================================================
// BIST / YAHOO FINANCE
// ============================================================

async function yahooChart(
  symbol,
  range = "6mo",
  interval = "1d"
) {
  const clean = String(symbol || "")
    .toUpperCase()
    .replace(/[^A-Z0-9.]/g, "")
    .replace(/\.IS$/, "");

  if (!clean) {
    throw new Error("Hisse kodu gerekli.");
  }

  const response = await fetch(
    YAHOO_URL +
    encodeURIComponent(clean + ".IS") +
    `?range=${range}&interval=${interval}`,
    {
      headers: {
        "user-agent": "Mozilla/5.0",
        "accept": "application/json"
      },
      cf: {
        cacheTtl: 120,
        cacheEverything: true
      }
    }
  );

  if (!response.ok) {
    throw new Error(
      "Yahoo Finance HTTP " +
      response.status +
      " · " +
      clean
    );
  }

  const data = await response.json();
  const result = data?.chart?.result?.[0];

  if (!result) {
    throw new Error(
      "Hisse verisi bulunamadı: " + clean
    );
  }

  const quote =
    result.indicators?.quote?.[0] || {};

  const closes = (quote.close || [])
    .map(num)
    .filter(value => value !== null && value > 0);

  return {
    symbol: clean,
    price:
      num(result.meta?.regularMarketPrice) ??
      closes.at(-1) ??
      null,
    currency: result.meta?.currency || "TRY",
    marketTime:
      result.meta?.regularMarketTime
        ? new Date(
            result.meta.regularMarketTime * 1000
          ).toISOString()
        : null,
    closes,
    source: "Yahoo Finance (gecikmeli olabilir)"
  };
}

async function stockData(symbol) {
  const data = await yahooChart(
    symbol,
    "5d",
    "1d"
  );

  if (data.price === null) {
    throw new Error(
      "Geçerli hisse fiyatı bulunamadı: " +
      data.symbol
    );
  }

  return {
    symbol: data.symbol,
    price: data.price,
    currency: data.currency,
    marketTime: data.marketTime,
    source: data.source
  };
}

// ============================================================
// TECHNICAL ANALYSIS
// ============================================================

function average(values) {
  return values.length
    ? values.reduce((sum, value) => sum + value, 0) /
      values.length
    : null;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (
    let i = values.length - period;
    i < values.length;
    i++
  ) {
    const delta = values[i] - values[i - 1];

    if (delta > 0) gains += delta;
    else losses -= delta;
  }

  if (losses === 0) return 100;

  const rs =
    (gains / period) /
    (losses / period);

  return 100 - (100 / (1 + rs));
}

function analyzeHistory(data) {
  const closes = data.closes;

  if (closes.length < 55 || data.price === null) {
    return null;
  }

  const last = closes.at(-1);
  const previous = closes.at(-2);

  const sma20 = average(closes.slice(-20));
  const sma50 = average(closes.slice(-50));

  const momentum5 =
    (last / closes.at(-6) - 1) * 100;

  const relativeStrength = rsi(closes);

  const trend =
    last > sma20 && sma20 > sma50
      ? "Yükseliş"
      : last < sma20 && sma20 < sma50
        ? "Düşüş"
        : "Yatay / karışık";

  let score = 0;
  const reasons = [];

  if (last > sma20) {
    score += 25;
    reasons.push(
      "Fiyat 20 günlük ortalamanın üzerinde."
    );
  } else {
    score -= 15;
    reasons.push(
      "Fiyat 20 günlük ortalamanın altında."
    );
  }

  if (sma20 > sma50) {
    score += 25;
    reasons.push(
      "20 günlük ortalama 50 günlük ortalamanın üzerinde."
    );
  } else {
    score -= 15;
    reasons.push(
      "Kısa vadeli ortalama uzun vadeli ortalamanın altında."
    );
  }

  if (momentum5 > 0) {
    score += 15;
    reasons.push(
      "Son 5 işlem gününde pozitif momentum."
    );
  } else {
    score -= 10;
    reasons.push(
      "Son 5 işlem gününde negatif momentum."
    );
  }

  if (
    relativeStrength >= 45 &&
    relativeStrength <= 65
  ) {
    score += 20;
    reasons.push(
      "RSI dengeli aralıkta."
    );
  } else if (relativeStrength < 35) {
    score += 8;
    reasons.push(
      "RSI düşük; tepki ihtimali kadar düşüş riski de izlenmeli."
    );
  } else if (relativeStrength > 70) {
    score -= 15;
    reasons.push(
      "RSI yüksek; aşırı alım riski var."
    );
  }

  if (last > previous) {
    score += 5;
    reasons.push(
      "Son kapanış bir önceki kapanışın üzerinde."
    );
  }

  score = Math.max(0, Math.min(100, score));

  const category =
    (
      last > sma20 &&
      sma20 > sma50 &&
      momentum5 > 0 &&
      relativeStrength >= 40 &&
      relativeStrength <= 68 &&
      score >= 65
    )
      ? "opportunity"
      : (
          last < sma50 &&
          relativeStrength < 45
        )
        ? "risk"
        : "watch";

  return {
    symbol: data.symbol,
    price: data.price,
    rsi: Number(relativeStrength.toFixed(1)),
    score,
    confidence: null,
    trend,

    riskLevel:
      category === "risk"
        ? "Yüksek"
        : category === "opportunity"
          ? "Orta"
          : "Orta / Belirsiz",

    reasons,
    source: data.source,
    marketTime: data.marketTime,

    signal:
      category === "opportunity"
        ? "ALIM FIRSATI"
        : category === "risk"
          ? "RİSKLİ GÖRÜNÜM"
          : "İZLE",

    signalType: category,
    momentum5: Number(momentum5.toFixed(2)),
    sma20: Number(sma20.toFixed(2)),
    sma50: Number(sma50.toFixed(2))
  };
}

// ============================================================
// OPPORTUNITY SCANNER
// ============================================================

async function opportunityScan(env) {
  const configured = String(
    env.VESTRA_WATCHLIST || ""
  )
    .split(",")
    .map(value => value.trim().toUpperCase())
    .filter(Boolean);

  const symbols = [
    ...new Set(
      configured.length
        ? configured
        : DEFAULT_WATCHLIST
    )
  ].slice(0, 25);

  const settled = await Promise.allSettled(
    symbols.map(symbol =>
      yahooChart(symbol, "6mo", "1d")
    )
  );

  const groups = {
    opportunities: [],
    watch: [],
    risk: []
  };

  const errors = [];

  settled.forEach((result, index) => {
    if (result.status === "rejected") {
      errors.push({
        symbol: symbols[index],
        message:
          result.reason?.message ||
          "Veri alınamadı"
      });
      return;
    }

    const item = analyzeHistory(result.value);

    if (!item) {
      errors.push({
        symbol: symbols[index],
        message: "Yeterli geçmiş fiyat verisi yok"
      });
      return;
    }

    const group =
      item.signalType === "opportunity"
        ? "opportunities"
        : item.signalType === "risk"
          ? "risk"
          : "watch";

    groups[group].push(item);
  });

  return {
    status: "ok",
    source: "Yahoo Finance historical daily data",
    scannedAt: new Date().toISOString(),
    scannedCount: settled.length - errors.length,
    requestedCount: symbols.length,
    opportunities: groups.opportunities,
    watch: groups.watch,
    risk: groups.risk,
    errors,
    message:
      "Teknik tarama yaklaşık 6 aylık günlük fiyat geçmişine dayanır. Fiyatlar gecikmeli olabilir; sonuçlar kesin alım/satım tavsiyesi değildir."
  };
}

// ============================================================
// API ROUTER
// ============================================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,OPTIONS",
          "access-control-allow-headers": "content-type"
        }
      });
    }

    try {
      if (
        url.pathname === "/api/status" &&
        request.method === "GET"
      ) {
        return json({
          app: "VESTRA",
          version: "4.2.0",
          status: "online",
          databaseConnected: !!env.DB,
          liveDataConnected: "checked_on_request",

          modules: {
            bist: "Yahoo Finance (gecikmeli olabilir)",
            funds: "TEFAS + son başarılı veri önbelleği",
            currency: "TurkishLiraRates",
            opportunities: "6 aylık günlük teknik tarama",
            realEstate: "manuel takip"
          },

          message: "VESTRA API hazır."
        });
      }

      if (
        url.pathname === "/api/market" &&
        request.method === "GET"
      ) {
        return json(await marketData());
      }

      if (
        url.pathname === "/api/stock" &&
        request.method === "GET"
      ) {
        return json(
          await stockData(
            url.searchParams.get("symbol")
          )
        );
      }

      if (
        url.pathname === "/api/opportunities" &&
        request.method === "GET"
      ) {
        return json(await opportunityScan(env));
      }

      // FON LİSTESİ
      if (
        url.pathname === "/api/funds" &&
        request.method === "GET"
      ) {
        const result = await getTefasFunds();

        const query = (
          url.searchParams.get("search") || ""
        )
          .trim()
          .toLocaleUpperCase("tr-TR");

        const funds = query
          ? result.funds.filter(fund =>
              fund.code.includes(query) ||
              fund.name
                .toLocaleUpperCase("tr-TR")
                .includes(query)
            )
          : result.funds;

        return json({
          ...result,
          funds: funds.slice(0, 500),
          filteredCount: funds.length
        });
      }

      // TEK FON SORGUSU
      if (
        url.pathname === "/api/fund" &&
        request.method === "GET"
      ) {
        const code = (
          url.searchParams.get("code") || ""
        )
          .trim()
          .toUpperCase();

        if (!code) {
          return json({
            status: "error",
            message: "Fon kodu gerekli."
          }, 400);
        }

        const result = await getTefasFunds();

        const fund = result.funds.find(
          item => item.code === code
        );

        if (!fund) {
          return json({
            status: "error",
            message: "Fon bulunamadı: " + code
          }, 404);
        }

        return json({
          ...fund,
          source: "TEFAS",
          fetchedAt: result.fetchedAt,
          stale: result.stale || false
        });
      }

      if (url.pathname.startsWith("/api/")) {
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
        message:
          error?.message ||
          "Beklenmeyen sunucu hatası."
      }, 502);
    }
  }
};
