
const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });

const MARKET_SOURCE =
  "https://api.gramhane.com/v1/prices.json";

let marketCache = null;
let marketCacheAt = 0;

async function getMarketData() {
  const now = Date.now();

  if (marketCache && now - marketCacheAt < 60000) {
    return { ...marketCache, cache: "cached" };
  }

  const response = await fetch(MARKET_SOURCE, {
    headers: {
      "Accept": "application/json",
      "User-Agent": "VESTRA/1.0"
    }
  });

  if (!response.ok) {
    throw new Error("Piyasa veri kaynağı yanıt vermedi: " + response.status);
  }

  const data = await response.json();

  if (!data.meta || data.meta.status !== "success") {
    throw new Error("Piyasa verisi geçerli değil.");
  }

  marketCache = {
    app: "VESTRA",
    source: "Gramhane",
    sourceUrl: MARKET_SOURCE,
    fetchedAt: new Date().toISOString(),
    marketDate: data.meta.tarih,
    status: "online",
    currencies: {
      USD: data.kurlar?.USD || null,
      EUR: data.kurlar?.EUR || null,
      GBP: data.kurlar?.GBP || null,
      CHF: data.kurlar?.CHF || null
    },
    metals: {
      GOLD: data.kurlar?.ALTIN || null,
      ONS: data.kurlar?.ONS || null,
      SILVER: data.kurlar?.GUMUS || null
    },
    otherPrices: data.ziynet_ve_diger || {}
  };

  marketCacheAt = now;

  return { ...marketCache, cache: "fresh" };
}

function authorized(request, env) {
  const key = env.VESTRA_API_KEY;

  if (!key) return false;

  return request.headers.get("X-Vestra-Key") === key;
}

async function portfolioAPI(request, env, url) {
  if (!env.DB) {
    return json({ error: "D1 veritabanı bağlantısı bulunamadı." }, 500);
  }

  if (!authorized(request, env)) {
    return json({
      error: "Erişim anahtarı henüz tanımlanmadı veya geçersiz."
    }, 401);
  }

  if (request.method === "GET") {
    const result = await env.DB.prepare(
      `SELECT id, owner, asset_type, asset_name,
       quantity, purchase_price, purchase_date, created_at
       FROM investments ORDER BY id DESC`
    ).all();

    return json({
      app: "VESTRA",
      status: "online",
      investments: result.results || []
    });
  }

  if (request.method === "POST") {
    let body;

    try {
      body = await request.json();
    } catch {
      return json({ error: "Geçersiz JSON verisi." }, 400);
    }

    const owner = String(body.owner || "").trim();
    const assetType = String(body.asset_type || "").trim();
    const assetName = String(body.asset_name || "").trim();
    const quantity = Number(body.quantity);
    const purchasePrice = Number(body.purchase_price);
    const purchaseDate = body.purchase_date
      ? String(body.purchase_date)
      : null;

    if (
      !owner ||
      !assetType ||
      !assetName ||
      !Number.isFinite(quantity) ||
      quantity <= 0 ||
      !Number.isFinite(purchasePrice) ||
      purchasePrice < 0
    ) {
      return json({
        error: "Yatırım bilgileri eksik veya geçersiz."
      }, 400);
    }

    const result = await env.DB.prepare(
      `INSERT INTO investments
       (owner, asset_type, asset_name, quantity, purchase_price, purchase_date)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(
      owner,
      assetType,
      assetName,
      quantity,
      purchasePrice,
      purchaseDate
    ).run();

    return json({
      status: "success",
      message: "Yatırım kaydedildi.",
      id: result.meta.last_row_id
    }, 201);
  }

  if (request.method === "DELETE") {
    const id = Number(url.searchParams.get("id"));

    if (!Number.isInteger(id) || id <= 0) {
      return json({ error: "Geçerli bir yatırım numarası gerekli." }, 400);
    }

    const result = await env.DB.prepare(
      "DELETE FROM investments WHERE id = ?"
    ).bind(id).run();

    if (!result.meta.changes) {
      return json({ error: "Yatırım kaydı bulunamadı." }, 404);
    }

    return json({
      status: "success",
      message: "Yatırım kaydı silindi."
    });
  }

  return json({ error: "Desteklenmeyen işlem." }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/status") {
      return json({
        app: "VESTRA",
        version: "1.2.0",
        status: "online",
        databaseConnected: Boolean(env.DB),
        liveDataConnected: true,
        message: "VESTRA API çalışıyor.",
        sources: {
          bist: "not_connected",
          funds: "not_connected",
          currency: "gramhane",
          gold: "gramhane",
          silver: "gramhane",
          realEstate: "not_connected"
        }
      });
    }

    if (url.pathname === "/api/market") {
      try {
        return json(await getMarketData());
      } catch (error) {
        return json({
          app: "VESTRA",
          status: "error",
          message: error.message,
          source: "Gramhane"
        }, 502);
      }
    }

    if (url.pathname === "/api/portfolio") {
      try {
        return await portfolioAPI(request, env, url);
      } catch (error) {
        return json({
          error: "Portföy işlemi başarısız.",
          message: error.message
        }, 500);
      }
    }

    if (url.pathname.startsWith("/api/")) {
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



