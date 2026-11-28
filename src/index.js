
// VESTRA Cloudflare Worker — Market + TEFAS API
// Piyasa, BIST ve fon verileri. Arsa/tarla ve konut modülleri korunur.

const MARKET_URL = "https://turkishlirarates.com/data/v1/rates.json";
const TEFAS_URL = "https://www.tefas.gov.tr/api/funds/fonGnlBlgSiraliGetir";
const YAHOO_URL = "https://query1.finance.yahoo.com/v8/finance/chart/";

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra
    }
  });

const num = v => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : null;
};

const first = (...v) => v.find(x => x !== undefined && x !== null && x !== "");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const trDate = d =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(d);

const compactDate = d => trDate(d).replaceAll("-", "");

const tefasHeaders = {
  "accept": "application/json, text/plain, */*",
  "content-type": "application/json",
  "origin": "https://www.tefas.gov.tr",
  "referer": "https://www.tefas.gov.tr/tr/fon-karsilastirma",
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/146.0.0.0 Safari/537.36"
};

// TEFAS yanıtındaki farklı liste biçimlerini tanır.
function listFromTefas(data) {
  if (Array.isArray(data)) return data;

  const candidates = [
    data?.resultList,
    data?.ResultList,
    data?.data,
    data?.Data,
    data?.fonlar,
    data?.funds,
    data?.items,
    data?.result,
    data?.Result,
    data?.data?.resultList,
    data?.Data?.resultList
  ];

  return candidates.find(Array.isArray) || [];
}

function normalizeFund(x, fallbackDate) {
  return {
    code: String(first(
      x.code,
      x.fonKodu,
      x.fonKod,
      x.FONKODU,
      x.kod,
      ""
    )).trim().toUpperCase(),

    name: String(first(
      x.name,
      x.fonAdi,
      x.fonUnvan,
      x.fonUnvanı,
      x.FONUNVAN,
      x.unvan,
      ""
    )).trim(),

    price: num(first(
      x.price,
      x.fiyat,
      x.sonFiyat,
      x.FIYAT
    )),

    date: String(first(
      x.date,
      x.tarih,
      x.fiyatTarih,
      x.TARIH,
      fallbackDate
    )),

    fundType: String(first(
      x.fundType,
      x.fonTipi,
      x.fonTur,
      "Yatırım Fonu"
    )),

    totalValue: num(first(
      x.totalValue,
      x.portfoyBuyukluk,
      x.portfoyDeger
    )),

    shareCount: num(first(
      x.shareCount,
      x.tedPaySayisi,
      x.paySayisi
    )),

    investorCount: num(first(
      x.investorCount,
      x.kisiSayisi,
      x.yatirimciSayisi
    ))
  };
}

// TEFAS'ın beklediği tüm alanlar gönderilir.
async function requestTefas(date) {
  const body = {
    fonTipi: "YAT",
    fonKodu: null,
    aramaMetni: null,
    fonTurKod: null,
    fonGrubu: null,
    sfonTurKod: null,
    basTarih: date,
    bitTarih: date,
    basSira: 1,
    bitSira: 100000,
    dil: "TR"
  };

  let response;
  let raw = "";

  // 429 durumunda kontrollü yeniden deneme.
  for (let attempt = 0; attempt < 4; attempt++) {
    response = await fetch(TEFAS_URL, {
      method: "POST",
      headers: tefasHeaders,
      body: JSON.stringify(body)
    });

    raw = await response.text();

    if (response.status !== 429) break;

    if (attempt < 3) {
      await sleep([1500, 3000, 6000][attempt]);
    }
  }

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
    throw new Error("TEFAS geçerli JSON döndürmedi.");
  }

  const errorMessage = String(
    data?.errorMessage || data?.ErrorMessage || ""
  );

  // TEFAS boş tarih yanıtında bu mesajı verebiliyor.
  // Önceki iş gününü denemek için boş liste döndürülür.
  if (/index 0 out of bounds/i.test(errorMessage)) {
    return [];
  }

  if (errorMessage) {
    throw new Error(errorMessage);
  }

  const list = listFromTefas(data);

  return list
    .map(x => normalizeFund(x, date))
    .filter(x => x.code && x.price !== null);
}

