// 上游适配层：把 OpenAI 兼容请求翻译成 WPS 灵犀官方调用逻辑。
//
// 优先走「官方本地运行时」（app-server），即灵犀桌面客户端自己用的那套 agent：
// 多轮工具循环、深度思考、真实 token 计量都由官方 runtime 完成。
// 当本机没有安装灵犀桌面端时，回退到灵犀网页版助手接口（/api/aigc/v3/assistant）。

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { LingxiAgentRuntime, findAppServer, resolveModel, agentEventToDelta, getSharedRuntime } from "./lingxi-agent.mjs"

const LINGXI_WEB_BASE = "https://lingxi.kdocs.cn"
const LINGXI_API_BASE = "https://lingxi.wps.cn"

const REASONING_EFFORT_MAP = {
  low: "low",
  high: "high",
  max: "max",
  "0": "low",
  "1": "high",
  "2": "max",
}

export function extractSid(auth) {
  if (!auth) return ""
  if (typeof auth.wps_sid === "string" && auth.wps_sid) return auth.wps_sid
  if (auth.metadata?.wps_sid) return auth.metadata.wps_sid
  const cookie = auth.cookie || auth.metadata?.cookie
  if (typeof cookie === "string" && cookie) {
    const match = /wps_sid=([^;]+)/.exec(cookie)
    if (match) return match[1]
  }
  for (const key of ["access", "key"]) {
    const value = auth[key]
    if (typeof value === "string" && value) {
      return value.startsWith("wps_sid=") ? value.slice("wps_sid=".length) : value
    }
  }
  return ""
}

export function textOf(message) {
  if (!message) return ""
  const content = message.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (!part || typeof part !== "object") return ""
        if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
          return typeof part.text === "string" ? part.text : ""
        }
        if (part.type === "tool_result") {
          const inner = part.content
          if (typeof inner === "string") return inner
          try {
            return JSON.stringify(inner ?? "")
          } catch {
            return ""
          }
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (content == null) return ""
  try {
    return JSON.stringify(content)
  } catch {
    return ""
  }
}

/** 本轮新增输入：最后一个 assistant 消息之后的所有内容。 */
export function extractTurn(messages) {
  let lastAssistant = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistant = i
      break
    }
  }
  const fresh = messages.slice(lastAssistant + 1)
  const parts = []
  for (const message of fresh) {
    if (message?.role === "system") continue
    const text = textOf(message)
    if (text) parts.push(text)
  }
  return parts.join("\n\n")
}

export function conversationKey(messages) {
  const head = messages
    .slice(0, 2)
    .map((m) => `${m?.role ?? ""}:${textOf(m)}`)
    .join("\n")
  return createHash("sha256").update(head).digest("hex").slice(0, 32)
}

export function normalizeEffort(value) {
  if (value == null || value === "") return undefined
  const key = String(value).toLowerCase()
  // 必须用 hasOwn 判定，避免 'constructor' / '__proto__' 命中原型链
  if (!Object.hasOwn(REASONING_EFFORT_MAP, key)) return undefined
  return REASONING_EFFORT_MAP[key]
}

function isUnsupportedEffort(value) {
  if (value == null || value === "") return false
  return normalizeEffort(value) === undefined
}

async function parseBody(init, input) {
  let body = {}
  try {
    let raw = init?.body
    if (raw === undefined && input instanceof Request) raw = await input.clone().text()
    if (typeof raw === "string" && raw) body = JSON.parse(raw)
    else if (raw) body = JSON.parse(new TextDecoder().decode(raw))
  } catch {
    body = {}
  }
  return body
}

