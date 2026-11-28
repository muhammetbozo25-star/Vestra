
const MARKET_SOURCE = "https://api.gramhane.com/v1/prices.json";
const SESSION_COOKIE = "vestra_session";
const SESSION_DAYS = 30;
const PASSWORD_ITERATIONS = 150000;

const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    }
  });

const error = (message, status = 400) => json({ error: message }, status);

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function ensureSchema(DB) {
  await DB.prepare(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  const columns = await DB.prepare("PRAGMA table_info(users)").all();
  const names = (columns.results || []).map(column => column.name);

  if (!names.includes("password_hash")) {
    await DB.prepare("ALTER TABLE users ADD COLUMN password_hash TEXT").run();
  }

  if (!names.includes("salt")) {
    await DB.prepare("ALTER TABLE users ADD COLUMN salt TEXT").run();
  }

  await DB.prepare(`
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  await DB.prepare(`
    CREATE TABLE IF NOT EXISTS investments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner TEXT NOT NULL,
      asset_type TEXT NOT NULL,
      asset_name TEXT NOT NULL,
      quantity REAL NOT NULL,
      purchase_price REAL NOT NULL,
      purchase_date TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
}

function bytesToHex(bytes) {
  return Array.from(bytes)
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function sha256(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return bytesToHex(new Uint8Array(digest));
}

async function hashPassword(password, saltHex) {
  const salt = hexToBytes(saltHex);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PASSWORD_ITERATIONS,
      hash: "SHA-256"
    },
    key,
    256
  );

  return bytesToHex(new Uint8Array(bits));
}

function makeRandomHex(length = 32) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }

  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

function getCookie(request, name) {
  const cookieHeader = request.headers.get("Cookie") || "";
  const item = cookieHeader
    .split(";")
    .map(part => part.trim())
    .find(part => part.startsWith(name + "="));

  return item ? item.slice(name.length + 1) : null;
}

function sessionCookie(token, maxAge = SESSION_DAYS * 86400) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

function checkOrigin(request) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) {
    return false;
  }
  return true;
}

async function createSession(DB, userId) {
  const token = makeRandomHex(32);
  const tokenHash = await sha256(token);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();

  await DB.prepare(`
    INSERT INTO sessions (user_id, token_hash, expires_at)
    VALUES (?, ?, ?)
  `).bind(userId, tokenHash, expiresAt).run();

  return token;
}

async function getSession(request, DB) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;

  const tokenHash = await sha256(token);
  const row = await DB.prepare(`
    SELECT users.id, users.username, sessions.id AS session_id
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ?
      AND sessions.expires_at > ?
    LIMIT 1
  `).bind(tokenHash, new Date().toISOString()).first();

  return row || null;
}

