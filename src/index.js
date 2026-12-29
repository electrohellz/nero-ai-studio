
const APP_VERSION = "1.0.0";

const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type"
};

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: corsHeaders
  });
}

function errorResponse(error, status = 400) {
  return json({
    success: false,
    error
  }, status);
}

// ==========================================
// AI PROVIDER ADAPTERS
// ==========================================

const AI_PROVIDERS = {
  gemini: {
    name: "Google Gemini",
    status: "active",
    keyName: "GEMINI_API_KEY"
  },
  openai: {
    name: "OpenAI",
    status: "planned",
    keyName: "OPENAI_API_KEY"
  },
  openrouter: {
    name: "OpenRouter",
    status: "planned",
    keyName: "OPENROUTER_API_KEY"
  }
};

// GEMINI ADAPTER
async function callGemini(env, input) {
  if (!env.GEMINI_API_KEY) {
    throw new Error("Gemini API key is not configured");
  }

  const model = String(
    env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL
  ).trim();

  if (!/^gemini-[a-zA-Z0-9.-]+$/.test(model)) {
    throw new Error("Invalid Gemini model configuration");
  }

  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  let response;

  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            { text: input.systemInstruction }
          ]
        },
        contents: input.contents,
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 2048
        }
      })
    });
  } catch {
    throw new Error("Could not connect to Google Gemini");
  }

  let data;

  try {
    data = await response.json();
  } catch {
    throw new Error("Invalid response from Google Gemini");
  }

  if (!response.ok) {
    const error = new Error(
      data.error?.message || "Gemini request failed"
    );

    error.providerStatus = response.status;
    throw error;
  }

  const answer = (
    data.candidates?.[0]?.content?.parts || []
  )
    .map(part => part.text || "")
    .join("")
    .trim();

  if (!answer) {
    throw new Error(
      "Gemini returned no text response"
    );
  }

  return {
    provider: "Google Gemini",
    model,
    answer
  };
}

// PROVIDER ROUTER
async function runAIProvider(env, provider, input) {
  if (!AI_PROVIDERS[provider]) {
    throw new Error("Unsupported AI provider");
  }

  if (provider === "gemini") {
    return await callGemini(env, input);
  }

  throw new Error(
    `${AI_PROVIDERS[provider].name} adapter is not implemented yet`
  );
}

