// 回环面板服务：只给页面提供快照与主动刷新，不接触凭据。
// 刷新回调由 index.mjs 注入，凭据不会进入本模块。
import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"

const MAX_BODY = 1024
const REFRESH_COOLDOWN_MS = 5_000

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve(server.address())
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, host)
  })
}

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on("data", chunk => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

export async function startPanelServer({
  port = 3441,
  version = "",
  getSnapshot,
  refresh,
  log = console.warn,
} = {}) {
  const token = randomBytes(24).toString("hex")
  let lastRefresh = 0
  let inflight = null
  const startedAt = Date.now()

  const authorized = req => {
    const supplied = req.headers["x-lingxi-panel"]
    if (typeof supplied !== "string" || supplied.length !== token.length) return false
    return timingSafeEqual(Buffer.from(supplied), Buffer.from(token))
  }

  const server = createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*")
    res.setHeader("Access-Control-Allow-Headers", "X-Lingxi-Panel, Content-Type")
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
    res.setHeader("Access-Control-Max-Age", "600")
    if (req.method === "OPTIONS") {
      res.writeHead(204)
      res.end()
      return
    }
    let url
    try {
      url = new URL(req.url || "/", "http://127.0.0.1")
    } catch {
      json(res, 400, { error: "bad_request" })
      return
    }
    if (!authorized(req)) {
      json(res, 401, { error: "unauthorized" })
      return
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      json(res, 200, { ok: true, version, uptime: Date.now() - startedAt })
      return
    }
    if (req.method === "GET" && url.pathname === "/api/snapshot") {
      try {
        const snapshot = await getSnapshot?.()
        if (!snapshot) {
          json(res, 503, { error: "not_ready" })
          return
        }
        json(res, 200, snapshot)
      } catch (error) {
        log("[wps-lingxi panel] snapshot:", error?.message || error)
        json(res, 500, { error: "snapshot_failed" })
      }
      return
    }
    if (req.method === "POST" && url.pathname === "/api/refresh") {
      try {
        await readBody(req)
      } catch (error) {
        json(res, error?.status || 400, { error: error?.status === 413 ? "body_too_large" : "bad_request" })
        return
      }
      if (typeof refresh !== "function") {
        json(res, 501, { error: "refresh_unavailable" })
        return
      }
      if (inflight) {
        try {
          json(res, 200, await inflight)
        } catch {
          json(res, 500, { error: "refresh_failed" })
        }
        return
      }
      if (Date.now() - lastRefresh < REFRESH_COOLDOWN_MS) {
        json(res, 429, { error: "rate_limited", retryAfter: Math.ceil(REFRESH_COOLDOWN_MS / 1000) })
        return
      }
      inflight = Promise.resolve(refresh())
        .then(result => {
          lastRefresh = Date.now()
          return result
        })
        .finally(() => {
          inflight = null
        })
      try {
        json(res, 200, await inflight)
      } catch (error) {
        log("[wps-lingxi panel] refresh:", error?.message || error)
        json(res, 500, { error: "refresh_failed" })
      }
      return
    }
    if (req.method === "GET" || req.method === "POST") {
      json(res, 404, { error: "not_found" })
      return
    }
    json(res, 405, { error: "method_not_allowed" })
  })

  const preferred = Number.isInteger(Number(port)) && Number(port) >= 0 ? Number(port) : 3441
  const candidates = preferred === 0
    ? [0]
    : Array.from({ length: 10 }, (_, index) => preferred + index)
  let address = null
  let lastError = null
  for (const candidate of candidates) {
    try {
      address = await listen(server, candidate, "127.0.0.1")
      if (candidate !== preferred) log(`[wps-lingxi panel] port ${preferred} busy, using ${address.port}`)
      break
    } catch (error) {
      lastError = error
      if (error?.code !== "EADDRINUSE") break
    }
  }
  if (!address) {
    server.close()
    throw lastError || new Error("panel server could not listen")
  }
  server.unref?.()
  return {
    server,
    token,
    port: address.port,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}
