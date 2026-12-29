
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

    // HEALTH CHECK
    if (url.pathname === "/health" && request.method === "GET") {
      return json({
        success: true,
        application: "NERO AI Studio",
        status: "online",
        version: "0.6.0"
      });
    }

    // AUTHENTICATION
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

    // DATABASE CHECK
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

    // GET MESSAGES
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

    // GET TASKS
    if (url.pathname === "/tasks" && request.method === "GET") {
      try {
        const userId = url.searchParams.get("user_id");

        if (!userId) {
          return json({
            success: false,
            error: "user_id is required"
          }, 400);
        }

        const result = await env.DB.prepare(`
          SELECT *
          FROM tasks
          WHERE user_id = ?
          ORDER BY created_at DESC
          LIMIT 100
        `).bind(userId).all();

        return json({
          success: true,
          total: result.results.length,
          tasks: result.results
        });
      } catch {
        return json({
          success: false,
          error: "Could not retrieve tasks"
        }, 500);
      }
    }

    // GET MEMORIES
    if (url.pathname === "/memories" && request.method === "GET") {
      try {
        const userId = url.searchParams.get("user_id");
        const category = url.searchParams.get("category");

        if (!userId) {
          return json({
            success: false,
            error: "user_id is required"
          }, 400);
        }

        const result = await env.DB.prepare(`
          SELECT *
          FROM memories
          WHERE user_id = ?
          AND (? IS NULL OR category = ?)
          ORDER BY importance DESC, updated_at DESC
          LIMIT 100
        `).bind(
          userId,
          category,
          category
        ).all();

        return json({
          success: true,
          total: result.results.length,
          memories: result.results
        });
      } catch {
        return json({
          success: false,
          error: "Could not retrieve memories"
        }, 500);
      }
    }

    // POST ENDPOINTS
    if (request.method === "POST") {
      try {
        const body = await request.json();

        // CREATE USER
        if (url.pathname === "/users") {
          const telegramUserId =
            String(body.telegram_user_id || "").trim();

          const displayName =
            String(body.display_name || "").trim();

          if (!telegramUserId) {
            return json({
              success: false,
              error: "telegram_user_id is required"
            }, 400);
          }

          const id = crypto.randomUUID();

          const user = await env.DB.prepare(`
            INSERT INTO users (
              id, telegram_user_id, display_name
            )
            VALUES (?, ?, ?)
            ON CONFLICT(telegram_user_id)
            DO UPDATE SET display_name = excluded.display_name
            RETURNING id, telegram_user_id, display_name, created_at
          `).bind(
            id,
            telegramUserId,
            displayName || null
          ).first();

          return json({
            success: true,
            user
          });
        }

        // CREATE MEMORY
        if (url.pathname === "/memories") {
          const userId = String(body.user_id || "").trim();
          const category = String(body.category || "general").trim();
          const content = String(body.content || "").trim();
          const source = String(body.source || "manual").trim();
          const importance = Number(body.importance ?? 3);

          if (!userId || !content) {
            return json({
              success: false,
              error: "user_id and content are required"
            }, 400);
          }

          if (
            !Number.isInteger(importance) ||
            importance < 1 ||
            importance > 5
          ) {
            return json({
              success: false,
              error: "importance must be an integer from 1 to 5"
            }, 400);
          }

          const id = crypto.randomUUID();

          const memory = await env.DB.prepare(`
            INSERT INTO memories (
              id, user_id, category, content,
              source, importance
            )
            VALUES (?, ?, ?, ?, ?, ?)
            RETURNING *
          `).bind(
            id,
            userId,
            category,
            content,
            source,
            importance
          ).first();

          return json({
            success: true,
            memory
          });
        }

        // CREATE TASK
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

        // CREATE CONVERSATION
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

        // SAVE MESSAGE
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

          if (
            !conversationId ||
            !content ||
            !allowedRoles.includes(role)
          ) {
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

        return json({
          success: false,
          error: "Endpoint not found"
        }, 404);

      } catch (error) {
        return json({
          success: false,
          error: "Database operation failed"
        }, 500);
      }
    }

    return json({
      success: false,
      error: "Endpoint not found"
    }, 404);
  }
};
