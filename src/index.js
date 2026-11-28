
const MARKET_SOURCE =
  "https://turkishlirarates.com/data/v1/rates.json";

const TEFAS_SOURCE =
  "https://www.tefas.gov.tr/api/funds/";

const FUND_CACHE_HOURS = 6;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "X-Content-Type-Options": "nosniff"
    }
  });

const messageOf = err =>
  err instanceof Error ? err.message : String(err);

async function fetchJSON(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(options.headers || {})
    }
  });

  if (!response.ok) {
    throw new Error(
      "Veri kaynağı yanıt vermedi: " + response.status
    );
  }

  return response.json();
}

// -----------------------------------------
// ALTIN VE DÖVİZ
// -----------------------------------------

function findItem(items, code, name = "") {
  if (!Array.isArray(items)) return null;

  return items.find(item => {
    const itemCode = String(item.code || "").toUpperCase();
    const itemName = String(
      item.name?.tr || item.name || ""
    ).toLocaleLowerCase("tr-TR");

    return itemCode === code ||
      (name && itemName.includes(name.toLocaleLowerCase("tr-TR")));
  }) || null;
}

function normalizePrice(item) {
  if (!item) return null;

  return {
    alis: Number.isFinite(Number(item.buy))
      ? Number(item.buy)
      : null,

    satis: Number.isFinite(Number(item.sell))
      ? Number(item.sell)
      : null,

    yuzde: Number.isFinite(Number(item.change_24h))
      ? Number(item.change_24h) * 100
      : null,

    time: item.time || null,
    fresh: item.fresh ?? null,
    sources: item.sources ?? null,
    unit: item.unit || null
  };
}

async function getMarketData() {
  const data = await fetchJSON(MARKET_SOURCE);

  const market = data.market || {};
  const currencies = market.currencies || [];
  const metals = market.gold_silver || [];

  const currency = code =>
    normalizePrice(findItem(currencies, code));

  const gold = normalizePrice(
    findItem(metals, "XAU_GRAM", "gram altın")
  );

  const ons = normalizePrice(
    findItem(metals, "XAU_OUNCE", "ons altın")
  );

  const silver = normalizePrice(
    findItem(metals, "XAG_GRAM", "gram gümüş")
  );

  const otherPrices = {};

  for (const item of metals) {
    const name = item.name?.tr || item.code;
    otherPrices[name] = normalizePrice(item);
  }

  return {
    app: "VESTRA",
    source: "TurkishLiraRates",
    sourceUrl: MARKET_SOURCE,
    fetchedAt: data.generated || new Date().toISOString(),
    marketDate: market.updated || null,
    checkedAt: market.checked || null,
    status: market.status || "unknown",

    currencies: {
      USD: currency("USD"),
      EUR: currency("EUR"),
      GBP: currency("GBP"),
      CHF: currency("CHF")
    },

    metals: {
      GOLD: gold,
      ONS: ons,
      SILVER: silver
    },

    otherPrices,

    attribution: data.attribution || {
      text: "TurkishLiraRates",
      url: "https://turkishlirarates.com/"
    },

    dataNote: market.note || null
  };
}

// -----------------------------------------
// BORSA İSTANBUL
// -----------------------------------------

async function getStock(symbol) {
  const clean = String(symbol || "")
    .toUpperCase()
    .trim()
    .replace(/\.IS$/, "");

  if (!/^[A-Z0-9]{3,12}$/.test(clean)) {
    throw new Error("Geçerli bir BIST hisse kodu girin.");
  }

  const yahooSymbol = clean + ".IS";

  const endpoint =
    "https://query1.finance.yahoo.com/v8/finance/chart/" +
    encodeURIComponent(yahooSymbol) +
    "?range=1y&interval=1d";

  const payload = await fetchJSON(endpoint, {
    headers: {
      "User-Agent": "Mozilla/5.0 VESTRA/3.1"
    }
  });

  const result = payload.chart?.result?.[0];

  if (!result) {
    throw new Error("Bu hisse için fiyat verisi bulunamadı.");
  }

  const meta = result.meta || {};
  const quote = result.indicators?.quote?.[0] || {};
  const timestamps = result.timestamp || [];

  const closes = (quote.close || [])
    .filter(Number.isFinite);

  const current = Number(
    meta.regularMarketPrice ?? closes.at(-1)
  );

  const previous = Number(
    meta.chartPreviousClose ?? meta.previousClose
  );

  if (!Number.isFinite(current)) {
    throw new Error("Hisse fiyatı alınamadı.");
  }

  const change = Number.isFinite(previous) && previous !== 0
    ? ((current - previous) / previous) * 100
    : null;

  const history = timestamps.map((time, index) => ({
    date: new Date(time * 1000).toISOString().slice(0, 10),
    close: quote.close?.[index] ?? null
  })).filter(item => Number.isFinite(item.close));

  return {
    symbol: clean,
    yahooSymbol,
    name: meta.longName || meta.shortName || clean,
    currency: meta.currency || "TRY",
    price: current,
    previousClose: Number.isFinite(previous) ? previous : null,
    changePercent: change,

    marketTime: meta.regularMarketTime
      ? new Date(meta.regularMarketTime * 1000).toISOString()
      : null,

    exchange: meta.exchangeName || "BIST",
    source: "Yahoo Finance",
    sourceType: "Üçüncü taraf, gecikmeli olabilir",
    history
  };
}

