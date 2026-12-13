import test from "node:test"
import assert from "node:assert/strict"
import { startPanelServer } from "../panel-server.mjs"

const snapshot = { version: "test", generated: "2026-12-13T13:00:00+08:00", accounts: [] }

async function boot(options = {}) {
  return startPanelServer({
    port: 0,
    version: "test",
    getSnapshot: () => snapshot,
    refresh: async () => ({ ok: true, errors: [], snapshot }),
    ...options,
  })
}

test("panel server requires the token and serves snapshots", async () => {
  const panel = await boot()
  try {
    const url = `http://127.0.0.1:${panel.port}/api/snapshot`
    const denied = await fetch(url)
    assert.equal(denied.status, 401)

    const response = await fetch(url, { headers: { "X-Lingxi-Panel": panel.token } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("access-control-allow-origin"), "*")
    assert.deepEqual(await response.json(), snapshot)
  } finally {
    await panel.close()
  }
})

test("panel server answers CORS preflight", async () => {
  const panel = await boot()
  try {
    const response = await fetch(`http://127.0.0.1:${panel.port}/api/snapshot`, { method: "OPTIONS" })
    assert.equal(response.status, 204)
    assert.equal(response.headers.get("access-control-allow-headers"), "X-Lingxi-Panel, Content-Type")
  } finally {
    await panel.close()
  }
})

test("panel server single-flights refresh and rate limits it", async () => {
  const panel = await boot()
  let calls = 0
  // Re-boot with a counting refresh.
  await panel.close()
  const counted = await boot({
    refresh: async () => {
      calls++
      await new Promise(resolve => setTimeout(resolve, 60))
      return { ok: true, errors: [], snapshot }
    },
  })
  try {
    const headers = { "X-Lingxi-Panel": counted.token }
    const [first, second] = await Promise.all([
      fetch(`http://127.0.0.1:${counted.port}/api/refresh`, { method: "POST", headers }),
      fetch(`http://127.0.0.1:${counted.port}/api/refresh`, { method: "POST", headers }),
    ])
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(calls, 1)

    const limited = await fetch(`http://127.0.0.1:${counted.port}/api/refresh`, { method: "POST", headers })
    assert.equal(limited.status, 429)
    assert.equal((await limited.json()).error, "rate_limited")
  } finally {
    await counted.close()
  }
})

test("panel server hides refresh errors", async () => {
  const panel = await boot({
    refresh: async () => {
      throw new Error("secret upstream detail")
    },
  })
  try {
    const response = await fetch(`http://127.0.0.1:${panel.port}/api/refresh`, {
      method: "POST",
      headers: { "X-Lingxi-Panel": panel.token },
    })
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.error, "refresh_failed")
    assert.equal(JSON.stringify(body).includes("secret"), false)
  } finally {
    await panel.close()
  }
})

test("panel server health does not expose the token", async () => {
  const panel = await boot()
  try {
    const response = await fetch(`http://127.0.0.1:${panel.port}/api/health`, {
      headers: { "X-Lingxi-Panel": panel.token },
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(JSON.stringify(body).includes(panel.token), false)
  } finally {
    await panel.close()
  }
})