async function getMarketData() {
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

  return {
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
}

async function handleApi(request, env, url) {
  const DB = env.DB;

  if (!DB) {
    return error("D1 veritabanı bağlantısı bulunamadı.", 500);
  }

  await ensureSchema(DB);

  if (url.pathname === "/api/status" && request.method === "GET") {
    return json({
      app: "VESTRA",
      version: "1.3.0",
      status: "online",
      databaseConnected: true,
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

  if (url.pathname === "/api/market" && request.method === "GET") {
    try {
      return json(await getMarketData());
    } catch (err) {
      return json({
        app: "VESTRA",
        status: "error",
        message: err.message,
        source: "Gramhane"
      }, 502);
    }
  }

  if (url.pathname === "/api/auth/setup-status" && request.method === "GET") {
    const count = await DB.prepare("SELECT COUNT(*) AS total FROM users").first();
    return json({
      app: "VESTRA",
      needsSetup: Number(count?.total || 0) === 0,
      userCount: Number(count?.total || 0)
    });
  }

  if (url.pathname === "/api/auth/setup" && request.method === "POST") {
    if (!checkOrigin(request)) return error("Geçersiz istek kaynağı.", 403);

    const suppliedKey = (request.headers.get("Authorization") || "")
      .replace(/^Bearer\s+/i, "");
    if (!env.VESTRA_API_KEY || !safeEqual(suppliedKey, env.VESTRA_API_KEY)) {
      return error("Kurulum anahtarı hatalı.", 401);
    }

    const count = await DB.prepare("SELECT COUNT(*) AS total FROM users").first();
    if (Number(count?.total || 0) !== 0) {
      return error("İlk kurulum daha önce yapılmış.", 409);
    }

    const body = await readBody(request);
    if (!body || !Array.isArray(body.users) || body.users.length !== 2) {
      return error("Tam olarak iki kullanıcı bilgisi gönderilmelidir.");
    }

    const usernames = new Set();

    for (const user of body.users) {
      if (
        typeof user.username !== "string" ||
        !/^[A-Za-z0-9_-]{3,30}$/.test(user.username) ||
        typeof user.password !== "string" ||
        user.password.length < 12 ||
        user.password.length > 128
      ) {
        return error("Kullanıcı adı 3-30 karakter; şifre 12-128 karakter olmalıdır.");
      }

      const normalized = user.username.toLowerCase();
      if (usernames.has(normalized)) {
        return error("İki kullanıcı adı birbirinden farklı olmalıdır.");
      }
      usernames.add(normalized);
    }

    const statements = [];

    for (const user of body.users) {
      const salt = makeRandomHex(16);
      const passwordHash = await hashPassword(user.password, salt);

      statements.push(
        DB.prepare(`
          INSERT INTO users (username, password_hash, salt)
          VALUES (?, ?, ?)
        `).bind(user.username, passwordHash, salt)
      );
    }

    try {
      await DB.batch(statements);
    } catch {
      return error("Kullanıcılar oluşturulamadı. Kullanıcı tablosunu kontrol edin.", 500);
    }

    return json({
      app: "VESTRA",
      success: true,
      message: "İki kullanıcı hesabı oluşturuldu."
    }, 201);
  }

  if (url.pathname === "/api/auth/login" && request.method === "POST") {
    if (!checkOrigin(request)) return error("Geçersiz istek kaynağı.", 403);

    const body = await readBody(request);
    if (
      !body ||
      typeof body.username !== "string" ||
      typeof body.password !== "string"
    ) {
      return error("Kullanıcı adı ve şifre gereklidir.");
    }

    const user = await DB.prepare(`
      SELECT id, username, password_hash, salt
      FROM users
      WHERE username = ?
      LIMIT 1
    `).bind(body.username).first();

    if (!user || !user.password_hash || !user.salt) {
      return error("Kullanıcı adı veya şifre hatalı.", 401);
    }

    const candidate = await hashPassword(body.password, user.salt);
    if (!safeEqual(candidate, user.password_hash)) {
      return error("Kullanıcı adı veya şifre hatalı.", 401);
    }

    const token = await createSession(DB, user.id);

    return json({
      success: true,
      user: { username: user.username }
    }, 200, {
      "Set-Cookie": sessionCookie(token)
    });
  }

  if (url.pathname === "/api/auth/me" && request.method === "GET") {
    const session = await getSession(request, DB);
    if (!session) return json({ authenticated: false }, 401);

    return json({
      authenticated: true,
      user: { username: session.username }
    });
  }

  if (url.pathname === "/api/auth/logout" && request.method === "POST") {
    if (!checkOrigin(request)) return error("Geçersiz istek kaynağı.", 403);

    const token = getCookie(request, SESSION_COOKIE);
    if (token) {
      const tokenHash = await sha256(token);
      await DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
        .bind(tokenHash).run();
    }

    return json({ success: true }, 200, {
      "Set-Cookie": clearSessionCookie()
    });
  }

  if (url.pathname === "/api/portfolio") {
    const session = await getSession(request, DB);
    if (!session) return error("Oturum açmanız gerekiyor.", 401);

    if (request.method === "GET") {
      const result = await DB.prepare(`
        SELECT id, owner, asset_type, asset_name, quantity,
               purchase_price, purchase_date, created_at
        FROM investments
        ORDER BY created_at DESC
      `).all();

      return json({
        success: true,
        shared: true,
        investments: result.results || []
      });
    }

    if (request.method === "POST") {
      if (!checkOrigin(request)) return error("Geçersiz istek kaynağı.", 403);

      const body = await readBody(request);
      const allowedTypes = ["BIST", "FUND", "REAL_ESTATE", "CURRENCY", "GOLD", "SILVER", "OTHER"];

      if (
        !body ||
        typeof body.asset_type !== "string" ||
        !allowedTypes.includes(body.asset_type) ||
        typeof body.asset_name !== "string" ||
        !body.asset_name.trim() ||
        body.asset_name.length > 100 ||
        !Number.isFinite(Number(body.quantity)) ||
        Number(body.quantity) <= 0 ||
        !Number.isFinite(Number(body.purchase_price)) ||
        Number(body.purchase_price) < 0
      ) {
        return error("Yatırım bilgilerini kontrol edin.");
      }

      const result = await DB.prepare(`
        INSERT INTO investments
          (owner, asset_type, asset_name, quantity, purchase_price, purchase_date)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(
        session.username,
        body.asset_type,
        body.asset_name.trim(),
        Number(body.quantity),
        Number(body.purchase_price),
        typeof body.purchase_date === "string" ? body.purchase_date : null
      ).run();

      return json({
        success: true,
        id: result.meta?.last_row_id,
        message: "Yatırım ortak portföye eklendi."
      }, 201);
    }

    if (request.method === "DELETE") {
      if (!checkOrigin(request)) return error("Geçersiz istek kaynağı.", 403);

      const id = Number(url.searchParams.get("id"));
      if (!Number.isInteger(id) || id <= 0) {
        return error("Geçerli yatırım numarası gerekli.");
      }

      await DB.prepare("DELETE FROM investments WHERE id = ?").bind(id).run();
      return json({ success: true, message: "Yatırım silindi." });
    }

    return error("Bu işlem desteklenmiyor.", 405);
  }

  return error("API endpoint bulunamadı.", 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        return json({
          app: "VESTRA",
          error: "Sunucu hatası.",
          detail: err.message
        }, 500);
      }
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