export function createUpstream({ getAuth, log = () => {} }) {
  const sessions = []
  const MAX_SESSIONS = 24

  async function getRuntime(sid) {
    if (!sid) return null
    return getSharedRuntime(sid, { log })
  }

  // 官方 agent 的工作目录：优先用插件进程所在的项目目录，
  // 这样官方 runtime 的 bash / 文件工具直接作用在用户的工程上。
  function resolveWorkspaceDir() {
    const override = process.env.LINGXI_WORKSPACE
    if (override && existsSync(override)) return override
    const cwd = process.cwd()
    if (!cwd) return ""
    const markers = [".git", "package.json", "pyproject.toml", "go.mod", "Cargo.toml"]
    if (markers.some((marker) => existsSync(join(cwd, marker)))) return cwd
    return ""
  }

  function pickSession(messages) {
    const lastAssistant = [...messages].reverse().find((m) => m?.role === "assistant")
    const lastText = textOf(lastAssistant).trim()
    if (lastText) {
      const probe = lastText.slice(0, 300)
      for (const session of sessions) {
        if (!session.lastAssistant) continue
        const mine = session.lastAssistant.slice(0, 300)
        if (probe.includes(mine) || mine.includes(probe)) return session
      }
    }
    const key = conversationKey(messages)
    for (const session of sessions) if (session.key === key) return session
    return null
  }

  function rememberSession(session) {
    sessions.push(session)
    while (sessions.length > MAX_SESSIONS) sessions.shift()
  }

  async function runOfficial(runtime, { body, model, signal, stream }) {
    const messages = Array.isArray(body.messages) ? body.messages : []
    const text = extractTurn(messages).trim() || textOf(messages[messages.length - 1]).trim() || "你好"

    let session = pickSession(messages)
    if (!session) {
      const workspaceDir = resolveWorkspaceDir()
      const created = await runtime.createSession(workspaceDir ? { workspace_dir: workspaceDir } : {})
      session = { key: conversationKey(messages), sessionId: created.session_id, lastAssistant: "" }
      rememberSession(session)
    }

    const effort = normalizeEffort(body.reasoning_effort ?? body.reasoningEffort ?? body.thinking_level)
    const run = await runtime.beginRun({
      sessionId: session.sessionId,
      text,
      model,
      reasoningEffort: effort,
    })

    const completionId = `chatcmpl-${Date.now()}`
    const created = Math.floor(Date.now() / 1000)
    const encoder = new TextEncoder()

    const chunk = (delta, finishReason = null) =>
      JSON.stringify({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: body.model || model.model_name,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })

    if (!stream) {
      const summary = await runtime.waitRun({
        runId: run.runId,
        sessionId: run.sessionId,
        subscriptionId: run.subscriptionId,
        signal,
      })
      session.lastAssistant = summary.content || ""
      if (summary.error) {
        return new Response(
          JSON.stringify({
            error: {
              message: summary.error?.message || summary.error?.msg || "WPS Lingxi runtime error",
              type: "upstream_error",
              code: summary.error?.code ?? "runtime_error",
            },
          }),
          { status: 502, headers: { "Content-Type": "application/json" } },
        )
      }
      const usage = summary.usage ?? {}
      return new Response(
        JSON.stringify({
          id: completionId,
          object: "chat.completion",
          created,
          model: body.model || model.model_name,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: summary.content || "",
                ...(summary.reasoning ? { reasoning_content: summary.reasoning } : {}),
              },
              finish_reason: "stop",
            },
          ],
          ...(usage.input_tokens != null || usage.output_tokens != null
            ? {
                usage: {
                  prompt_tokens: usage.input_tokens ?? 0,
                  completion_tokens: usage.output_tokens ?? 0,
                  total_tokens: usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
                },
              }
            : {}),
        }),
        { headers: { "Content-Type": "application/json" } },
      )
    }

    let controllerRef = null
    const bodyStream = new ReadableStream({
      start(controller) {
        controllerRef = controller
      },
      cancel() {
        runtime.request("run/interrupt", { session_id: run.sessionId, run_id: run.runId }, 5000).catch(() => {})
      },
    })

    runtime
      .waitRun({
        runId: run.runId,
        sessionId: run.sessionId,
        subscriptionId: run.subscriptionId,
        signal,
        onEvent: (event, data) => {
          const delta = agentEventToDelta(event, data)
          if (!delta || !controllerRef) return
          controllerRef.enqueue(encoder.encode(`data: ${chunk(delta)}\n\n`))
        },
      })
      .then((summary) => {
        session.lastAssistant = summary.content || ""
        if (!controllerRef) return
        if (summary.error) {
          controllerRef.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                error: {
                  message: summary.error?.message || summary.error?.msg || "WPS Lingxi runtime error",
                  type: "upstream_error",
                  code: summary.error?.code ?? "runtime_error",
                },
              })}\n\n`,
            ),
          )
        } else {          controllerRef.enqueue(encoder.encode(`data: ${chunk({}, "stop")}\n\n`))
          controllerRef.enqueue(encoder.encode("data: [DONE]\n\n"))
        }
        controllerRef.close()
      })
      .catch((error) => {
        if (!controllerRef) return
        controllerRef.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              error: { message: error?.message || "WPS Lingxi runtime failure", type: "upstream_error", code: "runtime_error" },
            })}\n\n`,
          ),
        )
        controllerRef.enqueue(encoder.encode("data: [DONE]\n\n"))
        controllerRef.close()
      })

    return new Response(bodyStream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    })
  }

  // ---------- 网页版助手回退 ----------

  async function runWebAssistant({ auth, body, model, signal, stream }) {
    const cookie = auth?.cookie || (auth?.metadata?.cookie ? `wps_sid=${auth.metadata.cookie}` : "")
    const messages = Array.isArray(body.messages) ? body.messages : []
    const question = extractTurn(messages).trim() || textOf(messages[messages.length - 1]).trim() || "你好"

    const headers = {
      Cookie: cookie,
      "Content-Type": "application/json",
      "X-Cc-Version": "1",
      "X-Client-Type": "lingxi-web",
      "X-Cc-Entrance": "default",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Referer: `${LINGXI_WEB_BASE}/`,
    }

    const createRes = await fetch(`${LINGXI_WEB_BASE}/api/aigc/v3/assistant/sessions`, {
      method: "POST",
      headers,
      signal,
      body: "{}",
    })
    if (!createRes.ok) {
      return new Response(
        JSON.stringify({ error: { message: `Lingxi session creation failed: HTTP ${createRes.status}`, type: "upstream_error", code: "upstream_error" } }),
        { status: createRes.status, headers: { "Content-Type": "application/json" } },
      )
    }
    let created = null
    try {
      created = await createRes.json()
    } catch {
      created = null
    }
    const sessionId = created?.data?.session_id
    if (!sessionId) {
      return new Response(
        JSON.stringify({ error: { message: "Lingxi session creation returned no session id", type: "upstream_error", code: "upstream_error" } }),
        { status: 502, headers: { "Content-Type": "application/json" } },
      )
    }

    const payload = {
      question,
      command: "workflow",
      thinking: "disabled",
      with_mcp: false,
      with_expert: false,
      user_input: { text: question },
    }

    const upstream = await fetch(`${LINGXI_WEB_BASE}/api/aigc/v3/assistant/sessions/${sessionId}/completions`, {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify(payload),
    })
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => "")
      return new Response(
        JSON.stringify({
          error: {
            message: `WPS Lingxi upstream error: HTTP ${upstream.status} ${text}`,
            type: "upstream_error",
            code: upstream.status,
          },
        }),
        { status: upstream.status, headers: { "Content-Type": "application/json" } },
      )
    }

    const completionId = `chatcmpl-${Date.now()}`
    const createdAt = Math.floor(Date.now() / 1000)
    const encoder = new TextEncoder()
    const chunk = (delta, finishReason = null) =>
      JSON.stringify({
        id: completionId,
        object: "chat.completion.chunk",
        created: createdAt,
        model: body.model || model.model_name,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })

    const decoder = new TextDecoder()
    let lineBuffer = ""
    let eventName = ""
    let dataLines = []
    let ended = false
    let failure = null

    const dispatch = (controller, text, reasoning) => {
      if (text) controller.enqueue(encoder.encode(`data: ${chunk({ content: text })}\n\n`))
      if (reasoning) controller.enqueue(encoder.encode(`data: ${chunk({ reasoning_content: reasoning })}\n\n`))
    }

    const handle = (controller, raw, name) => {
      let item
      try {
        item = raw ? JSON.parse(raw) : null
      } catch {
        failure = { message: "Malformed upstream SSE data", code: "invalid_sse" }
        return
      }
      if (name === "error") {
        const detail = item?.error || item
        failure = {
          message: detail?.message || detail?.msg || detail?.hint || "WPS Lingxi upstream error",
          code: detail?.code || detail?.result || "upstream_error",
        }
        return
      }
      if (!item || typeof item !== "object") return
      if (item.type === "error") {
        failure = { message: item.error?.message || item.msg || "WPS Lingxi upstream error", code: item.error?.code ?? "upstream_error" }
        return
      }
      if (item.type === "text") {
        const value = typeof item.data === "object" ? item.data?.text ?? "" : String(item.data ?? "")
        dispatch(controller, value, "")
      } else if (item.type === "reasoning") {
        const value = typeof item.data === "object" ? item.data?.text ?? "" : String(item.data ?? "")
        dispatch(controller, "", value)
      } else if (item.type === "end" || item.type === "text_end") {
        ended = true
      }
    }

    const parse = (text, controller, final = false) => {
      lineBuffer += text
      while (true) {
        const match = /[\r\n]/.exec(lineBuffer)
        if (!match || (!final && match[0] === "\r" && match.index === lineBuffer.length - 1)) break
        const line = lineBuffer.slice(0, match.index)
        const width = lineBuffer.slice(match.index, match.index + 2) === "\r\n" ? 2 : 1
        lineBuffer = lineBuffer.slice(match.index + width)
        if (!line) {
          if (dataLines.length || eventName) {
            const raw = dataLines.join("\n")
            const name = eventName
            dataLines = []
            eventName = ""
            handle(controller, raw, name)
          }
          continue
        }
        if (line.startsWith("event:")) eventName = line.slice(6).trim()
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
      }
      if (final) {
        // 收尾：处理没有以换行符结束的最后一帧
        if (lineBuffer.startsWith("data:")) dataLines.push(lineBuffer.slice(5).replace(/^ /, ""))
        else if (lineBuffer.startsWith("event:")) eventName = lineBuffer.slice(6).trim()
        lineBuffer = ""
        if (dataLines.length || eventName) {
          const raw = dataLines.join("\n")
          const name = eventName
          dataLines = []
          eventName = ""
          handle(controller, raw, name)
        }
      }
    }

    const transform = new TransformStream({
      transform(part, controller) {
        parse(decoder.decode(part, { stream: true }), controller)
      },
      flush(controller) {
        parse(decoder.decode(), controller, true)
        if (!ended && !failure) {
          failure = { message: "Upstream stream ended without a completion marker", code: "incomplete_stream" }
        }
        if (failure) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ error: { message: failure.message, type: "upstream_error", code: failure.code } })}\n\n`,
            ),
          )
        } else {
          controller.enqueue(encoder.encode(`data: ${chunk({}, "stop")}\n\n`))
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        }
      },
    })

    if (!stream) {
      const reader = upstream.body.pipeThrough(transform).getReader()
      let content = ""
      let reasoning = ""
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const text = decoder.decode(value)
          for (const line of text.split("\n")) {
            if (!line.startsWith("data: ")) continue
            const payloadText = line.slice(6)
            if (payloadText.includes("[DONE]")) continue
            try {
              const parsed = JSON.parse(payloadText)
              content += parsed.choices?.[0]?.delta?.content || ""
              reasoning += parsed.choices?.[0]?.delta?.reasoning_content || ""
            } catch {
              /* 忽略非 JSON 行 */
            }
          }
        }
      } catch (error) {
        signal?.throwIfAborted()
        return new Response(
          JSON.stringify({ error: { message: "WPS Lingxi upstream stream interrupted", type: "upstream_error", code: "incomplete_stream" } }),
          { status: 502, headers: { "Content-Type": "application/json" } },
        )
      } finally {
        reader.releaseLock()
      }
      if (failure) {
        return new Response(
          JSON.stringify({ error: { message: failure.message, type: "upstream_error", code: failure.code } }),
          { status: 502, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(
        JSON.stringify({
          id: completionId,
          object: "chat.completion",
          created: createdAt,
          model: body.model || model.model_name,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content, ...(reasoning ? { reasoning_content: reasoning } : {}) },
              finish_reason: "stop",
            },
          ],
        }),
        { headers: { "Content-Type": "application/json" } },
      )
    }

    return new Response(upstream.body.pipeThrough(transform), {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    })
  }

  return {
    /** 官方运行时的模型表（若可用），否则返回 null。 */
    async officialModels() {
      const auth = await getAuth()
      const sid = extractSid(auth)
      if (!sid) return null
      const runtime = await getRuntime(sid)
      if (!runtime) return null
      try {
        return await runtime.listModels()
      } catch (error) {
        log(`official model list failed: ${error?.message}`)
        return null
      }
    },

    async fetch(input, init = {}) {
      const auth = await getAuth()
      const sid = extractSid(auth)
      const body = await parseBody(init, input)
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      signal?.throwIfAborted()
      const stream = body.stream !== false
      const model = resolveModel(body.model)

      const rawEffort = body.reasoning_effort ?? body.reasoningEffort ?? body.thinking_level
      if (isUnsupportedEffort(rawEffort)) {
        return new Response(
          JSON.stringify({
            error: { message: "Unsupported reasoning effort", type: "invalid_reasoning_effort", code: "invalid_reasoning_effort" },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        )
      }

      const runtime = await getRuntime(sid)
      if (runtime) {
        try {
          return await runOfficial(runtime, { body, model, signal, stream })
        } catch (error) {
          signal?.throwIfAborted()
          log(`official runtime request failed, falling back to web assistant: ${error?.message}`)
        }
      }
      return runWebAssistant({ auth, body, model, signal, stream })
    },
  }
}

export { LINGXI_API_BASE, LINGXI_WEB_BASE }
