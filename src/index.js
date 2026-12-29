
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const json = (data, status = 200) =>
      Response.json(data, { status });

    // Endpoint pemeriksaan kesehatan tetap publik
    if (url.pathname === "/health" && request.method === "GET") {
      return json({
        success: true,
        application: "NERO AI Studio",
        status: "online",
        version: "0.2.0"
      });
    }

    // Semua endpoint lainnya membutuhkan API_KEY
    const authorization = request.headers.get("Authorization");
    const expected = `Bearer ${env.API_KEY}`;

    if (
      !env.API_KEY ||
      !authorization ||
      authorization !== expected
    ) {
      return json({
        success: false,
        error: "Unauthorized"
      }, 401);
    }

    if (request.method !== "GET") {
      return json({
        success: false,
        error: "Method not allowed"
      }, 405);
    }

    if (url.pathname === "/db-check") {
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
      } catch (error) {
        return json({
          success: false,
          database: "error"
        }, 500);
      }
    }

    return json({
      success: true,
      application: "NERO AI Studio",
      message: "API is running",
      available_endpoints: [
        "/health",
        "/db-check"
      ]
    });
  }
};
