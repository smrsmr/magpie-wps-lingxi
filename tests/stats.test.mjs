import test from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import vm from "node:vm"
import {
  billingDay, dayList, parseUsageLine, tailJsonl, recordRequest, observeConsumption,
  consumedForDay, observeBatches, lifetimeConsumed, quotaSummary, buildSnapshot,
  writeSnapshot, pruneStats, loadStats, emptyStats, accountKey, _internal,
} from "../stats.mjs"

const tempDir = () => mkdtempSync(join(tmpdir(), "lingxi-stats-"))
const cleanup = dir => rmSync(dir, { recursive: true, force: true })

test("billingDay uses Asia/Shanghai across midnight", () => {
  assert.equal(billingDay("2026-12-12T15:59:59Z"), "2026-12-12")
  assert.equal(billingDay("2026-12-12T16:00:00Z"), "2026-12-13")
  assert.equal(billingDay("2026-12-13T13:00:00+08:00"), "2026-12-13")
  assert.equal(billingDay("not a date"), "")
})

test("dayList is ordered and contiguous", () => {
  assert.deepEqual(dayList("2026-12-13", 3), ["2026-12-11", "2026-12-12", "2026-12-13"])
  assert.equal(dayList("2026-12-13", 30).length, 30)
  assert.equal(addDaysSafe("2026-02-28", 1), "2026-03-01")
})

function addDaysSafe(day, count) {
  return _internal.addDays(day, count)
}

test("parseUsageLine accepts lingxi and ignores other providers", () => {
  const row = parseUsageLine(JSON.stringify({
    t: "2026-12-13T13:15:00+08:00", provider: "wps-lingxi", providerAccount: "wps-1",
    model: "wps-lingxi/gemini", in: 10, out: 2, cache_read: 3, cache_write: 0,
    ms: 120, ttft_ms: 80, status: 200,
  }))
  assert.equal(row.account, "wps-1")
  assert.equal(row.model, "gemini")
  assert.equal(row.cacheRead, 3)
  assert.equal(parseUsageLine(JSON.stringify({ provider: "other" })), null)
  assert.equal(parseUsageLine("{bad json"), null)
})

test("tailJsonl reads complete lines and resumes after a partial tail", () => {
  const dir = tempDir()
  try {
    const file = join(dir, "usage.jsonl")
    writeFileSync(file, '{"a":1}\n{"a":2}\n')
    const seen = []
    const first = tailJsonl(file, 0, line => seen.push(line))
    assert.deepEqual(seen, ['{"a":1}', '{"a":2}'])
    assert.equal(first.offset, readFileSync(file).length)

    appendFileSync(file, '{"a":3}\n{"a":4')
    const next = []
    const second = tailJsonl(file, first.offset, line => next.push(line))
    assert.deepEqual(next, ['{"a":3}'])
    assert.equal(second.offset, readFileSync(file).length - 6)

    appendFileSync(file, '}\n')
    const third = []
    tailJsonl(file, second.offset, line => third.push(line))
    assert.deepEqual(third, ['{"a":4}'])
  } finally {
    cleanup(dir)
  }
})

test("tailJsonl reports a truncated file", () => {
  const dir = tempDir()
  try {
    const file = join(dir, "usage.jsonl")
    writeFileSync(file, '{"a":1}\n')
    const result = tailJsonl(file, 999, () => {})
    assert.equal(result.reset, true)
    assert.equal(result.offset, 8)
  } finally {
    cleanup(dir)
  }
})

test("recordRequest aggregates day, account, model and recent", () => {
  const stats = emptyStats()
  const row = parseUsageLine(JSON.stringify({
    t: "2026-12-13T13:15:00+08:00", provider: "wps-lingxi", providerAccount: "wps-123456",
    model: "wps-lingxi/gemini", in: 10, out: 2, cache_read: 3, ms: 100, ttft_ms: 50, status: 200,
  }))
  assert.equal(recordRequest(stats, row), true)
  const day = stats.usage.days["2026-12-13"]
  assert.equal(day.requests, 1)
  assert.equal(day.ok, 1)
  assert.equal(day.accounts["wps-123456"].requests, 1)
  assert.equal(day.accounts["wps-123456"].models.gemini, 1)
  assert.equal(stats.usage.models.gemini.days["2026-12-13"].requests, 1)
  assert.equal(stats.usage.recent[0].model, "gemini")
})

test("observeConsumption counts positive deltas and ignores resets", () => {
  const stats = emptyStats()
  observeConsumption(stats, "a", "2026-12-13T13:00:00+08:00", 10)
  assert.equal(consumedForDay(stats.consumed.a, "2026-12-13").value, null)
  observeConsumption(stats, "a", "2026-12-13T13:05:00+08:00", 14)
  assert.equal(consumedForDay(stats.consumed.a, "2026-12-13").value, 4)
  observeConsumption(stats, "a", "2026-12-13T13:10:00+08:00", 12)
  assert.equal(consumedForDay(stats.consumed.a, "2026-12-13").value, 4)
  observeConsumption(stats, "a", "2026-12-13T13:15:00+08:00", 15)
  assert.equal(consumedForDay(stats.consumed.a, "2026-12-13").value, 7)
})

test("observeBatches records grants once and keeps lifetime consumed", () => {
  const stats = emptyStats()
  const batch = {
    sku_key: "grant", effect_time: "2026-12-13T00:00:00+08:00",
    expire_time: "2026-12-20T00:00:00+08:00", value: 200, consumed: 12,
  }
  observeBatches(stats, "a", [batch], "2026-12-13T13:00:00+08:00")
  assert.equal(stats.grants["2026-12-13"].a, 200)
  assert.equal(lifetimeConsumed(stats, "a"), 12)
  observeBatches(stats, "a", [{ ...batch, consumed: 30 }], "2026-12-13T13:05:00+08:00")
  assert.equal(stats.grants["2026-12-13"].a, 200)
  assert.equal(lifetimeConsumed(stats, "a"), 30)
})