// Son 7 iş gününü kontrol eder; hafta sonlarını atlar.
async function getTefasFunds() {
  const cache = caches.default;
  const cacheKey = new Request(
    "https://vestra-cache.internal/api/funds/all-v2"
  );

  const cached = await cache.match(cacheKey);

  if (cached) {
    return await cached.json();
  }

  const now = new Date();
  let funds = [];
  let usedDate = "";
  let lastError = null;
  let checkedBusinessDays = 0;

  for (let back = 0; back < 14 && checkedBusinessDays < 7; back++) {
    const d = new Date(now.getTime() - back * 86400000);
    const weekday = d.getUTCDay();

    if (weekday === 0 || weekday === 6) continue;

    checkedBusinessDays++;

    const date = compactDate(d);

    try {
      const result = await requestTefas(date);

      if (result.length > 0) {
        funds = result;
        usedDate =
          date.slice(0, 4) + "-" +
          date.slice(4, 6) + "-" +
          date.slice(6, 8);
        break;
      }
    } catch (e) {
      lastError = e;

      // Hız sınırı oluştuysa tekrar tekrar istek göndermeyelim.
      if (String(e.message).includes("429")) {
        break;
      }
    }
  }

  if (!funds.length) {
    throw new Error(
      lastError?.message ||
      "TEFAS son 7 iş günü içinde fon listesi döndürmedi."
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
          ? null
          : num(x.change_24h) * 100
      };
    }
  }

  const g =
    byCode(metals, "XAU_GRAM") ||
    metals.find(x => /gram altın/i.test(x.name?.tr || ""));

  const s =
    byCode(metals, "XAG_GRAM") ||
    metals.find(x => /gram gümüş/i.test(x.name?.tr || ""));

  const o =
    byCode(metals, "XAU_OUNCE") ||
    metals.find(x => /ons altın/i.test(x.name?.tr || ""));

  const q =
    byCode(metals, "XAU_QUARTER") ||
    metals.find(x => /çeyrek/i.test(x.name?.tr || ""));

  const metal = {};

  if (g) {
    metal.GOLD = {
      buy: num(g.buy),
      sell: num(g.sell),
      change_24h: g.change_24h == null ? null : num(g.change_24h) * 100
    };
  }

  if (s) {
    metal.SILVER = {
      buy: num(s.buy),
      sell: num(s.sell),
      change_24h: s.change_24h == null ? null : num(s.change_24h) * 100
    };
  }

  if (o) {
    metal.ONS = {
      buy: num(o.buy),
      sell: num(o.sell),
      change_24h: o.change_24h == null ? null : num(o.change_24h) * 100
    };
  }

  const otherPrices = {};

  if (q) {
    otherPrices["Çeyrek altın"] = {
      buy: num(q.buy),
      sell: num(q.sell),
      change_24h: q.change_24h == null ? null : num(q.change_24h) * 100
    };
  }

  return {
    status: market?.status === "down" ? "offline" : "live",
    source: "TurkishLiraRates",
    sourceUrl: "https://turkishlirarates.com/",
    fetchedAt: raw?.generated || market?.checked || new Date().toISOString(),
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
    throw new Error("Piyasa veri kaynağı HTTP " + r.status);
  }

  const raw = await r.json();
  const data = normalizeMarket(raw);

  if (
    !Object.keys(data.currencies).length &&
    !Object.keys(data.metals).length
  ) {
    throw new Error("Piyasa kaynağı boş veri döndürdü.");
  }

  return data;
}

async function stockData(symbol) {
  const clean = String(symbol || "")
    .toUpperCase()
    .replace(/[^A-Z0-9.]/g, "")
    .replace(/\.IS$/, "");

  if (!clean) {
    throw new Error("Hisse kodu gerekli.");
  }

  const r = await fetch(
    YAHOO_URL +
    encodeURIComponent(clean + ".IS") +
    "?range=5d&interval=1d",
    {
      headers: {
        "user-agent": "Mozilla/5.0",
        "accept": "application/json"
      },
      cf: { cacheTtl: 60, cacheEverything: true }
    }
  );

  if (!r.ok) {
    throw new Error("Hisse veri kaynağı HTTP " + r.status);
  }

  const j = await r.json();
  const result = j?.chart?.result?.[0];

  if (!result) {
    throw new Error("Hisse verisi bulunamadı: " + clean);
  }

  return {
    symbol: clean,
    price: num(result.meta?.regularMarketPrice),
    currency: result.meta?.currency || "TRY",
    marketTime: result.meta?.regularMarketTime
      ? new Date(result.meta.regularMarketTime * 1000).toISOString()
      : null,
    source: "Yahoo Finance (gecikmeli olabilir)"
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/api/status") {
        return json({
          app: "VESTRA",
          version: "4.1.0",
          status: "online",
          databaseConnected: !!env.DB,
          liveDataConnected: "source_check_on_request",
          modules: {
            bist: "Yahoo Finance (gecikmeli olabilir)",
            funds: "TEFAS son yayımlanan fon verisi",
            currency: "TurkishLiraRates",
            gold: "TurkishLiraRates",
            silver: "TurkishLiraRates",
            realEstate: "mevcut manuel modül korunuyor"
          },
          message: "API hazır; piyasa ve fon kaynakları istek üzerine kontrol edilir."
        });
      }

      if (url.pathname === "/api/market" && request.method === "GET") {
        return json(await marketData());
      }

      if (url.pathname === "/api/stock" && request.method === "GET") {
        return json(await stockData(url.searchParams.get("symbol")));
      }

      if (url.pathname === "/api/funds" && request.method === "GET") {
        const result = await getTefasFunds();

        const q = (url.searchParams.get("search") || "")
          .trim()
          .toLocaleUpperCase("tr-TR");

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

      if (url.pathname === "/api/fund" && request.method === "GET") {
        const code = (url.searchParams.get("code") || "")
          .trim()
          .toUpperCase();

        if (!code) {
          return json({ message: "Fon kodu gerekli." }, 400);
        }

        const result = await getTefasFunds();
        const fund = result.funds.find(f => f.code === code);

        if (!fund) {
          return json({ message: "Fon bulunamadı: " + code }, 404);
        }

        return json({
          ...fund,
          source: "TEFAS",
          fetchedAt: result.fetchedAt
        });
      }

      if (url.pathname.startsWith("/api/")) {
        return json({ message: "API yolu bulunamadı." }, 404);
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response(
        "VESTRA assets binding is not configured.",
        { status: 500 }
      );

    } catch (e) {
      const message = e?.message || "Beklenmeyen sunucu hatası.";

      return json({
        status: "error",
        message
      }, 502);
    }
  }
};
