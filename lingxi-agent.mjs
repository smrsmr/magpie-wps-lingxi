// WPS 灵犀官方本地运行时 (app-server) 客户端
//
// 逆向自本机安装的「WPS 灵犀」桌面客户端：
//   %APPDATA%\WPS 灵犀\app_server_<ver>\service\lingxi.exe
//
// 官方客户端通过 stdin/stdout 上的换行分隔 JSON-RPC 2.0 与它通信：
//   initialize -> notify("initialized") -> account/login/start
//   -> session/start -> run/start -> session/subscribe
// 运行时事件以 session/subscription/event 通知下发。

import { spawn } from "node:child_process"
import { existsSync, readdirSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const PROTOCOL_VERSION = "2026-08-13"
const CLIENT_INFO = { name: "wps-lingxi-desktop", version: "1.3.27" }
const CLIENT_CAPABILITIES = {
  bash_approval: true,
  skill_management: true,
  timer_task: true,
  auth_refresh: true,
}

// 官方模型 ID -> app-server 的 {provider, model_name}
const MODEL_ALIASES = {
  plan_pro: { provider: "lingxi", model_name: "pro" },
  plan_max: { provider: "lingxi", model_name: "max" },
  "lingxi/pro": { provider: "lingxi", model_name: "pro" },
  "lingxi/max": { provider: "lingxi", model_name: "max" },
  lingxi_v2: { provider: "lingxi", model_name: "pro" },
  lingxi_v2_thinking: { provider: "lingxi", model_name: "max" },
}

export function resolveModel(rawId) {
  const id = String(rawId || "").replace(/^wps-lingxi\//, "").trim()
  if (MODEL_ALIASES[id]) return MODEL_ALIASES[id]
  if (!id || id === "auto" || id === "default") {
    return { provider: "lingxi", model_name: "deepseek-v4.1-flash" }
  }
  const slash = id.indexOf("/")
  if (slash > 0) return { provider: id.slice(0, slash), model_name: id.slice(slash + 1) }
  return { provider: "lingxi", model_name: id }
}

// 在本机查找官方 app-server 可执行文件
export function findAppServer() {
  const roots = [
    process.env.APPDATA && join(process.env.APPDATA, "WPS 灵犀"),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "WPS 灵犀"),
  ].filter(Boolean)

  const candidates = []
  for (const root of roots) {
    const link = join(root, "app_server_link", "service", "lingxi.exe")
    if (existsSync(link)) return { exe: link, root: join(root, "app_server_link") }
    let entries = []
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }
    for (const dir of entries) {
      if (!dir.startsWith("app_server_")) continue
      const base = join(root, dir)
      const exe = join(base, "service", "lingxi.exe")
      if (existsSync(exe)) {
        const ver = Number.parseFloat(dir.slice("app_server_".length))
        candidates.push({ exe, root: base, ver: Number.isFinite(ver) ? ver : 0 })
      }
    }
  }
  candidates.sort((a, b) => b.ver - a.ver)
  return candidates[0] ?? null
}

export class LingxiAgentRuntime {
  constructor({ exe, root, wpsSid, dataDir, log } = {}) {
    this.exe = exe
    this.root = root
    this.wpsSid = wpsSid
    this.dataDir = dataDir
    this.log = log ?? (() => {})
    this.proc = null
    this.pending = new Map()
    this.nextId = 1
    this.buffer = ""
    this.closed = false
    this.readyPromise = null
    this.runSubscribers = new Map() // runId -> Set<handler>
    this.runBuffers = new Map() // runId -> pending events
  }

  get available() {
    return !!this.exe && !!this.wpsSid
  }

  async start() {
    if (this.readyPromise) return this.readyPromise
    this.readyPromise = this._start().catch((error) => {
      this.readyPromise = null
      throw error
    })
    return this.readyPromise
  }