// -----------------------------------------
// TARİH
// -----------------------------------------

function turkeyDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const values = {};

  for (const part of parts) {
    values[part.type] = part.value;
  }

  const date = new Date(Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day) - offsetDays
  ));

  return date.toISOString().slice(0, 10).replaceAll("-", "");
}

function latestWeekdayDate() {
  for (let offset = 0; offset < 4; offset++) {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() - offset);

    const weekday = new Intl.DateTimeFormat("en-US", {
      timeZone: "Europe/Istanbul",
      weekday: "short"
    }).format(date);

    if (weekday !== "Sat" && weekday !== "Sun") {
      return turkeyDate(offset);
    }
  }

  return turkeyDate(1);
}

// -----------------------------------------
// TEFAS FON VERİSİ
// -----------------------------------------

function extractFunds(payload) {
  if (Array.isArray(payload)) return payload;

  if (Array.isArray(payload?.resultList)) {
    return payload.resultList;
  }

  if (Array.isArray(payload?.data)) {
    return payload.data;
  }

  if (Array.isArray(payload?.Data)) {
    return payload.Data;
  }

  if (Array.isArray(payload?.data?.data)) {
    return payload.data.data;
  }

  return [];
}

function normalizeFund(row) {
  const get = (...keys) => {
    for (const key of keys) {
      if (row[key] !== undefined && row[key] !== null) {
        return row[key];
      }
    }

    return null;
  };

  return {
    code: String(get(
      "fonKodu",
      "FonKodu",
      "FONKODU",
      "fonKod",
      "FONKOD",
      "code"
    ) || "").trim().toUpperCase(),

    name: String(get(
      "fonUnvan",
      "FonUnvan",
      "FONUNVAN",
      "fonAdi",
      "FONADI",
      "name"
    ) || "").trim(),

    date: get(
      "tarih",
      "TARIH",
      "date"
    ),

    price: get(
      "fiyat",
      "FIYAT",
      "sonFiyat",
      "SONFIYAT",
      "price"
    ),

    shares: get(
      "tedPaySayisi",
      "TEDPAYSAYISI"
    ),

    investorCount: get(
      "kisiSayisi",
      "KISISAYISI"
    ),

    portfolioSize: get(
      "portfoyBuyukluk",
      "PORTFOYBUYUKLUK"
    )
  };
}

async function requestTefas(path, body) {
  const response = await fetch(TEFAS_SOURCE + path, {
    method: "POST",

    headers: {
      "Accept": "application/json, text/plain, */*",
      "Content-Type": "application/json",
      "Origin": "https://www.tefas.gov.tr",
      "Referer": "https://www.tefas.gov.tr/",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
    },

    body: JSON.stringify(body)
  });

  if (response.status === 429) {
    throw new Error("TEFAS 429: İstek sınırı aşıldı.");
  }

  if (!response.ok) {
    throw new Error("TEFAS yanıt vermedi: " + response.status);
  }

  const text = await response.text();

  if (!text) {
    throw new Error("TEFAS boş yanıt verdi.");
  }

  return JSON.parse(text);
}

