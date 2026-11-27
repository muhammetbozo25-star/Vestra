
const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/status") {
      return json({
        app: "VESTRA",
        version: "1.0.0",
        status: "online",
        liveDataConnected: false,
        message: "VESTRA API çalışıyor. Canlı piyasa veri bağlantıları henüz kurulmadı.",
        sources: {
          bist: "not_connected",
          funds: "not_connected",
          currency: "not_connected",
          gold: "not_connected",
          realEstate: "not_connected"
        }
      });
    }

    if (url.pathname.startsWith("/api/")) {
      return json({
        error: "API endpoint bulunamadı."
      }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("VESTRA static assets binding is not configured.", {
      status: 500
    });
  }
};

