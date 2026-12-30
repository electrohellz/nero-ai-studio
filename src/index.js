
const APP_VERSION = "1.2.0";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const MAX_WORKERS = 7;
const TASK_LEASE_MINUTES = 10;
const MAX_RESULT_SIZE = 500000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key"
};

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: corsHeaders
  });
}

function errorResponse(error, status = 400) {
  return json({ success: false, error }, status);
}

function uuid() {
  return crypto.randomUUID();
}

function clean(value, max = 5000) {
  return String(value ?? "").trim().slice(0, max);
}

async function sha256(value) {
  const data = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", data);

  return Array.from(new Uint8Array(hash))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function generateApiKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));

  return "nero_" + btoa(
    String.fromCharCode(...bytes)
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

// ==========================================
// AI PROVIDERS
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
          parts: [{ text: input.systemInstruction }]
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
    throw new Error("Gemini returned no text response");
  }

  return {
    provider: "Google Gemini",
    model,
    answer
  };
}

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
// WORKER AUTHENTICATION
// ==========================================

async function authenticateWorker(request, env, workerId) {
  const apiKey = request.headers.get("x-api-key");

  if (!apiKey || !workerId) {
    return null;
  }

  const keyHash = await sha256(apiKey);

  return await env.DB.prepare(`
    SELECT id, display_name, status,
           current_task_id, enabled
    FROM workers
    WHERE id = ?
      AND api_key_hash = ?
      AND enabled = 1
  `).bind(workerId, keyHash).first();
}

// ==========================================
// EXPIRED TASK RECOVERY
// ==========================================

async function recoverExpiredTasks(env) {
  await env.DB.prepare(`
    UPDATE tasks
    SET
      status = CASE
        WHEN attempt_count < max_attempts
          THEN 'queued'
        ELSE 'failed'
      END,
      last_error = 'Worker lease expired',
      error_message = 'Worker lease expired',
      worker_id = NULL,
      lease_expires_at = NULL,
      updated_at = CURRENT_TIMESTAMP
    WHERE status = 'running'
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at <= CURRENT_TIMESTAMP
  `).run();

  await env.DB.prepare(`
    UPDATE workers
    SET
      status = 'online',
      current_task_id = NULL,
      updated_at = CURRENT_TIMESTAMP
    WHERE current_task_id IS NOT NULL
      AND current_task_id NOT IN (
        SELECT id FROM tasks WHERE status = 'running'
      )
      AND enabled = 1
  `).run();
}

// ==========================================
// WORKER HEARTBEAT
// ==========================================