  async _start() {
    mkdirSync(this.dataDir, { recursive: true })
    this.proc = spawn(this.exe, ["-stdin", "-auth-storage=runtime", "-data-dir", this.dataDir], {
      cwd: this.root,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })

    this.proc.stdout.setEncoding("utf8")
    this.proc.stdout.on("data", (chunk) => this._onData(chunk))
    this.proc.stderr.setEncoding("utf8")
    this.proc.stderr.on("data", (chunk) => this.log(`app-server stderr: ${String(chunk).trim().slice(0, 300)}`))
    this.proc.on("exit", (code) => {
      this.closed = true
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`app-server exited (code ${code})`))
      }
      this.pending.clear()
    })
    // 不能让子进程吊住宿主进程（Magpie 桌面端 / CLI 都要能正常退出）
    this.proc.unref()
    this.proc.stdout.unref?.()
    this.proc.stderr.unref?.()

    await this.request("initialize", {
      protocol_version: PROTOCOL_VERSION,
      client_info: CLIENT_INFO,
      capabilities: CLIENT_CAPABILITIES,
      device_id: "wps-lingxi-magpie",
      device_name: "magpie",
    }, 30_000)

    this.notify("initialized", {})

    const login = await this.request(
      "account/login/start",
      { auth_mode: "wps_sid", wps_sid: this.wpsSid },
      30_000,
    )
    if (!login?.logged_in) throw new Error("WPS Lingxi login failed")

    return this
  }

  _onData(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id !== undefined && message.id !== null && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id)
        this.pending.delete(message.id)
        clearTimeout(entry.timer)
        if (message.error) {
          entry.reject(Object.assign(new Error(message.error.message || "app-server error"), { rpc: message.error }))
        } else {
          entry.resolve(message.result)
        }
        continue
      }
      if (message.method === "session/subscription/event") {
        this._dispatchEvent(message.params ?? {})
      }
    }
  }

  _dispatchEvent(params) {
    const runId = params?.run_id ?? params?.data?.run_id
    const subscribers = runId ? this.runSubscribers.get(runId) : null
    const buffered = runId ? this.runBuffers.get(runId) : null
    if (buffered) {
      buffered.push(params)
      if (buffered.length > 500) buffered.shift()
    }
    if (!subscribers) return
    for (const handler of subscribers) {
      try {
        handler(params)
      } catch (error) {
        this.log(`run event handler failed: ${error?.message}`)
      }
    }
  }

  request(method, params, timeoutMs = 30_000) {
    if (this.closed || !this.proc) return Promise.reject(new Error("app-server is not running"))
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`app-server request timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.proc.stdin.write(`${payload}\n`, (error) => {
        if (!error) return
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      })
    })
  }

  notify(method, params) {
    if (this.closed || !this.proc) return
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
  }

  async listModels() {
    const result = await this.request("model/list", {})
    return Array.isArray(result?.models) ? result.models : []
  }

  async accountStatus() {
    return this.request("account/status", {})
  }

  async createSession(extra = {}) {
    const result = await this.request("session/start", { session_type: "cowork_client", ...extra }, 30_000)
    if (!result?.session_id) throw new Error("app-server session/start returned no session id")
    return result
  }

  /**
   * 启动一轮官方 agent 并订阅事件。返回 runId / subscriptionId，
   * 调用方随后用 waitRun() 消费事件流。
   */
  async beginRun({ sessionId, text, model, reasoningEffort, permissionMode = "default", refs = [] }) {
    const agentInput = {
      text,
      permission_mode: permissionMode,
      expect_model: model,
      refs,
      client_ingress: "desktop",
    }
    if (reasoningEffort) agentInput.reasoning_effort = reasoningEffort

    const started = await this.request(
      "run/start",
      { session_id: sessionId, model, agent_input: agentInput },
      60_000,
    )
    const runId = started?.run_id
    if (!runId) throw new Error("app-server run/start returned no run id")

    const subscription = await this.request(
      "session/subscribe",
      { session_id: sessionId, run_id: runId },
      30_000,
    )

    return {
      runId,
      groupId: started?.group_id ?? runId,
      sessionId,
      subscriptionId: subscription?.subscription_id,
    }
  }

  /**
   * 消费一轮运行的事件，直到 run.end / stream.end。
   * onEvent(event, data) 会同步收到每个事件。
   */
  async waitRun({ runId, sessionId, subscriptionId, signal, onEvent, timeoutMs = 10 * 60_000 }) {
    const summary = {
      runId,
      content: "",
      reasoning: "",
      usage: null,
      error: null,
      components: [],
      reason: "completed",
    }

    return await new Promise((resolve) => {
      let settled = false
      const subscribers = this.runSubscribers.get(runId) ?? new Set()
      this.runSubscribers.set(runId, subscribers)

      const finish = (reason) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        subscribers.delete(handler)
        if (!subscribers.size) this.runSubscribers.delete(runId)
        if (subscriptionId) {
          this.request("session/subscription/end", { subscription_id: subscriptionId }, 5000).catch(() => {})
        }
        if (signal) signal.removeEventListener("abort", onAbort)
        resolve({ ...summary, reason })
      }

      const onAbort = () => {
        this.request("run/interrupt", { session_id: sessionId, run_id: runId }, 10_000).catch(() => {})
        summary.reason = "aborted"
        finish("aborted")
      }

      const handler = (params) => {
        const event = params?.event
        const data = params?.data ?? {}
        if (event === "component.start" && data.type) summary.components.push(data.type)
        if (event === "component.content") {
          const delta = typeof data.delta === "string" ? data.delta : ""
          if (delta) {
            if (data.type === "c_reasoning") summary.reasoning += delta
            else if (data.type === "c_text") summary.content += delta
          }
        }
        if (event === "component.end" && data.type === "c_text" && typeof data.full_content === "string") {
          if (!summary.content) summary.content = data.full_content
        }
        if (event === "token_usage.updated" && data.usage) summary.usage = data.usage
        if (event === "run.error" || event === "error") summary.error = data
        try {
          onEvent?.(event, data)
        } catch {
          /* 事件回调异常不影响运行 */
        }
        if (event === "run.end" || event === "stream.end") {
          finish(summary.error ? "error" : "completed")
        }
      }
      subscribers.add(handler)

      const timer = setTimeout(() => {
        summary.reason = "timeout"
        finish("timeout")
      }, timeoutMs)

      if (signal) {
        if (signal.aborted) return onAbort()
        signal.addEventListener("abort", onAbort, { once: true })
      }

      // 补发 beginRun 之后、waitRun 之前到达的事件
      const buffered = this.runBuffers.get(runId)
      if (buffered) {
        for (const params of buffered) handler(params)
        this.runBuffers.delete(runId)
      }
    })
  }

  async stop() {
    this.closed = true
    try {
      this.proc?.stdin?.end()
    } catch {
      /* ignore */
    }
    try {
      this.proc?.kill()
    } catch {
      /* ignore */
    }
    this.proc = null
  }
}

/**
 * 官方运行时事件 -> OpenAI delta 的映射。
 * c_reasoning -> reasoning_content, c_text -> content,
 * c_tool_call 保留官方自身的 OpenAI 格式载荷（供调用方判断）。
 */
export function agentEventToDelta(event, data) {
  if (event !== "component.content") return null
  const delta = typeof data?.delta === "string" ? data.delta : ""
  if (!delta) return null
  if (data?.type === "c_reasoning") return { reasoning_content: delta }
  if (data?.type === "c_text") return { content: delta }
  return null
}

// 同一凭据共用一个运行时进程，避免每个请求都拉起 app-server
const sharedRuntimes = new Map()

/**
 * 传输模式：
 *   auto    (默认) 优先官方本地运行时，失败回退网页助手
 *   official 只用官方本地运行时
 *   web     只用网页助手（测试 / 无桌面端环境）
 */
export function officialTransportEnabled() {
  const mode = String(process.env.LINGXI_TRANSPORT || "auto").toLowerCase()
  return mode !== "web"
}

export function getSharedRuntime(wpsSid, { log = () => {}, dataDir } = {}) {
  if (!wpsSid) return Promise.resolve(null)
  if (!officialTransportEnabled()) return Promise.resolve(null)
  const cached = sharedRuntimes.get(wpsSid)
  if (cached) return cached.promise

  const promise = (async () => {
    const found = findAppServer()
    if (!found) {
      log("WPS Lingxi app-server not found; falling back to web assistant")
      return null
    }
    const runtime = new LingxiAgentRuntime({
      exe: found.exe,
      root: found.root,
      wpsSid,
      dataDir: dataDir ?? join(tmpdir(), "wps-lingxi-runtime"),
      log,
    })
    await runtime.start()
    log(`WPS Lingxi official runtime ready: ${found.exe}`)
    return runtime
  })().catch((error) => {
    log(`WPS Lingxi official runtime unavailable: ${error?.message}`)
    return null
  })

  sharedRuntimes.set(wpsSid, { promise, runtime: null })
  promise.then((runtime) => {
    const entry = sharedRuntimes.get(wpsSid)
    if (entry) entry.runtime = runtime
    if (runtime) {
      // 宿主退出时顺手回收 app-server
      process.once("exit", () => {
        try {
          runtime.stop()
        } catch {
          /* ignore */
        }
      })
    }
  })
  return promise
}

export function shutdownSharedRuntimes() {
  for (const [, entry] of sharedRuntimes) {
    entry.runtime?.stop?.()
  }
  sharedRuntimes.clear()
}