test("quotaSummary reads main and expiring windows", () => {
  const summary = quotaSummary({
    balance: "3,872 智点",
    windows: [
      { name: "临时积分", display: "97 智点 · 12-25 到期" },
      { name: "智点", amount: 128, limit: 4000, display: "3,872 / 4,000 智点" },
    ],
  })
  assert.equal(summary.balance, 3872)
  assert.equal(summary.total, 4000)
  assert.equal(summary.consumed, 128)
  assert.equal(summary.expiring[0].balance, 97)
  assert.equal(summary.expiring[0].label, "12-25")
})

test("buildSnapshot merges accounts, days and models without raw ids", () => {
  const stats = emptyStats()
  const row = parseUsageLine(JSON.stringify({
    t: "2026-12-13T13:15:00+08:00", provider: "wps-lingxi", providerAccount: "wps-123456789",
    model: "gemini", in: 10, out: 2, cache_read: 3, ms: 100, ttft_ms: 50, status: 200,
  }))
  recordRequest(stats, row)
  observeConsumption(stats, "wps-123456789", "2026-12-13T13:00:00+08:00", 10)
  observeConsumption(stats, "wps-123456789", "2026-12-13T13:10:00+08:00", 18)
  observeBatches(stats, "wps-123456789", [{
    sku_key: "grant", effect_time: "2026-12-13T00:00:00+08:00",
    expire_time: "2026-12-20T00:00:00+08:00", value: 200, consumed: 18,
  }], "2026-12-13T13:10:00+08:00")
  const snapshot = buildSnapshot({
    stats,
    quotas: {
      "wps-lingxi/wps-123456789": {
        at: "2026-12-13T13:10:00+08:00",
        quota: {
          user: "tester",
          windows: [
            { name: "临时积分", display: "97 智点 · 12-25 到期" },
            { name: "智点", amount: 18, limit: 4000, display: "3,982 / 4,000 智点" },
          ],
        },
      },
    },
    models: { gemini: { name: "Gemini", rate: 0.12 } },
    version: "test",
    now: new Date("2026-12-13T13:20:00+08:00"),
  })
  assert.equal(snapshot.accounts.length, 1)
  assert.equal(snapshot.accounts[0].name, "tester")
  assert.equal(snapshot.accounts[0].today.consumed, 8)
  assert.equal(snapshot.accounts[0].today.gained, 200)
  assert.equal(snapshot.days.at(-1).consumed, 8)
  assert.equal(snapshot.models[0].name, "Gemini")
  assert.equal(snapshot.models[0].rate, 0.12)
  const serialized = JSON.stringify(snapshot)
  assert.equal(serialized.includes("wps-123456789"), false)
  assert.equal(serialized.includes("cookie"), false)
  assert.equal(snapshot.accounts[0].key, accountKey("wps-123456789"))
})

test("buildSnapshot prefers provider account names", () => {
  const stats = emptyStats()
  const snapshot = buildSnapshot({
    stats,
    quotas: {
      "wps-lingxi/wps-123456789": {
        at: "2026-12-13T13:00:00+08:00",
        quota: {
          user: "upstream",
          windows: [{ name: "智点", amount: 1, limit: 100, display: "99 / 100 智点" }],
        },
      },
    },
    accountNames: { "wps-123456789": "小米账号" },
    now: new Date("2026-12-13T13:00:00+08:00"),
  })
  assert.equal(snapshot.accounts[0].name, "小米账号")
})

test("writeSnapshot writes an executable data.js with a build hash", () => {
  const dir = tempDir()
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "index.html"), "<!doctype html>")
    writeFileSync(join(dir, "app.js"), "console.log(1)")
    const snapshot = { version: "test", generated: "now", accounts: [], days: [], models: [], recent: [] }
    const build = writeSnapshot(dir, snapshot)
    assert.match(build, /^[0-9a-f]{12}$/)
    const context = { globalThis: {} }
    vm.runInNewContext(readFileSync(join(dir, "data.js"), "utf8"), context)
    assert.equal(context.globalThis.WPSLINGXI_STATS.version, "test")
    assert.equal(context.globalThis.WPSLINGXI_STATS.build, build)
  } finally {
    cleanup(dir)
  }
})

test("pruneStats removes old usage, consumption and batches", () => {
  const stats = emptyStats()
  stats.usage.days["2020-01-01"] = { day: "2020-01-01", requests: 1, accounts: {} }
  stats.consumed.a = { "2020-01-01": { total: 1 } }
  stats.batches.a = { old: { consumed: 1, lastSeen: "2020-01-01T00:00:00Z" } }
  pruneStats(stats, new Date("2026-12-13T13:00:00+08:00"))
  assert.equal(stats.usage.days["2020-01-01"], undefined)
  assert.equal(stats.consumed.a["2020-01-01"], undefined)
  assert.equal(stats.batches.a, undefined)
})

test("loadStats backs up an unknown version", () => {
  const dir = tempDir()
  try {
    const file = join(dir, "stats.json")
    writeFileSync(file, JSON.stringify({ version: 999, usage: {} }))
    const stats = loadStats(file)
    assert.equal(stats.version, 1)
    assert.equal(readFileSync(`${file}.bak`, "utf8").includes("999"), true)
  } finally {
    cleanup(dir)
  }
})