async function workerHeartbeat(env, worker) {
  const now = new Date().toISOString();

  if (worker.status === "busy" && worker.current_task_id) {
    const result = await env.DB.prepare(`
      UPDATE tasks
      SET
        lease_expires_at = datetime('now', '+10 minutes'),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND worker_id = ?
        AND status = 'running'
    `).bind(
      worker.current_task_id,
      worker.id
    ).run();

    if (!result.meta.changes) {
      await env.DB.prepare(`
        UPDATE workers
        SET status = 'online',
            current_task_id = NULL,
            last_seen_at = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).bind(now, worker.id).run();

      return json({
        success: true,
        worker_id: worker.id,
        status: "online",
        current_task_id: null,
        message: "Previous task is no longer active"
      });
    }
  }

  const nextStatus =
    worker.status === "busy" && worker.current_task_id
      ? "busy"
      : "online";

  await env.DB.prepare(`
    UPDATE workers
    SET
      status = ?,
      last_seen_at = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).bind(nextStatus, now, worker.id).run();

  return json({
    success: true,
    worker_id: worker.id,
    status: nextStatus,
    current_task_id: worker.current_task_id
  });
}

// ==========================================
// ATOMIC TASK CLAIM
// ==========================================

async function claimTask(env, worker) {
  await recoverExpiredTasks(env);

  const reservation = await env.DB.prepare(`
    UPDATE workers
    SET
      status = 'busy',
      current_task_id = 'CLAIMING',
      last_seen_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND enabled = 1
      AND status = 'online'
      AND current_task_id IS NULL
  `).bind(worker.id).run();

  if (!reservation.meta.changes) {
    return errorResponse(
      "Worker is busy or unavailable",
      409
    );
  }

  let task;

  try {
    task = await env.DB.prepare(`
      UPDATE tasks
      SET
        status = 'running',
        worker_id = ?,
        attempt_count = attempt_count + 1,
        started_at = CURRENT_TIMESTAMP,
        lease_expires_at = datetime(
          'now',
          '+10 minutes'
        ),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = (
        SELECT id
        FROM tasks
        WHERE status = 'queued'
          AND attempt_count < max_attempts
        ORDER BY created_at ASC
        LIMIT 1
      )
      AND status = 'queued'
      RETURNING *
    `).bind(worker.id).first();
  } catch (error) {
    await env.DB.prepare(`
      UPDATE workers
      SET status = 'online',
          current_task_id = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND current_task_id = 'CLAIMING'
    `).bind(worker.id).run();

    throw error;
  }

  if (!task) {
    await env.DB.prepare(`
      UPDATE workers
      SET status = 'online',
          current_task_id = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
        AND current_task_id = 'CLAIMING'
    `).bind(worker.id).run();

    return json({
      success: true,
      task: null,
      message: "No queued tasks available"
    });
  }

  await env.DB.prepare(`
    UPDATE workers
    SET current_task_id = ?,
        last_seen_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).bind(task.id, worker.id).run();

  return json({
    success: true,
    worker_id: worker.id,
    task
  });
}

// ==========================================
// SUBMIT TASK RESULT
// ==========================================

async function submitTaskResult(env, worker, body) {
  const taskId = clean(body.task_id, 100);

  if (!taskId || body.result === undefined) {
    return errorResponse(
      "task_id and result are required"
    );
  }

  const resultJson = JSON.stringify(body.result);

  if (resultJson.length > MAX_RESULT_SIZE) {
    return errorResponse(
      "Result exceeds maximum size"
    );
  }

  const task = await env.DB.prepare(`
    UPDATE tasks
    SET
      status = 'completed',
      result_json = ?,
      completed_at = CURRENT_TIMESTAMP,
      lease_expires_at = NULL,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND worker_id = ?
      AND status = 'running'
      AND lease_expires_at > CURRENT_TIMESTAMP
    RETURNING *
  `).bind(
    resultJson,
    taskId,
    worker.id
  ).first();

  if (!task) {
    return errorResponse(
      "Task not found, expired, or not assigned to this worker",
      409
    );
  }

  await env.DB.prepare(`
    UPDATE workers
    SET
      status = 'online',
      current_task_id = NULL,
      last_seen_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND current_task_id = ?
  `).bind(worker.id, taskId).run();

  return json({
    success: true,
    task_id: taskId,
    status: "completed",
    result: body.result
  });
}

// ==========================================
// REPORT TASK FAILURE
// ==========================================

async function failTask(env, worker, body) {
  const taskId = clean(body.task_id, 100);
  const reason = clean(
    body.error || "Worker reported task failure",
    2000
  );

  if (!taskId) {
    return errorResponse("task_id is required");
  }

  const task = await env.DB.prepare(`
    UPDATE tasks
    SET
      status = CASE
        WHEN attempt_count < max_attempts
          THEN 'queued'
        ELSE 'failed'
      END,
      last_error = ?,
      error_message = ?,
      worker_id = NULL,
      lease_expires_at = NULL,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND worker_id = ?
      AND status = 'running'
      AND lease_expires_at > CURRENT_TIMESTAMP
    RETURNING id, status, attempt_count, max_attempts
  `).bind(
    reason,
    reason,
    taskId,
    worker.id
  ).first();

  if (!task) {
    return errorResponse(
      "Task not found, expired, or not assigned to this worker",
      409
    );
  }

  await env.DB.prepare(`
    UPDATE workers
    SET
      status = 'online',
      current_task_id = NULL,
      last_seen_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND current_task_id = ?
  `).bind(worker.id, taskId).run();

  return json({
    success: true,
    task_id: task.id,
    status: task.status,
    attempt_count: task.attempt_count,
    max_attempts: task.max_attempts
  });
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
    const path = url.pathname;

    // HEALTH CHECK

    if (path === "/health" && request.method === "GET") {
      return json({
        success: true,
        application: "NERO AI Studio",
        status: "online",
        version: APP_VERSION
      });
    }

    // ======================================
    // MUSE WORKER API
    // ======================================

    const workerRoutes = [
      "/worker/heartbeat",
      "/worker/tasks/claim",
      "/worker/tasks/result",
      "/worker/tasks/fail"
    ];

    if (
      workerRoutes.includes(path) &&
      request.method === "POST"
    ) {
      const body = await readBody(request);

      if (!body) {
        return errorResponse("Invalid JSON body");
      }

      const workerId = clean(body.worker_id, 100);

      if (!workerId) {
        return errorResponse("worker_id is required");
      }

      const worker = await authenticateWorker(
        request,
        env,
        workerId
      );

      if (!worker) {
        return errorResponse(
          "Invalid worker credentials",
          401
        );
      }

      try {
        if (path === "/worker/heartbeat") {
          return await workerHeartbeat(env, worker);
        }

        if (path === "/worker/tasks/claim") {
          return await claimTask(env, worker);
        }

        if (path === "/worker/tasks/result") {
          return await submitTaskResult(env, worker, body);
        }

        if (path === "/worker/tasks/fail") {
          return await failTask(env, worker, body);
        }
      } catch (error) {
        return json({
          success: false,
          error: "Worker operation failed",
          details: error.message
        }, 500);
      }
    }

    // ======================================
    // MASTER API AUTHENTICATION
    // ======================================

    const authorization =
      request.headers.get("Authorization");

    if (
      !env.API_KEY ||
      authorization !== `Bearer ${env.API_KEY}`
    ) {
      return errorResponse("Unauthorized", 401);
    }

    // DATABASE CHECK

    if (path === "/db-check" && request.method === "GET") {
      try {
        await env.DB.prepare("SELECT 1").first();

        return json({
          success: true,
          database: "connected"
        });
      } catch {
        return errorResponse("Database error", 500);
      }
    }

    // AI PROVIDER STATUS

    if (
      path === "/ai/providers" &&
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
            configured: Boolean(env[provider.keyName])
          })
        )
      });
    }

    // ======================================
    // WORKER REGISTRY
    // ======================================

    if (path === "/workers" && request.method === "GET") {
      const result = await env.DB.prepare(`
        SELECT id, display_name, status,
               current_task_id, last_seen_at,
               enabled, created_at
        FROM workers
        ORDER BY created_at ASC
      `).all();

      return json({
        success: true,
        total: result.results.length,
        workers: result.results
      });
    }

    if (path === "/workers" && request.method === "POST") {
      const body = await readBody(request);

      if (!body) {
        return errorResponse("Invalid JSON body");
      }

      const displayName = clean(body.display_name, 80);

      if (!displayName) {
        return errorResponse("display_name is required");
      }

      const count = await env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM workers
        WHERE enabled = 1
      `).first();

      if (count.total >= MAX_WORKERS) {
        return errorResponse(
          "Maximum of seven active workers reached",
          409
        );
      }

      const duplicate = await env.DB.prepare(`
        SELECT id FROM workers
        WHERE display_name = ?
          AND enabled = 1
      `).bind(displayName).first();

      if (duplicate) {
        return errorResponse(
          "Worker display_name already exists",
          409
        );
      }

      const id = uuid();
      const apiKey = generateApiKey();
      const apiKeyHash = await sha256(apiKey);

      await env.DB.prepare(`
        INSERT INTO workers (
          id, display_name, api_key_hash,
          status, enabled
        )
        VALUES (?, ?, ?, 'offline', 1)
      `).bind(
        id,
        displayName,
        apiKeyHash
      ).run();

      return json({
        success: true,
        worker: {
          id,
          display_name: displayName,
          status: "offline"
        },
        api_key: apiKey,
        warning: "Save this API key securely. It will not be shown again."
      }, 201);
    }

    // DISABLE WORKER

    if (
      path === "/workers/disable" &&
      request.method === "POST"
    ) {
      const body = await readBody(request);

      if (!body) {
        return errorResponse("Invalid JSON body");
      }

      const workerId = clean(body.worker_id, 100);

      if (!workerId) {
        return errorResponse("worker_id is required");
      }

      const result = await env.DB.prepare(`
        UPDATE workers
        SET
          enabled = 0,
          status = 'disabled',
          current_task_id = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND enabled = 1
      `).bind(workerId).run();

      if (!result.meta.changes) {
        return errorResponse("Worker not found or already disabled", 404);
      }

      await env.DB.prepare(`
        UPDATE tasks
        SET
          status = CASE
            WHEN attempt_count < max_attempts
              THEN 'queued'
            ELSE 'failed'
          END,
          last_error = 'Worker disabled',
          error_message = 'Worker disabled',
          worker_id = NULL,
          lease_expires_at = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE worker_id = ?
          AND status = 'running'
      `).bind(workerId).run();

      return json({
        success: true,
        worker_id: workerId,
        status: "disabled"
      });
    }

    // ======================================
    // GET MESSAGES
    // ======================================

    if (path === "/messages" && request.method === "GET") {
      try {
        const conversationId =
          url.searchParams.get("conversation_id");

        if (!conversationId) {
          return errorResponse("conversation_id is required");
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
        return errorResponse("Could not retrieve messages", 500);
      }
    }

    // GET TASKS

    if (path === "/tasks" && request.method === "GET") {
      try {
        const userId = url.searchParams.get("user_id");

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
        return errorResponse("Could not retrieve tasks", 500);
      }
    }

    // GET MEMORIES

    if (path === "/memories" && request.method === "GET") {
      try {
        const userId = url.searchParams.get("user_id");
        const category = url.searchParams.get("category");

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
        `).bind(userId, category, category).all();

        return json({
          success: true,
          total: result.results.length,
          memories: result.results
        });
      } catch {
        return errorResponse("Could not retrieve memories", 500);
      }
    }

    // ======================================
    // MASTER POST ENDPOINTS
    // ======================================

    if (request.method === "POST") {
      const body = await readBody(request);

      if (!body) {
        return errorResponse("Invalid JSON body");
      }

      try {

        // AI CHAT

        if (path === "/ai/chat") {
          const userId = clean(body.user_id);
          const conversationId = clean(body.conversation_id);
          const message = clean(body.message, 10000);

          const provider = clean(
            body.provider || env.AI_PROVIDER || "gemini",
            50
          ).toLowerCase();

          if (!userId || !conversationId || !message) {
            return errorResponse(
              "user_id, conversation_id, and message are required"
            );
          }

          if (!AI_PROVIDERS[provider]) {
            return errorResponse("Unsupported AI provider");
          }

          if (AI_PROVIDERS[provider].status !== "active") {
            return errorResponse(
              `${AI_PROVIDERS[provider].name} is not active yet`,
              501
            );
          }

          const conversation = await env.DB.prepare(`
            SELECT id
            FROM conversations
            WHERE id = ? AND user_id = ?
          `).bind(conversationId, userId).first();

          if (!conversation) {
            return errorResponse(
              "Conversation not found for this user",
              404
            );
          }

          const userMessageId = uuid();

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

          const contents = historyResult.results.map(item => ({
            role: item.role === "assistant" ? "model" : "user",
            parts: [{ text: item.content }]
          }));

          const memoryResult = await env.DB.prepare(`
            SELECT category, content
            FROM memories
            WHERE user_id = ?
            ORDER BY importance DESC, updated_at DESC
            LIMIT 8
          `).bind(userId).all();

          const memoryContext = memoryResult.results.length
            ? memoryResult.results.map(item =>
                `[${item.category}] ${item.content}`
              ).join("\n")
            : "Belum ada memori tersimpan.";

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

          let aiResult;

          try {
            aiResult = await runAIProvider(
              env,
              provider,
              { systemInstruction, contents }
            );
          } catch (error) {
            return json({
              success: false,
              error: "AI provider request failed",
              provider,
              provider_status: error.providerStatus || null,
              details: error.message
            }, error.providerStatus ? 502 : 503);
          }

          const assistantMessage = await env.DB.prepare(`
            INSERT INTO messages (
              id, conversation_id, role,
              agent_name, content
            )
            VALUES (?, ?, 'assistant', ?, ?)
            RETURNING id, conversation_id,
                      role, agent_name, content,
                      created_at
          `).bind(
            uuid(),
            conversationId,
            `NERO-${provider}`,
            aiResult.answer
          ).first();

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

        // CREATE USER

        if (path === "/users") {
          const telegramUserId = clean(body.telegram_user_id, 100);
          const displayName = clean(body.display_name, 100);

          if (!telegramUserId) {
            return errorResponse("telegram_user_id is required");
          }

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
            uuid(),
            telegramUserId,
            displayName || null
          ).first();

          return json({ success: true, user });
        }

        // CREATE MEMORY

        if (path === "/memories") {
          const userId = clean(body.user_id, 100);
          const category = clean(body.category || "general", 100);
          const content = clean(body.content, 10000);
          const source = clean(body.source || "manual", 100);
          const importance = Number(body.importance ?? 3);

          if (!userId || !content) {
            return errorResponse("user_id and content are required");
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

          const memory = await env.DB.prepare(`
            INSERT INTO memories (
              id, user_id, category, content,
              source, importance
            )
            VALUES (?, ?, ?, ?, ?, ?)
            RETURNING *
          `).bind(
            uuid(),
            userId,
            category,
            content,
            source,
            importance
          ).first();

          return json({ success: true, memory });
        }

        // CREATE TASK

        if (path === "/tasks") {
          const userId = clean(body.user_id, 100);
          const taskType = clean(body.task_type, 100);
          const conversationId = clean(body.conversation_id, 100);

          if (!userId || !taskType) {
            return errorResponse(
              "user_id and task_type are required"
            );
          }

          const inputJson = JSON.stringify(body.input || {});

          if (inputJson.length > MAX_RESULT_SIZE) {
            return errorResponse("Task input is too large");
          }

          const task = await env.DB.prepare(`
            INSERT INTO tasks (
              id, user_id, conversation_id,
              task_type, status, input_json
            )
            VALUES (?, ?, ?, ?, 'queued', ?)
            RETURNING *
          `).bind(
            uuid(),
            userId,
            conversationId || null,
            taskType,
            inputJson
          ).first();

          return json({ success: true, task });
        }

        // CREATE CONVERSATION

        if (path === "/conversations") {
          const userId = clean(body.user_id, 100);
          const title = clean(body.title, 200);

          if (!userId) {
            return errorResponse("user_id is required");
          }

          const conversation = await env.DB.prepare(`
            INSERT INTO conversations (
              id, user_id, title
            )
            VALUES (?, ?, ?)
            RETURNING id, user_id, title, created_at
          `).bind(
            uuid(),
            userId,
            title || "Percakapan baru"
          ).first();

          return json({ success: true, conversation });
        }

        // SAVE MESSAGE

        if (path === "/messages") {
          const conversationId = clean(body.conversation_id, 100);
          const role = clean(body.role, 20);
          const content = clean(body.content, 20000);
          const agentName = clean(body.agent_name, 100);

          const allowedRoles = [
            "user", "assistant", "system", "tool"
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

          const savedMessage = await env.DB.prepare(`
            INSERT INTO messages (
              id, conversation_id, role,
              agent_name, content
            )
            VALUES (?, ?, ?, ?, ?)
            RETURNING id, conversation_id, role,
                      agent_name, content, created_at
          `).bind(
            uuid(),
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

        return errorResponse("Endpoint not found", 404);

      } catch (error) {
        return json({
          success: false,
          error: "Server operation failed",
          details: error.message
        }, 500);
      }
    }

    return errorResponse("Endpoint not found", 404);
  }
};