// D1 tablosunu otomatik oluşturur.
async function ensureFundTable(env) {
  if (!env.DB) {
    throw new Error("VESTRA veritabanı bağlantısı bulunamadı.");
  }

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS fund_catalog_cache (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      catalog_json TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      market_date TEXT
    )
  `).run();
}

async function readFundCache(env) {
  await ensureFundTable(env);

  const row = await env.DB.prepare(
    "SELECT catalog_json, fetched_at, market_date FROM fund_catalog_cache WHERE id = 1"
  ).first();

  if (!row) return null;

  try {
    return {
      catalog: JSON.parse(row.catalog_json),
      fetchedAt: row.fetched_at,
      marketDate: row.market_date
    };
  } catch (_) {
    return null;
  }
}

async function saveFundCache(env, catalog) {
  await env.DB.prepare(`
    INSERT INTO fund_catalog_cache
      (id, catalog_json, fetched_at, market_date)
    VALUES
      (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      catalog_json = excluded.catalog_json,
      fetched_at = excluded.fetched_at,
      market_date = excluded.market_date
  `).bind(
    JSON.stringify(catalog.funds),
    catalog.fetchedAt,
    catalog.marketDate
  ).run();
}

function isFundCacheFresh(cache) {
  if (!cache?.fetchedAt) return false;

  const age = Date.now() - new Date(cache.fetchedAt).getTime();

  return Number.isFinite(age) &&
    age >= 0 &&
    age < FUND_CACHE_HOURS * 60 * 60 * 1000;
}

async function downloadFundCatalog() {
  const date = latestWeekdayDate();

  const body = {
    fonTipi: "YAT",
    fonKodu: null,
    aramaMetni: null,
    fonTurKod: null,
    fonGrubu: null,
    sfonTurKod: null,
    fonTurAciklama: null,
    kurucuKod: null,
    basTarih: date,
    bitTarih: date,
    basSira: 1,
    bitSira: 100000,
    dil: "TR",
    sFonTurKod: "",
    fonKod: "",
    fonGrup: "",
    fonUnvanTip: ""
  };

  const payload = await requestTefas(
    "fonGnlBlgSiraliGetir",
    body
  );

  const rows = extractFunds(payload);

  const funds = rows
    .map(normalizeFund)
    .filter(fund => fund.code);

  if (!funds.length) {
    throw new Error("TEFAS fon listesi boş döndü.");
  }

  return {
    funds,
    marketDate: date,
    fetchedAt: new Date().toISOString()
  };
}

async function getFunds(env, search = "") {
  const cached = await readFundCache(env);

  let catalog = null;
  let cacheStatus = "fresh";

  if (cached && isFundCacheFresh(cached)) {
    catalog = {
      funds: cached.catalog,
      marketDate: cached.marketDate,
      fetchedAt: cached.fetchedAt
    };
  } else {
    try {
      catalog = await downloadFundCatalog();
      await saveFundCache(env, catalog);
      cacheStatus = "updated";
    } catch (err) {
      if (!cached) {
        throw err;
      }

      // TEFAS erişilemiyorsa son başarılı katalog kullanılır.
      catalog = {
        funds: cached.catalog,
        marketDate: cached.marketDate,
        fetchedAt: cached.fetchedAt
      };

      cacheStatus = "stale";
    }
  }

  let funds = catalog.funds || [];

  if (search) {
    const term = search.toLocaleLowerCase("tr-TR");

    funds = funds.filter(fund =>
      fund.code.toLocaleLowerCase("tr-TR").includes(term) ||
      fund.name.toLocaleLowerCase("tr-TR").includes(term)
    );
  }

  return {
    app: "VESTRA",
    source: "TEFAS",
    status: cacheStatus === "stale" ? "stale" : "online",
    cacheStatus,
    cacheHours: FUND_CACHE_HOURS,
    marketDate: catalog.marketDate,
    fetchedAt: catalog.fetchedAt,
    count: funds.length,
    funds,
    message: cacheStatus === "stale"
      ? "TEFAS erişilemiyor. Son kayıtlı fon listesi gösteriliyor."
      : null
  };
}

async function getFund(env, code) {
  const clean = String(code || "")
    .toUpperCase()
    .trim();

  if (!/^[A-Z0-9]{2,15}$/.test(clean)) {
    throw new Error("Geçerli bir fon kodu girin.");
  }

  const list = await getFunds(env, clean);

  const fund = list.funds.find(
    item => item.code === clean
  );

  if (!fund) {
    throw new Error("Fon bulunamadı: " + clean);
  }

  return {
    app: "VESTRA",
    source: "TEFAS",
    status: list.status,
    marketDate: list.marketDate,
    fetchedAt: list.fetchedAt,
    fund
  };
}

// -----------------------------------------
// ANA WORKER
// -----------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (request.method !== "GET") {
      return json({
        error: "Bu API yalnızca GET isteği kabul eder."
      }, 405);
    }

    if (path === "/api/status") {
      return json({
        app: "VESTRA",
        version: "3.1.0",
        status: "online",
        databaseConnected: Boolean(env.DB),
        liveDataConnected: true,

        modules: {
          bist: "yahoo_finance_delayed",
          funds: "tefas_d1_cached_catalog",
          realEstate: "manual_entry_and_scenarios",
          currency: "turkishlirarates",
          gold: "turkishlirarates",
          silver: "turkishlirarates"
        }
      });
    }

    if (path === "/api/market") {
      try {
        return json(await getMarketData());
      } catch (err) {
        return json({
          app: "VESTRA",
          status: "error",
          message: messageOf(err)
        }, 502);
      }
    }

    if (path === "/api/stock") {
      try {
        const symbol = url.searchParams.get("symbol");
        return json(await getStock(symbol));
      } catch (err) {
        return json({
          error: messageOf(err)
        }, 502);
      }
    }

    if (path === "/api/funds") {
      try {
        const search = url.searchParams.get("search") || "";
        return json(await getFunds(env, search));
      } catch (err) {
        return json({
          app: "VESTRA",
          status: "error",
          message: messageOf(err)
        }, 502);
      }
    }

    if (path === "/api/fund") {
      try {
        const code = url.searchParams.get("code");
        return json(await getFund(env, code));
      } catch (err) {
        return json({
          app: "VESTRA",
          status: "error",
          message: messageOf(err)
        }, 502);
      }
    }

    if (path.startsWith("/api/")) {
      return json({
        error: "API endpoint bulunamadı."
      }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response(
      "VESTRA static assets binding is not configured.",
      { status: 500 }
    );
  }
};