// ==========================================
// MAIN WORKER
// ==========================================

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    const url = new URL(request.url);

    // HEALTH CHECK
    if (
      url.pathname === "/health" &&
      request.method === "GET"
    ) {
      return json({
        success: true,
        application: "NERO AI Studio",
        status: "online",
        version: APP_VERSION
      });
    }

    // AUTHENTICATION
    const authorization =
      request.headers.get("Authorization");

    if (
      !env.API_KEY ||
      authorization !== `Bearer ${env.API_KEY}`
    ) {
      return errorResponse("Unauthorized", 401);
    }

    // DATABASE CHECK
    if (
      url.pathname === "/db-check" &&
      request.method === "GET"
    ) {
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

    // AI PROVIDER STATUS
    if (
      url.pathname === "/ai/providers" &&
      request.method === "GET"
    ) {
      return json({
        success: true,
        default_provider: env.AI_PROVIDER || "gemini",
        providers: Object.entries(AI_PROVIDERS).map(
          ([id, provider]) => ({
            id,
            name: provider.name,
            status: provider.status,
            configured: provider.status === "active"
              ? Boolean(env[provider.keyName])
              : Boolean(env[provider.keyName])
          })
        )
      });
    }

    // GET MESSAGES
    if (
      url.pathname === "/messages" &&
      request.method === "GET"
    ) {
      try {
        const conversationId =
          url.searchParams.get("conversation_id");

        if (!conversationId) {
          return errorResponse(
            "conversation_id is required"
          );
        }

        const result = await env.DB.prepare(`
          SELECT id, conversation_id, role,
                 agent_name, content, created_at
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
        return errorResponse(
          "Could not retrieve messages",
          500
        );
      }
    }

    // GET TASKS
    if (
      url.pathname === "/tasks" &&
      request.method === "GET"
    ) {
      try {
        const userId =
          url.searchParams.get("user_id");

        if (!userId) {
          return errorResponse("user_id is required");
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
        return errorResponse(
          "Could not retrieve tasks",
          500
        );
      }
    }

    // GET MEMORIES
    if (
      url.pathname === "/memories" &&
      request.method === "GET"
    ) {
      try {
        const userId =
          url.searchParams.get("user_id");

        const category =
          url.searchParams.get("category");

        if (!userId) {
          return errorResponse("user_id is required");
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
        return errorResponse(
          "Could not retrieve memories",
          500
        );
      }
    }

    // POST ENDPOINTS
    if (request.method === "POST") {
      let body;

      try {
        body = await request.json();
      } catch {
        return errorResponse("Invalid JSON body");
      }

      try {

        // ==================================
        // AI CHAT GATEWAY
        // ==================================

        if (url.pathname === "/ai/chat") {
          const userId =
            String(body.user_id || "").trim();

          const conversationId =
            String(body.conversation_id || "").trim();

          const message =
            String(body.message || "").trim();

          const provider = String(
            body.provider ||
            env.AI_PROVIDER ||
            "gemini"
          ).trim().toLowerCase();

          if (
            !userId ||
            !conversationId ||
            !message
          ) {
            return errorResponse(
              "user_id, conversation_id, and message are required"
            );
          }

          if (message.length > 10000) {
            return errorResponse(
              "Message is too long. Maximum 10000 characters."
            );
          }

          if (!AI_PROVIDERS[provider]) {
            return errorResponse(
              "Unsupported AI provider"
            );
          }

          if (AI_PROVIDERS[provider].status !== "active") {
            return errorResponse(
              `${AI_PROVIDERS[provider].name} is not active yet`,
              501
            );
          }

          // VERIFY CONVERSATION OWNERSHIP
          const conversation = await env.DB.prepare(`
            SELECT id
            FROM conversations
            WHERE id = ? AND user_id = ?
          `).bind(
            conversationId,
            userId
          ).first();

          if (!conversation) {
            return errorResponse(
              "Conversation not found for this user",
              404
            );
          }

          // SAVE USER MESSAGE
          const userMessageId = crypto.randomUUID();

          await env.DB.prepare(`
            INSERT INTO messages (
              id, conversation_id, role, content
            )
            VALUES (?, ?, 'user', ?)
          `).bind(
            userMessageId,
            conversationId,
            message
          ).run();

          // GET CONVERSATION HISTORY
          const historyResult = await env.DB.prepare(`
            SELECT role, content, created_at
            FROM (
              SELECT role, content, created_at
              FROM messages
              WHERE conversation_id = ?
              AND role IN ('user', 'assistant')
              ORDER BY created_at DESC
              LIMIT 20
            )
            ORDER BY created_at ASC
          `).bind(conversationId).all();

          const contents = historyResult.results.map(
            item => ({
              role: item.role === "assistant"
                ? "model"
                : "user",
              parts: [
                { text: item.content }
              ]
            })
          );

          // GET USER MEMORIES
          const memoryResult = await env.DB.prepare(`
            SELECT category, content
            FROM memories
            WHERE user_id = ?
            ORDER BY importance DESC, updated_at DESC
            LIMIT 8
          `).bind(userId).all();

          const memoryContext =
            memoryResult.results.length
              ? memoryResult.results.map(item =>
                  `[${item.category}] ${item.content}`
                ).join("\n")
              : "Belum ada memori tersimpan.";

          // SYSTEM INSTRUCTION
          const systemInstruction = `
Kamu adalah NERO, asisten AI utama
dalam NERO AI Studio.

Tugasmu:
- Membantu pengguna secara akurat dan sistematis.
- Berpikir kritis dan tidak mengarang fakta.
- Menjelaskan jika informasi belum diketahui.
- Menggunakan bahasa sesuai pengguna.
- Memanfaatkan memori jika relevan.
- Jangan mengaku telah melakukan tindakan
  yang sebenarnya belum dilakukan.

MEMORI PENGGUNA:
${memoryContext}
`;

          // CALL PROVIDER THROUGH GATEWAY
          let aiResult;

          try {
            aiResult = await runAIProvider(
              env,
              provider,
              {
                systemInstruction,
                contents
              }
            );
          } catch (error) {
            return json({
              success: false,
              error: "AI provider request failed",
              provider,
              provider_status:
                error.providerStatus || null,
              details: error.message
            }, error.providerStatus ? 502 : 503);
          }

          // SAVE ASSISTANT RESPONSE
          const assistantMessageId =
            crypto.randomUUID();

          const assistantMessage =
            await env.DB.prepare(`
              INSERT INTO messages (
                id, conversation_id, role,
                agent_name, content
              )
              VALUES (?, ?, 'assistant', ?, ?)
              RETURNING id, conversation_id,
                        role, agent_name, content,
                        created_at
            `).bind(
              assistantMessageId,
              conversationId,
              `NERO-${provider}`,
              aiResult.answer
            ).first();

          // UPDATE CONVERSATION
          await env.DB.prepare(`
            UPDATE conversations
            SET updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).bind(conversationId).run();

          return json({
            success: true,
            provider: aiResult.provider,
            provider_id: provider,
            model: aiResult.model,
            conversation_id: conversationId,
            message: assistantMessage
          });
        }

        // ==================================
        // CREATE USER
        // ==================================

        if (url.pathname === "/users") {
          const telegramUserId =
            String(body.telegram_user_id || "").trim();

          const displayName =
            String(body.display_name || "").trim();

          if (!telegramUserId) {
            return errorResponse(
              "telegram_user_id is required"
            );
          }

          const id = crypto.randomUUID();

          const user = await env.DB.prepare(`
            INSERT INTO users (
              id, telegram_user_id, display_name
            )
            VALUES (?, ?, ?)
            ON CONFLICT(telegram_user_id)
            DO UPDATE SET
              display_name = excluded.display_name
            RETURNING id, telegram_user_id,
                      display_name, created_at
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

        // ==================================
        // CREATE MEMORY
        // ==================================

        if (url.pathname === "/memories") {
          const userId =
            String(body.user_id || "").trim();

          const category =
            String(body.category || "general").trim();

          const content =
            String(body.content || "").trim();

          const source =
            String(body.source || "manual").trim();

          const importance =
            Number(body.importance ?? 3);

          if (!userId || !content) {
            return errorResponse(
              "user_id and content are required"
            );
          }

          if (
            !Number.isInteger(importance) ||
            importance < 1 ||
            importance > 5
          ) {
            return errorResponse(
              "importance must be an integer from 1 to 5"
            );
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

        // ==================================
        // CREATE TASK
        // ==================================

        if (url.pathname === "/tasks") {
          const userId =
            String(body.user_id || "").trim();

          const taskType =
            String(body.task_type || "").trim();

          const conversationId =
            String(body.conversation_id || "").trim();

          if (!userId || !taskType) {
            return errorResponse(
              "user_id and task_type are required"
            );
          }

          const id = crypto.randomUUID();

          const inputJson =
            JSON.stringify(body.input || {});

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

        // ==================================
        // CREATE CONVERSATION
        // ==================================

        if (url.pathname === "/conversations") {
          const userId =
            String(body.user_id || "").trim();

          const title =
            String(body.title || "").trim();

          if (!userId) {
            return errorResponse(
              "user_id is required"
            );
          }

          const id = crypto.randomUUID();

          const conversation = await env.DB.prepare(`
            INSERT INTO conversations (
              id, user_id, title
            )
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

        // ==================================
        // SAVE MESSAGE
        // ==================================

        if (url.pathname === "/messages") {
          const conversationId =
            String(body.conversation_id || "").trim();

          const role =
            String(body.role || "").trim();

          const content =
            String(body.content || "").trim();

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
            return errorResponse(
              "conversation_id, valid role, and content are required"
            );
          }

          const id = crypto.randomUUID();

          const savedMessage = await env.DB.prepare(`
            INSERT INTO messages (
              id, conversation_id, role,
              agent_name, content
            )
            VALUES (?, ?, ?, ?, ?)
            RETURNING id, conversation_id, role,
                      agent_name, content, created_at
          `).bind(
            id,
            conversationId,
            role,
            agentName || null,
            content
          ).first();

          return json({
            success: true,
            message: savedMessage
          });
        }

        return errorResponse(
          "Endpoint not found",
          404
        );

      } catch (error) {
        return json({
          success: false,
          error: "Server operation failed",
          details: error.message
        }, 500);
      }
    }

    return errorResponse(
      "Endpoint not found",
      404
    );
  }
};
