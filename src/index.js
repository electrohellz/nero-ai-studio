
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method !== "GET") {
      return Response.json(
        {
          success: false,
          error: "Method not allowed"
        },
        { status: 405 }
      );
    }

    if (url.pathname === "/health") {
      return Response.json({
        success: true,
        application: "NERO AI Studio",
        status: "online",
        version: "0.1.0"
      });
    }

    if (url.pathname === "/db-check") {
      try {
        const result = await env.DB
          .prepare("SELECT 1 AS connected")
          .first();

        return Response.json({
          success: true,
          database: result?.connected === 1
            ? "connected"
            : "unknown"
        });
      } catch (error) {
        return Response.json(
          {
            success: false,
            database: "error",
            message: error.message
          },
          { status: 500 }
        );
      }
    }

    return Response.json({
      application: "NERO AI Studio",
      message: "API is running",
      available_endpoints: [
        "/health",
        "/db-check"
      ]
    });
  }
};
