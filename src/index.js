
const MARKET_SOURCE = "https://turkishlirarates.com/data/v1/rates.json";

const TEFAS_SOURCE = "https://www.tefas.gov.tr/api/funds/";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "X-Content-Type-Options": "nosniff"
    }
  });

const errorMessage = (err) =>
  err instanceof Error ? err.message : String(err);

async function fetchJSON(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Accept": "application/json",
      ...(options.headers || {})
    }
  });

  if (!response.ok) {
    throw new Error("Veri kaynağı yanıt vermedi: " + response.status);
  }

  return response.json();
}

function findItem(items, codes, names = []) {
  if (!Array.isArray(items)) return null;

  return items.find(item => {
    const code = String(item.code || "").toUpperCase();
    const name = String(item.name?.tr || item.name || "").toLowerCase();

    return codes.includes(code) ||
      names.some(n => name.includes(n));
  }) || null;
}

function normalizePrice(item) {
  if (!item) return null;

  return {
    alis: Number(item.buy),
    satis: Number(item.sell),
    yuzde: Number.isFinite(Number(item.change_24h))
      ? Number(item.change_24h) * 100
      : null,
    time: item.time || null,
    fresh: item.fresh ?? null,
    sources: item.sources ?? null
  };
}

async function getMarketData() {
  const data = await fetchJSON(MARKET_SOURCE);

  const market = data.market || {};
  const currencies = market.currencies || [];
  const metals = market.gold_silver || [];

  const currency = code =>
    normalizePrice(findItem(currencies, [code]));

  const gold = normalizePrice(
    findItem(metals, ["XAU_GRAM"], ["gram altın"])
  );

  const ons = normalizePrice(
    findItem(metals, ["XAU_OUNCE", "XAU_OZ"], ["ons altın", "gold ounce"])
  );

  const silver = normalizePrice(
    findItem(metals, ["XAG_GRAM"], ["gram gümüş"])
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
      "User-Agent": "Mozilla/5.0 VESTRA/2.0"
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

function extractFunds(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.Data)) return payload.Data;
  if (Array.isArray(payload?.data?.data)) return payload.data.data;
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
      "FONKODU", "fonKodu", "FonKodu", "FONKOD", "code"
    ) || "").trim(),

    name: String(get(
      "FONUNVAN", "fonUnvan", "FonUnvan", "FONADI", "name"
    ) || "").trim(),

    price: get(
      "FIYAT", "fiyat", "SONFIYAT", "sonFiyat", "price"
    ),

    dailyReturn: get(
      "GETIRI", "getiri", "GUNLUKGETIRI", "gunlukGetiri"
    ),

    portfolioSize: get(
      "PORTFOYBUYUKLUK", "portfoyBuyukluk"
    ),

    investorCount: get(
      "KISISAYISI", "kisiSayisi"
    ),

    raw: row
  };
}

async function requestTefas(path, body) {
  return fetchJSON(TEFAS_SOURCE + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Origin": "https://www.tefas.gov.tr",
      "Referer": "https://www.tefas.gov.tr/tr/fon-karsilastirma",
      "User-Agent": "Mozilla/5.0 VESTRA/2.0"
    },
    body: JSON.stringify(body)
  });
}

async function getFunds(search = "") {
  let rows = [];
  let usedDate = null;
  let lastError = null;

  // Hafta sonu veya tatilde son işlem gününü bulmaya çalışır.
  for (let offset = 0; offset < 10; offset++) {
    const date = turkeyDate(offset);

    try {
      const payload = await requestTefas(
        "fonGnlBlgSiraliGetir",
        {
          fonTipi: "YAT",
          fonKodu: "",
          basTarih: date,
          bitTarih: date,
          basSira: 1,
          bitSira: 100000,
          dil: "TR"
        }
      );

      const found = extractFunds(payload);

      if (found.length) {
        rows = found;
        usedDate = date;
        break;
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (!rows.length) {
    throw new Error(
      lastError
        ? "TEFAS verisi alınamadı: " + errorMessage(lastError)
        : "TEFAS üzerinde uygun fon verisi bulunamadı."
    );
  }

  let funds = rows
    .map(normalizeFund)
    .filter(fund => fund.code);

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
    status: "online",
    marketDate: usedDate,
    count: funds.length,
    funds
  };
}

async function getFund(code) {
  const clean = String(code || "")
    .toUpperCase()
    .trim();

  if (!/^[A-Z0-9]{2,15}$/.test(clean)) {
    throw new Error("Geçerli bir fon kodu girin.");
  }

  const list = await getFunds(clean);

  const fund = list.funds.find(
    item => item.code.toUpperCase() === clean
  );

  if (!fund) {
    throw new Error("Fon bulunamadı: " + clean);
  }

  let profile = null;

  try {
    profile = await requestTefas("fonProfilBilgiGetir", {
      fonKodu: clean,
      dil: "TR"
    });
  } catch (err) {
    profile = {
      status: "unavailable",
      message: errorMessage(err)
    };
  }

  let summary = null;

  try {
    summary = await requestTefas("fonBilgiGetir", {
      fonKodu: clean,
      dil: "TR"
    });
  } catch (_) {
    summary = null;
  }

  return {
    app: "VESTRA",
    source: "TEFAS",
    status: "online",
    marketDate: list.marketDate,
    fund,
    profile,
    summary
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (request.method !== "GET") {
      return json({ error: "Bu endpoint GET isteği kabul eder." }, 405);
    }

    if (path === "/api/status") {
      return json({
        app: "VESTRA",
        version: "3.0.0",
        status: "online",
        databaseConnected: Boolean(env.DB),
        liveDataConnected: true,
        modules: {
          bist: "yahoo_finance_delayed",
          funds: "tefas_automatic_catalog",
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
          message: errorMessage(err)
        }, 502);
      }
    }

    if (path === "/api/stock") {
      try {
        const symbol = url.searchParams.get("symbol");
        return json(await getStock(symbol));
      } catch (err) {
        return json({ error: errorMessage(err) }, 502);
      }
    }

    if (path === "/api/funds") {
      try {
        const search = url.searchParams.get("search") || "";
        return json(await getFunds(search));
      } catch (err) {
        return json({
          app: "VESTRA",
          status: "error",
          message: errorMessage(err)
        }, 502);
      }
    }

    if (path === "/api/fund") {
      try {
        const code = url.searchParams.get("code");
        return json(await getFund(code));
      } catch (err) {
        return json({
          app: "VESTRA",
          status: "error",
          message: errorMessage(err)
        }, 502);
      }
    }

    if (path.startsWith("/api/")) {
      return json({ error: "API endpoint bulunamadı." }, 404);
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
