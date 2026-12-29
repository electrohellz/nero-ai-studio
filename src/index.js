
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
        version: "0.4.0"
      });
    }

    const authorization = request.headers.get("Authorization");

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
        await env.DB.prepare("SELECT 1").first();
        return json({
          success: true,
          database: "connected"
        });
      } catch {
        return json({
          success: false,
          database: "error"
        }, 500);
      }
    }

if (url.pathname === "/messages" && request.method === "GET") {
  try {
    const conversationId =
      url.searchParams.get("conversation_id");

    if (!conversationId) {
      return json({
        success: false,
        error: "conversation_id is required"
      }, 400);
    }

    const result = await env.DB.prepare(`
      SELECT id, conversation_id, role, agent_name, content, created_at
      FROM messages
      WHERE conversation_id = ?
      ORDER BY created_at ASC
      LIMIT 100
    `).bind(conversationId).all();

    return json({
      success: true,
      conversation_id: conversationId,
      total: result.results.length,
      messages: result.results
    });
  } catch {
    return json({
      success: false,
      error: "Could not retrieve messages"
    }, 500);
  }
}

    if (request.method === "POST") {
      try {
        const body = await request.json();

        // Membuat tugas
        if (url.pathname === "/tasks") {
          const userId = String(body.user_id || "").trim();
          const taskType = String(body.task_type || "").trim();
          const conversationId =
            String(body.conversation_id || "").trim();

          if (!userId || !taskType) {
            return json({
              success: false,
              error: "user_id and task_type are required"
            }, 400);
          }

          const id = crypto.randomUUID();
          const inputJson = JSON.stringify(body.input || {});

          const task = await env.DB.prepare(`
            INSERT INTO tasks (
              id, user_id, conversation_id,
              task_type, status, input_json
            )
            VALUES (?, ?, ?, ?, 'queued', ?)
            RETURNING *
          `).bind(
            id,
            userId,
            conversationId || null,
            taskType,
            inputJson
          ).first();

          return json({
            success: true,
            task
          });
        }


        // Membuat percakapan
        if (url.pathname === "/conversations") {
          const userId = String(body.user_id || "").trim();
          const title = String(body.title || "").trim();

          if (!userId) {
            return json({
              success: false,
              error: "user_id is required"
            }, 400);
          }

          const id = crypto.randomUUID();

          const conversation = await env.DB.prepare(`
            INSERT INTO conversations (id, user_id, title)
            VALUES (?, ?, ?)
            RETURNING id, user_id, title, created_at
          `).bind(
            id,
            userId,
            title || "Percakapan baru"
          ).first();

          return json({
            success: true,
            conversation
          });
        }

        // Menyimpan pesan
        if (url.pathname === "/messages") {
          const conversationId =
            String(body.conversation_id || "").trim();

          const role = String(body.role || "").trim();
          const content = String(body.content || "").trim();
          const agentName =
            String(body.agent_name || "").trim();

          const allowedRoles = [
            "user",
            "assistant",
            "system",
            "tool"
          ];

          if (!conversationId || !content || !allowedRoles.includes(role)) {
            return json({
              success: false,
              error: "conversation_id, valid role, and content are required"
            }, 400);
          }

          const id = crypto.randomUUID();

          const message = await env.DB.prepare(`
            INSERT INTO messages (
              id, conversation_id, role, agent_name, content
            )
            VALUES (?, ?, ?, ?, ?)
            RETURNING id, conversation_id, role, agent_name, content, created_at
          `).bind(
            id,
            conversationId,
            role,
            agentName || null,
            content
          ).first();

          return json({
            success: true,
            message
          });
        }
      } catch (error) {
        return json({
          success: false,
          error: "Database operation failed"
        }, 500);
      }
    }

    return json({
      success: true,
      application: "NERO AI Studio",
      available_endpoints: [
        "GET /health",
        "GET /db-check",
        "POST /users",
        "POST /conversations",
        "POST /messages"
      ]
    });
  }
};
