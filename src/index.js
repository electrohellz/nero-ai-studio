
export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type"
    };

    const json = (data, status = 200) =>
      Response.json(data, {
        status,
        headers: corsHeaders
      });

    // Menangani pemeriksaan izin dari browser
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return json({
        success: true,
        application: "NERO AI Studio",
        status: "online",
        version: "0.3.1"
      });
    }

    const authorization = request.headers.get("Authorization");

if (url.pathname === "/debug-auth") {
  return json({
    secret_exists: Boolean(env.API_KEY),
    authorization_received: Boolean(authorization),
    bearer_format: authorization?.startsWith("Bearer ") || false,
    authorization_length: authorization?.length || 0
  });
}

    if (
      !env.API_KEY ||
      authorization !== `Bearer ${env.API_KEY}`
    ) {
      return json({
        success: false,
        error: "Unauthorized"
      }, 401);
    }

    if (url.pathname === "/db-check" && request.method === "GET") {
      try {
        const result = await env.DB
          .prepare("SELECT 1 AS connected")
          .first();

        return json({
          success: true,
          database: result?.connected === 1
            ? "connected"
            : "unknown"
        });
      } catch {
        return json({
          success: false,
          database: "error"
        }, 500);
      }
    }

    if (url.pathname === "/users" && request.method === "POST") {
      try {
        const body = await request.json();
        const telegramId = String(body.telegram_user_id || "").trim();
        const displayName = String(body.display_name || "").trim();

        if (!telegramId) {
          return json({
            success: false,
            error: "telegram_user_id is required"
          }, 400);
        }

        const user = await env.DB.prepare(`
          INSERT INTO users (id, telegram_user_id, display_name)
          VALUES (?, ?, ?)
          ON CONFLICT(telegram_user_id)
          DO UPDATE SET display_name = excluded.display_name
          RETURNING id, telegram_user_id, display_name, created_at
        `).bind(
          crypto.randomUUID(),
          telegramId,
          displayName || null
        ).first();

        return json({
          success: true,
          user
        });
      } catch {
        return json({
          success: false,
          error: "Could not save user"
        }, 500);
      }
    }

    if (request.method !== "GET") {
      return json({
        success: false,
        error: "Method not allowed"
      }, 405);
    }

    return json({
      success: true,
      application: "NERO AI Studio",
      available_endpoints: [
        "GET /health",
        "GET /db-check",
        "POST /users"
      ]
    });
  }
};
