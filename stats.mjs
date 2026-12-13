// WPS 灵犀用量统计：只读 Magpie 的本地记录，生成页面快照。
// 不读登录凭据；主动刷新由 index.mjs 注入，凭据不会进入本模块的持久化文件。
import { createHash } from "node:crypto"
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, renameSync, statSync, writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { startPanelServer } from "./panel-server.mjs"

export const STATS_VERSION = 1
export const BILLING_TZ = "Asia/Shanghai"

const DAY_MS = 86_400_000
const RETENTION_DAYS = 45
const CONSUMED_RETENTION_DAYS = 90
const BATCH_RETENTION_DAYS = 60
const RECENT_LIMIT = 50
const PANEL_TICK_MS = 60_000
const MAX_USAGE_BYTES = 128 * 1024 * 1024
const MIDNIGHT_TOLERANCE_MS = 15 * 60_000
const REFRESH_COOLDOWN_MS = 5_000
const PANEL_REQUEST_TTL_MS = 5 * 60_000
const PANEL_REFRESH_MIN_GAP_MS = 3 * 60_000

const formatters = new Map()
function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

export function billingDay(value = new Date(), timeZone = BILLING_TZ) {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return ""
  const parts = formatterFor(timeZone).formatToParts(date)
  const part = type => parts.find(item => item.type === type)?.value || ""
  return `${part("year")}-${part("month")}-${part("day")}`
}

export function addDays(day, count) {
  const ms = Date.parse(`${day}T00:00:00Z`)
  if (!Number.isFinite(ms)) return ""
  return new Date(ms + count * DAY_MS).toISOString().slice(0, 10)
}

export function dayList(endDay, count) {
  const out = []
  for (let i = count - 1; i >= 0; i--) out.push(addDays(endDay, -i))
  return out
}

export function dayStartMs(day) {
  return Date.parse(`${day}T00:00:00+08:00`)
}

export function weekdayOf(day) {
  const ms = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(ms) ? "日一二三四五六"[new Date(ms).getUTCDay()] : ""
}

function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null
}

function finite(value) {
  if (value == null || value === "") return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, file)
}

export function parseCredits(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  const match = String(value ?? "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?/)
  return match ? Number(match[0]) : null
}

export function resolveMagpieDir(input, env = process.env) {
  const override = env.MAGPIE_LINGXI_MAGPIE_DIR
  if (override && isAbsolute(override)) return override
  if (input?.magpie && isAbsolute(input.directory || "")) return input.directory
  const configHome = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : join(homedir(), ".config")
  return join(configHome, "magpie")
}

export function resolveStatsDir(input, env = process.env) {
  const override = env.MAGPIE_LINGXI_STATS_DIR
  if (override && isAbsolute(override)) return override
  return join(resolveMagpieDir(input, env), "wps-lingxi")
}

export function accountKey(accountId) {
  return createHash("sha256").update(String(accountId)).digest("hex").slice(0, 10)
}

export function accountTail(accountId) {
  return String(accountId || "").slice(-4)
}

export function emptyDay(day) {
  return {
    day,
    requests: 0, ok: 0, failed: 0,
    in: 0, out: 0, cacheRead: 0, cacheWrite: 0,
    ms: 0, ttftMs: 0, ttftCount: 0,
    models: {},
    accounts: {},
    lastAt: "",
  }
}

function emptyModel() {
  return { days: {} }
}

export function emptyStats() {
  return {
    version: STATS_VERSION,
    offset: 0,
    usageTruncated: false,
    usage: { days: {}, models: {}, recent: [], lastT: "" },
    consumed: {},
    batches: {},
    lifetimeFloor: {},
    grants: {},
    checkinGains: {},
    quota: {},
    lastPanelRequestId: "",
    lastPanelRefreshAt: "",
    updatedAt: "",
  }
}

function normalizeStats(value) {
  const base = emptyStats()
  if (!value || typeof value !== "object") return base
  return {
    ...base,
    ...value,
    usage: {
      ...base.usage,
      ...(value.usage && typeof value.usage === "object" ? value.usage : {}),
      days: value.usage?.days && typeof value.usage.days === "object" ? value.usage.days : {},
      models: value.usage?.models && typeof value.usage.models === "object" ? value.usage.models : {},
      recent: Array.isArray(value.usage?.recent) ? value.usage.recent.slice(0, RECENT_LIMIT) : [],
    },
    consumed: value.consumed && typeof value.consumed === "object" ? value.consumed : {},
    batches: value.batches && typeof value.batches === "object" ? value.batches : {},
    lifetimeFloor: value.lifetimeFloor && typeof value.lifetimeFloor === "object" ? value.lifetimeFloor : {},
    grants: value.grants && typeof value.grants === "object" ? value.grants : {},
    checkinGains: value.checkinGains && typeof value.checkinGains === "object" ? value.checkinGains : {},
    quota: value.quota && typeof value.quota === "object" ? value.quota : {},
  }
}

export function loadStats(file) {
  if (!existsSync(file)) return emptyStats()
  const value = readJson(file)
  if (!value || value.version !== STATS_VERSION) {
    try {
      const backup = `${file}.bak`
      if (!existsSync(backup)) writeFileSync(backup, readFileSync(file), { mode: 0o600 })
    } catch {}
    return emptyStats()
  }
  return normalizeStats(value)
}

export function parseUsageLine(line) {
  let row
  try {
    row = JSON.parse(line)
  } catch {
    return null
  }
  if (!row || row.provider !== "wps-lingxi") return null
  const at = typeof row.t === "string" ? row.t : ""
  const time = Date.parse(at)
  if (!Number.isFinite(time)) return null
  const number = value => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
  }
  return {
    at,
    t: time,
    day: billingDay(at),
    account: String(row.providerAccount || "unknown"),
    model: String(row.served || row.model || "unknown").replace(/^wps-lingxi\//, ""),
    in: number(row.in),
    out: number(row.out),
    cacheRead: number(row.cache_read),
    cacheWrite: number(row.cache_write),
    ms: number(row.ms),
    ttftMs: number(row.ttft_ms),
    status: Number(row.status) || 0,
    stop: String(row.stop || ""),
  }
}

export function tailJsonl(file, offset = 0, onLine = () => {}, options = {}) {
  const maxBytes = options.maxBytes || MAX_USAGE_BYTES
  let size
  try {
    size = statSync(file).size
  } catch {
    return { offset: 0, size: 0, missing: true, reset: false, truncated: false }
  }
  let start = Number.isFinite(offset) && offset > 0 ? offset : 0
  let reset = false
  if (size < start) {
    start = 0
    reset = true
  }
  let truncated = false
  if (start === 0 && size > maxBytes) {
    start = size - maxBytes
    truncated = true
  }
  const fd = openSync(file, "r")
  let lineStart = start
  let pos = start
  let carry = Buffer.alloc(0)
  const chunk = Buffer.allocUnsafe(4 * 1024 * 1024)
  try {
    if (truncated) {
      // Drop the first partial line after the cut.
      let first = true
      while (pos < size) {
        const n = readSync(fd, chunk, 0, chunk.length, pos)
        if (n <= 0) break
        const index = chunk.subarray(0, n).indexOf(10)
        if (index >= 0) {
          start = pos + index + 1
          pos = start
          lineStart = start
          break
        }
        pos += n
      }
      if (pos >= size) return { offset: start, size, missing: false, reset, truncated }
    }
    while (pos < size) {
      const n = readSync(fd, chunk, 0, chunk.length, pos)
      if (n <= 0) break
      const buffer = Buffer.concat([carry, chunk.subarray(0, n)])
      const base = pos - carry.length
      let index
      let cursor = 0
      while ((index = buffer.indexOf(10, cursor)) >= 0) {
        const line = buffer.subarray(cursor, index).toString("utf8").replace(/\r$/, "")
        if (line.trim()) {
          try {
            onLine(line)
          } catch {}
        }
        lineStart = base + index + 1
        cursor = index + 1
      }
      carry = buffer.subarray(cursor)
      pos += n
    }
  } finally {
    closeSync(fd)
  }
  return { offset: lineStart, size, missing: false, reset, truncated }
}

export function recordRequest(stats, row) {
  if (!row || !row.day) return false
  const today = billingDay()
  const cutoff = addDays(today, -RETENTION_DAYS)
  if (row.day < cutoff) return false
  const day = stats.usage.days[row.day] || (stats.usage.days[row.day] = emptyDay(row.day))
  day.requests++
  if (row.status >= 200 && row.status < 300) day.ok++
  else day.failed++
  day.in += row.in
  day.out += row.out
  day.cacheRead += row.cacheRead
  day.cacheWrite += row.cacheWrite
  day.ms += row.ms
  day.ttftMs += row.ttftMs
  if (row.ttftMs > 0) day.ttftCount++
  day.models[row.model] = (day.models[row.model] || 0) + 1

  const account = day.accounts[row.account] || (day.accounts[row.account] = {
    requests: 0, in: 0, out: 0, cacheRead: 0, ms: 0, ttftMs: 0, ttftCount: 0, models: {},
  })
  account.requests++
  account.in += row.in
  account.out += row.out
  account.cacheRead += row.cacheRead
  account.ms += row.ms
  account.ttftMs += row.ttftMs
  if (row.ttftMs > 0) account.ttftCount++
  account.models[row.model] = (account.models[row.model] || 0) + 1

  const model = stats.usage.models[row.model] || (stats.usage.models[row.model] = emptyModel())
  const modelDay = model.days[row.day] || (model.days[row.day] = {
    requests: 0, in: 0, out: 0, cacheRead: 0, ms: 0, ttftMs: 0, ttftCount: 0,
  })
  modelDay.requests++
  modelDay.in += row.in
  modelDay.out += row.out
  modelDay.cacheRead += row.cacheRead
  modelDay.ms += row.ms
  modelDay.ttftMs += row.ttftMs
  if (row.ttftMs > 0) modelDay.ttftCount++

  stats.usage.recent.unshift({
    at: row.at, account: row.account, model: row.model,
    in: row.in, out: row.out, cacheRead: row.cacheRead,
    ms: row.ms, ttftMs: row.ttftMs, status: row.status,
  })
  if (stats.usage.recent.length > RECENT_LIMIT) stats.usage.recent.length = RECENT_LIMIT
  stats.usage.lastT = row.at
  if (!day.lastAt || Date.parse(row.at) >= Date.parse(day.lastAt)) day.lastAt = row.at
  return true
}

export function batchId(batch) {
  return createHash("sha1").update([
    batch?.sku_key || "grant",
    batch?.effect_time || "",
    batch?.expire_time || "",
    Number(batch?.value) || 0,
  ].join("|")).digest("hex").slice(0, 16)
}

export function observeBatches(stats, accountId, batches, at) {
  const seen = stats.batches[accountId] || (stats.batches[accountId] = {})
  const today = billingDay(at)
  for (const batch of Array.isArray(batches) ? batches : []) {
    const id = batchId(batch)
    const consumed = Number(batch.consumed) || 0
    const value = Number(batch.value) || 0
    const effectAt = String(batch.effect_time || at)
    const effectDay = billingDay(effectAt)
    const previous = seen[id]
    if (!previous) {
      seen[id] = {
        consumed, value, effectAt, effectDay,
        expireAt: String(batch.expire_time || ""), lastSeen: at,
      }
      if (effectDay && effectDay <= today) {
        stats.grants[effectDay] ||= {}
        stats.grants[effectDay][accountId] = (stats.grants[effectDay][accountId] || 0) + value
      }
    } else {
      previous.consumed = Math.max(previous.consumed, consumed)
      previous.lastSeen = at
    }
  }
}

export function lifetimeConsumed(stats, accountId) {
  let total = 0
  for (const item of Object.values(stats.batches[accountId] || {})) {
    const consumed = Number(item?.consumed)
    if (Number.isFinite(consumed) && consumed > 0) total += consumed
  }
  return Math.max(total, Number(stats.lifetimeFloor[accountId]) || 0)
}

export function observeConsumption(stats, accountId, at, consumed) {
  if (!Number.isFinite(consumed) || consumed < 0) return
  const day = billingDay(at)
  const start = dayStartMs(day)
  if (!Number.isFinite(start)) return
  const days = stats.consumed[accountId] || (stats.consumed[accountId] = {})
  const previousDay = days[addDays(day, -1)]
  let record = days[day]
  const first = !record
  if (first) {
    record = days[day] = {
      day, firstAt: at, first: consumed, lastAt: at, last: consumed,
      total: null, samples: 1, complete: false,
    }
  } else {
    if (consumed >= record.last) {
      if (record.total == null) record.total = 0
      record.total += consumed - record.last
    } else {
      // A cycle reset or a batch correction: start a new segment without
      // counting the drop as consumption.
      if (record.total == null) record.total = 0
    }
    record.samples++
    record.last = consumed
    record.lastAt = at
  }
  if (record.samples >= 2 && record.total == null) record.total = 0
  if (!record.complete) {
    const firstMs = Date.parse(record.firstAt)
    if (Number.isFinite(firstMs) && firstMs - start <= MIDNIGHT_TOLERANCE_MS) record.complete = true
  }
  if (!record.complete && previousDay && first) {
    const previousMs = Date.parse(previousDay.lastAt)
    if (Number.isFinite(previousMs) && start >= previousMs && start - previousMs <= MIDNIGHT_TOLERANCE_MS) {
      if (consumed >= previousDay.last) {
        record.total = (record.total || 0) + (consumed - previousDay.last)
        record.complete = true
      }
    }
  }
}

export function consumedForDay(records, day) {
  const record = records?.[day]
  if (!record) return { value: null, complete: false, observedFrom: "" }
  return {
    value: record.total == null ? null : round1(record.total),
    complete: record.complete === true,
    observedFrom: record.firstAt || "",
  }
}

export function quotaSummary(quota) {
  const windows = Array.isArray(quota?.windows) ? quota.windows : []
  const main = windows.find(item => item?.name === "智点" && Number.isFinite(Number(item.limit)))
  const limit = main ? Number(main.limit) : null
  const consumed = main && main.amount != null ? Number(main.amount) : null
  let balance = main && main.remaining != null ? Number(main.remaining) : null
  if (!Number.isFinite(balance)) balance = parseCredits(quota?.balance)
  if (!Number.isFinite(balance) && Number.isFinite(limit) && Number.isFinite(consumed)) {
    balance = Math.max(0, limit - consumed)
  }
  const expiring = windows.filter(item => item?.name === "临时积分").flatMap(item => {
    const display = String(item?.display || "")
    const match = /([\d,]+)\s*智点\s*·\s*(\d{2})-(\d{2})\s*到期/.exec(display)
    if (!match) return []
    return [{
      balance: Number(match[1].replace(/,/g, "")),
      label: `${match[2]}-${match[3]}`,
      expires: `${match[2]}-${match[3]}`,
    }]
  })
  return {
    balance: Number.isFinite(balance) ? balance : null,
    total: Number.isFinite(limit) ? limit : null,
    consumed: Number.isFinite(consumed) ? consumed : null,
    expiring,
    readAt: quota?.readAt || quota?.at || "",
  }
}

function parseExpiring(quota) {
  return quotaSummary(quota).expiring
}

export function ingestQuotas(stats, quotas, quotaHistory = {}, now = new Date()) {
  const at = now.toISOString()
  for (const [key, value] of Object.entries(quotas && typeof quotas === "object" ? quotas : {})) {
    if (!key.startsWith("wps-lingxi/")) continue
    const accountId = key.slice("wps-lingxi/".length)
    const quota = value?.quota || value
    const summary = quotaSummary(quota)
    const readAt = value?.at || quota?.readAt || at
    const saved = stats.quota[accountId]
    if (!saved || Date.parse(readAt) >= Date.parse(saved.at || 0)) {
      stats.quota[accountId] = {
        at: readAt,
        name: String(quota?.user || saved?.name || ""),
        balance: summary.balance,
        total: summary.total,
        consumed: summary.consumed,
        expiring: summary.expiring,
        windows: Array.isArray(quota?.windows) ? quota.windows : [],
      }
    }
    if (summary.consumed != null) {
      const lifetime = Math.max(lifetimeConsumed(stats, accountId), summary.consumed)
      stats.lifetimeFloor[accountId] = lifetime
      observeConsumption(stats, accountId, readAt, lifetime)
    }
  }
}

function authKeyMap(providerAccounts) {
  const map = new Map()
  for (const account of Array.isArray(providerAccounts) ? providerAccounts : []) {
    if (account?.key && account?.accountId) map.set(account.key, account.accountId)
  }
  return map
}

export function ingestCheckins(stats, checkins, providerAccounts, quotas = {}) {
  const map = authKeyMap(providerAccounts)
  const known = Object.keys(quotas)
    .filter(key => key.startsWith("wps-lingxi/"))
    .map(key => key.slice("wps-lingxi/".length))
  stats.checkinMeta ||= {}
  for (const [key, value] of Object.entries(checkins && typeof checkins === "object" ? checkins : {})) {
    if (!key.startsWith("wps-lingxi|")) continue
    if (!value || typeof value !== "object") continue
    const authKey = key.slice("wps-lingxi|".length)
    const accountId = map.get(authKey)
      || (authKey.startsWith("wps-") ? authKey : null)
      || (known.length === 1 ? known[0] : null)
    if (!accountId) continue
    const day = typeof value.day === "string" ? value.day : ""
    const credit = Number(value.credit)
    if (day && Number.isFinite(credit) && credit > 0) {
      stats.checkinGains[day] ||= {}
      stats.checkinGains[day][accountId] = Math.max(stats.checkinGains[day][accountId] || 0, credit)
    }
    stats.checkinMeta[accountId] = {
      day,
      at: String(value.at || value.claimed || ""),
      credit: Number.isFinite(credit) ? credit : null,
      streak: Number(value.streak) || null,
      outcome: String(value.outcome || ""),
    }
  }
}

export function ingestUsage(stats, file) {
  const result = tailJsonl(file, stats.offset, line => {
    const row = parseUsageLine(line)
    if (row) recordRequest(stats, row)
  })
  if (result.reset) {
    stats.usage = { days: {}, models: {}, recent: [], lastT: "" }
  }
  if (result.missing) {
    stats.offset = 0
    return result
  }
  stats.offset = result.offset
  if (result.truncated) stats.usageTruncated = true
  return result
}

export function pruneStats(stats, now = new Date()) {
  const today = billingDay(now)
  const cutoff = addDays(today, -RETENTION_DAYS)
  for (const day of Object.keys(stats.usage.days)) {
    if (day < cutoff) delete stats.usage.days[day]
  }
  for (const [id, model] of Object.entries(stats.usage.models)) {
    for (const day of Object.keys(model.days || {})) {
      if (day < cutoff) delete model.days[day]
    }
    if (!Object.keys(model.days || {}).length) delete stats.usage.models[id]
  }
  stats.usage.recent = stats.usage.recent.slice(0, RECENT_LIMIT)
  const consumedCutoff = addDays(today, -CONSUMED_RETENTION_DAYS)
  for (const records of Object.values(stats.consumed)) {
    for (const day of Object.keys(records)) {
      if (day < consumedCutoff) delete records[day]
    }
  }
  for (const map of [stats.grants, stats.checkinGains]) {
    for (const day of Object.keys(map)) {
      if (day < consumedCutoff) delete map[day]
    }
  }
  const batchCutoff = Date.now() - BATCH_RETENTION_DAYS * DAY_MS
  for (const [accountId, batches] of Object.entries(stats.batches)) {
    for (const [id, batch] of Object.entries(batches)) {
      const seen = Date.parse(batch.lastSeen || "")
      if (!Number.isFinite(seen) || seen < batchCutoff) delete batches[id]
    }
    if (!Object.keys(batches).length) delete stats.batches[accountId]
  }
}

function gainFor(stats, accountId, day) {
  const granted = Number(stats.grants?.[day]?.[accountId]) || 0
  const checked = Number(stats.checkinGains?.[day]?.[accountId]) || 0
  return Math.max(granted, checked)
}

function hasGain(stats, accountId, day) {
  return Boolean(stats.grants?.[day]?.[accountId] || stats.checkinGains?.[day]?.[accountId])
}

function modelCatalogEntry(models, id) {
  const item = models?.[id]
  return {
    id,
    name: item?.name || id,
    rate: Number.isFinite(Number(item?.rate)) ? Number(item.rate) : null,
  }
}

function accountName(accountId, quota, accountNames = {}) {
  const custom = String(accountNames?.[accountId] || "").trim()
  if (custom) return custom
  const name = String(quota?.name || "").trim()
  if (name && !/^WPS_\d+$/i.test(name)) return name
  return `灵犀账号 ···${accountTail(accountId)}`
}

function balanceHistoryFor(quotaHistory, accountId, quota, today) {
  const history = quotaHistory?.[`wps-lingxi|${accountId}`]?.["智点"]
  const historyByDay = new Map()
  if (Array.isArray(history)) {
    for (const sample of history) {
      const day = billingDay(sample?.at)
      const limit = Number(sample?.limit) || Number(quota?.total) || 0
      const balance = (Number(sample?.left) / 100) * limit
      if (day && Number.isFinite(balance)) historyByDay.set(day, Math.round(balance))
    }
  }
  return dayList(today, 7).map(day => historyByDay.has(day) ? historyByDay.get(day) : null)
}

export function buildSnapshot({
  stats, quotas = {}, checkins = {}, providerAccounts = [], models = {},
  quotaHistory = {}, accountNames = {}, version = "dev", now = new Date(), service = null, refresh = null,
}) {
  const today = billingDay(now)
  const daysWindow = dayList(today, 30)
  const ids = new Set()
  for (const key of Object.keys(quotas || {})) {
    if (key.startsWith("wps-lingxi/")) ids.add(key.slice("wps-lingxi/".length))
  }
  for (const accountId of Object.keys(stats.quota || {})) ids.add(accountId)
  for (const accountId of Object.keys(stats.consumed || {})) ids.add(accountId)
  for (const accountId of Object.keys(stats.batches || {})) ids.add(accountId)
  for (const day of Object.values(stats.usage.days || {})) {
    for (const accountId of Object.keys(day.accounts || {})) ids.add(accountId)
  }
  for (const day of Object.values(stats.grants || {})) {
    for (const accountId of Object.keys(day || {})) ids.add(accountId)
  }
  for (const day of Object.values(stats.checkinGains || {})) {
    for (const accountId of Object.keys(day || {})) ids.add(accountId)
  }

  const quotasByAccount = new Map()
  for (const [key, value] of Object.entries(quotas || {})) {
    if (!key.startsWith("wps-lingxi/")) continue
    const accountId = key.slice("wps-lingxi/".length)
    quotasByAccount.set(accountId, { quota: value?.quota || value, at: value?.at || "" })
  }

  const accountRows = []
  for (const accountId of ids) {
    const raw = quotasByAccount.get(accountId)
    const summary = raw ? quotaSummary(raw.quota) : { balance: null, total: null, consumed: null, expiring: [], readAt: "" }
    const saved = stats.quota?.[accountId]
    const savedAt = Date.parse(saved?.at || 0)
    const rawAt = Date.parse(raw?.at || 0)
    const preferSaved = saved && (!raw || savedAt >= rawAt)
    const quota = {
      at: preferSaved ? saved.at : (raw?.at || saved?.at || ""),
      name: raw?.quota?.user || saved?.name || "",
      balance: preferSaved ? (finite(saved.balance) ?? summary.balance) : (summary.balance ?? finite(saved?.balance)),
      total: preferSaved ? (finite(saved.total) ?? summary.total) : (summary.total ?? finite(saved?.total)),
      consumed: preferSaved ? (finite(saved.consumed) ?? summary.consumed) : (summary.consumed ?? finite(saved?.consumed)),
      expiring: (preferSaved ? saved.expiring : summary.expiring) || [],
    }
    const key = accountKey(accountId)
    const name = accountName(accountId, quota, accountNames)
    const lifetime = Math.max(
      lifetimeConsumed(stats, accountId),
      Number(quota.consumed) || 0,
    )
    const todayRecord = consumedForDay(stats.consumed[accountId], today)
    const todayUsage = stats.usage.days?.[today]?.accounts?.[accountId] || {}
    const weekDays = dayList(today, 7)
    const week = { consumed: 0, gained: 0, requests: 0, tokens: 0, consumedAny: false, consumedComplete: true }
    const monthModels = new Map()
    let lastAt = stats.quota?.[accountId]?.at || ""
    for (const day of daysWindow) {
      const usage = stats.usage.days?.[day]?.accounts?.[accountId]
      const consumed = consumedForDay(stats.consumed[accountId], day)
      const gained = gainFor(stats, accountId, day)
      if (weekDays.includes(day)) {
        if (consumed.value != null) {
          week.consumed += consumed.value
          week.consumedAny = true
          if (!consumed.complete) week.consumedComplete = false
        }
        week.gained += gained
        week.requests += usage?.requests || 0
        week.tokens += (usage?.in || 0) + (usage?.cacheRead || 0) + (usage?.out || 0)
      }
      for (const [model, count] of Object.entries(usage?.models || {})) {
        monthModels.set(model, (monthModels.get(model) || 0) + count)
      }
      if (usage) {
        const at = stats.usage.days?.[day]?.lastAt || ""
        if (at && (!lastAt || Date.parse(at) >= Date.parse(lastAt))) lastAt = at
      }
    }
    const accountModels = [...monthModels.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id, requests]) => ({ ...modelCatalogEntry(models, id), requests }))
    accountRows.push({
      key,
      name,
      nameSuffix: accountTail(accountId),
      balance: finite(quota.balance),
      total: finite(quota.total),
      consumedLifetime: round1(lifetime),
      usedPct: finite(quota.total) && finite(quota.total) > 0
        ? Math.max(0, Math.min(1, lifetime / Number(quota.total)))
        : null,
      today: {
        consumed: todayRecord.value,
        consumedComplete: todayRecord.complete,
        observedFrom: todayRecord.observedFrom,
        requests: todayUsage.requests || 0,
        tokens: (todayUsage.in || 0) + (todayUsage.cacheRead || 0) + (todayUsage.out || 0),
        gained: gainFor(stats, accountId, today),
      },
      week: {
        consumed: week.consumedAny ? round1(week.consumed) : null,
        consumedComplete: week.consumedAny ? week.consumedComplete : false,
        gained: round1(week.gained),
        requests: week.requests,
        tokens: week.tokens,
      },
      checkin: stats.checkinMeta?.[accountId] || null,
      expiring: quota.expiring || [],
      balanceHistory: balanceHistoryFor(quotaHistory, accountId, quota, today),
      lastAt: lastAt || quota.at || "",
      requests30d: daysWindow.reduce((sum, day) => sum + (stats.usage.days?.[day]?.accounts?.[accountId]?.requests || 0), 0),
      models: accountModels,
    })
  }
  accountRows.sort((a, b) => (b.balance || 0) - (a.balance || 0) || b.today.requests - a.today.requests)

  const days = daysWindow.map(day => {
    const usage = stats.usage.days?.[day] || emptyDay(day)
    const accounts = {}
    let consumed = 0
    let consumedAny = false
    let consumedComplete = true
    let consumedPartial = false
    let gained = 0
    let gainedAny = false
    for (const accountId of ids) {
      const record = consumedForDay(stats.consumed[accountId], day)
      const accountUsage = usage.accounts?.[accountId] || {}
      accounts[accountKey(accountId)] = {
        requests: accountUsage.requests || 0,
        consumed: record.value,
        gained: gainFor(stats, accountId, day),
        in: accountUsage.in || 0,
        out: accountUsage.out || 0,
        cacheRead: accountUsage.cacheRead || 0,
        ms: accountUsage.ms || 0,
        ttftMs: accountUsage.ttftMs || 0,
        ttftCount: accountUsage.ttftCount || 0,
        tokens: (accountUsage.in || 0) + (accountUsage.cacheRead || 0) + (accountUsage.out || 0),
      }
      if (record.value != null) {
        consumed += record.value
        consumedAny = true
        if (!record.complete) consumedComplete = false
      } else {
        consumedPartial = true
      }
      if (hasGain(stats, accountId, day)) {
        gained += gainFor(stats, accountId, day)
        gainedAny = true
      }
    }
    return {
      day,
      label: day.slice(5),
      weekday: weekdayOf(day),
      requests: usage.requests || 0,
      ok: usage.ok || 0,
      failed: usage.failed || 0,
      in: usage.in || 0,
      out: usage.out || 0,
      cacheRead: usage.cacheRead || 0,
      ms: usage.ms || 0,
      ttftMs: usage.ttftMs || 0,
      ttftCount: usage.ttftCount || 0,
      tokens: (usage.in || 0) + (usage.cacheRead || 0) + (usage.out || 0),
      consumed: consumedAny ? round1(consumed) : null,
      consumedComplete: consumedAny ? (consumedComplete && !consumedPartial) : false,
      gained: gainedAny ? round1(gained) : null,
      accounts,
    }
  })

  const modelRows = []
  for (const [id, model] of Object.entries(stats.usage.models || {})) {
    let requests = 0, input = 0, output = 0, cacheRead = 0, ms = 0, ttftMs = 0, ttftCount = 0
    const accountSet = new Set()
    for (const day of daysWindow) {
      const value = model.days?.[day]
      if (!value) continue
      requests += value.requests || 0
      input += value.in || 0
      output += value.out || 0
      cacheRead += value.cacheRead || 0
      ms += value.ms || 0
      ttftMs += value.ttftMs || 0
      ttftCount += value.ttftCount || 0
      for (const accountId of Object.keys(stats.usage.days?.[day]?.accounts || {})) {
        if (stats.usage.days[day].accounts[accountId]?.models?.[id]) accountSet.add(accountId)
      }
    }
    if (!requests) continue
    modelRows.push({
      ...modelCatalogEntry(models, id),
      requests,
      in: input,
      out: output,
      cacheRead,
      tokens: input + cacheRead + output,
      avgMs: requests ? Math.round(ms / requests) : 0,
      avgTtftMs: ttftCount ? Math.round(ttftMs / ttftCount) : 0,
      accounts: accountSet.size,
    })
  }
  modelRows.sort((a, b) => b.requests - a.requests)

  const recent = (stats.usage.recent || []).map(row => ({
    at: row.at,
    account: accountKey(row.account),
    model: row.model,
    in: row.in,
    out: row.out,
    cacheRead: row.cacheRead,
    ms: row.ms,
    ttftMs: row.ttftMs,
    status: row.status,
  }))

  const weekSlice = days.slice(-7)
  const sum = (key) => weekSlice.reduce((total, day) => total + (Number(day[key]) || 0), 0)
  const input7 = sum("in")
  const cache7 = sum("cacheRead")
  const balanceRows = accountRows.filter(row => row.balance != null)
  const todayRow = days[days.length - 1]
  const knownBalances = balanceRows.length
  const consumedToday = todayRow?.consumed ?? null
  const gainedToday = todayRow?.gained ?? 0
  const lastRequestAt = stats.usage.lastT || ""
  const lastQuotaAt = accountRows.reduce((latest, row) => {
    if (!row.lastAt) return latest
    return !latest || Date.parse(row.lastAt) > Date.parse(latest) ? row.lastAt : latest
  }, "")

  return {
    version,
    generated: now.toISOString(),
    timezone: BILLING_TZ,
    today,
    service: service || null,
    refresh: refresh || null,
    usageTruncated: Boolean(stats.usageTruncated),
    totals: {
      accounts: accountRows.length,
      knownBalances,
      balance: knownBalances ? Math.round(balanceRows.reduce((sum, row) => sum + row.balance, 0)) : null,
      total: knownBalances ? Math.round(balanceRows.reduce((sum, row) => sum + (row.total || 0), 0)) : null,
      consumedToday,
      consumedTodayComplete: todayRow?.consumedComplete || false,
      observedFrom: accountRows.reduce((latest, row) => {
        const at = row.today.observedFrom
        return at && (!latest || Date.parse(at) > Date.parse(latest)) ? at : latest
      }, ""),
      gainedToday: round1(gainedToday),
      requestsToday: todayRow?.requests || 0,
      requests7d: sum("requests"),
      tokens7d: sum("tokens"),
      cacheHit7d: (input7 + cache7) > 0 ? cache7 / (input7 + cache7) : null,
      lastRequestAt,
      lastQuotaAt,
    },
    accounts: accountRows,
    days,
    models: modelRows,
    recent,
    notes: [
      "智点消耗按上游已用额度的批次快照差分统计，从本版本安装后开始累积。",
      "请求数、Token 与耗时来自 Magpie 的本地请求记录，可回填最近 30 天。",
      "余额来自 Magpie 的额度缓存；打开面板时会按需刷新。",
    ],
  }
}

export function buildSnapshotFromFiles({ magpieDir, version = "dev", models = {}, now = new Date() }) {
  const stats = emptyStats()
  const quotas = readJson(join(magpieDir, "quotas.json"), {}) || {}
  const checkins = readJson(join(magpieDir, "plugin-checkin.json"), {}) || {}
  const providerFile = readJson(join(magpieDir, "plugin-providers.json"), []) || []
  const history = readJson(join(magpieDir, "quota-history.json"), {}) || {}
  const provider = Array.isArray(providerFile) ? providerFile.find(item => item?.id === "wps-lingxi") : null
  const providerAccounts = provider?.accounts || []
  const providersFile = readJson(join(magpieDir, "providers.json"), {}) || {}
  const providerEntry = Array.isArray(providersFile.providers)
    ? providersFile.providers.find(item => item?.id === "wps-lingxi")
    : null
  const accountNames = providerEntry?.accountNames && typeof providerEntry.accountNames === "object"
    ? providerEntry.accountNames
    : {}
  ingestQuotas(stats, quotas, history, now)
  ingestCheckins(stats, checkins, providerAccounts, quotas)
  ingestUsage(stats, join(magpieDir, "usage.jsonl"))
  pruneStats(stats, now)
  return buildSnapshot({ stats, quotas, checkins, providerAccounts, models, quotaHistory: history, accountNames, version, now })
}

export function pageBuild(dir, skip = "data.js") {
  let names = []
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter(item => item.isFile() && item.name !== skip && !item.name.endsWith(".tmp"))
      .map(item => item.name)
      .sort()
  } catch {
    return "missing"
  }
  const hash = createHash("sha1")
  for (const name of names) {
    hash.update(name)
    try {
      hash.update(readFileSync(join(dir, name)))
    } catch {}
  }
  return hash.digest("hex").slice(0, 12)
}

export function writeSnapshot(pageDir, snapshot) {
  if (!pageDir) return ""
  const build = pageBuild(pageDir)
  const view = { ...snapshot, build }
  mkdirSync(pageDir, { recursive: true, mode: 0o700 })
  const file = join(pageDir, "data.js")
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(
    temporary,
    `/* WPS 灵犀用量：由插件生成，不含登录凭据 */\nglobalThis.WPSLINGXI_STATS = ${JSON.stringify(view)};\n`,
    { mode: 0o600 },
  )
  renameSync(temporary, file)
  return build
}

class StatsCollector {
  constructor(config) {
    this.input = config.input || {}
    this.options = config.options || {}
    this.pageDir = config.pageDir
    this.version = config.version || "dev"
    this.models = config.models || {}
    this.refreshBalances = config.refreshBalances
    this.log = config.log || console.warn
    this.magpieDir = resolveMagpieDir(this.input)
    this.dataDir = resolveStatsDir(this.input)
    this.statsFile = join(this.dataDir, "stats.json")
    this.stats = loadStats(this.statsFile)
    this.quotas = {}
    this.checkins = {}
    this.providerAccounts = []
    this.history = {}
    this.accountNames = {}
    this.service = null
    this.refreshReceipt = null
    this.queue = []
    this.ready = false
    this.busy = false
    this.pending = null
    this.publishTimer = null
    this.activeRefresh = null
    this.lastRefreshAt = 0
    this.startedAt = Date.now()
    this.warned = new Set()
  }

  warnOnce(key, error) {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.log(`[wps-lingxi stats] ${key}: ${error?.message || error}`)
  }

  async init() {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
    try {
      this.service = await startPanelServer({
        port: Number(this.options.panelPort) || 3441,
        version: this.version,
        getSnapshot: () => this.snapshot({ includeService: false }),
        refresh: () => this.refreshNow("panel"),
        log: this.log,
      })
    } catch (error) {
      this.warnOnce("panel server", error)
      this.service = null
    }
    this.refreshHost()
    this.ready = true
    for (const item of this.queue.splice(0)) {
      if (item.type === "usage") this.recordUsage(item.accountId, item.sample, true)
      else if (item.type === "gain") this.recordGain(item.accountId, item.outcome, true)
    }
    this.publish()
    this.timer = setInterval(() => {
      this.refreshHost()
      this.publish()
    }, PANEL_TICK_MS)
    this.timer.unref?.()
    this.handlePanelRequest()
  }

  handlePanelRequest() {
    const request = this.options?.panelRefresh
    if (!request || typeof request.id !== "string" || !request.id) return
    const at = Date.parse(request.at || "")
    if (!Number.isFinite(at) || Date.now() - at > PANEL_REQUEST_TTL_MS) return
    if (request.id === this.stats.lastPanelRequestId) return
    const last = Date.parse(this.stats.lastPanelRefreshAt || "")
    if (Number.isFinite(last) && Date.now() - last < PANEL_REFRESH_MIN_GAP_MS) return
    this.stats.lastPanelRequestId = request.id
    this.stats.lastPanelRefreshAt = new Date().toISOString()
    this.refreshNow(request.id).catch(error => this.warnOnce("panel refresh", error))
  }

  refreshHost() {
    this.readAccountNames()
    this.quotas = readJson(join(this.magpieDir, "quotas.json"), {}) || {}
    this.checkins = readJson(join(this.magpieDir, "plugin-checkin.json"), {}) || {}
    this.history = readJson(join(this.magpieDir, "quota-history.json"), {}) || {}
    const providerFile = readJson(join(this.magpieDir, "plugin-providers.json"), []) || []
    const provider = Array.isArray(providerFile) ? providerFile.find(item => item?.id === "wps-lingxi") : null
    this.providerAccounts = provider?.accounts || []
    try {
      ingestQuotas(this.stats, this.quotas, this.history)
      ingestCheckins(this.stats, this.checkins, this.providerAccounts, this.quotas)
      ingestUsage(this.stats, join(this.magpieDir, "usage.jsonl"))
      pruneStats(this.stats)
    } catch (error) {
      this.warnOnce("read host files", error)
    }
  }

  readAccountNames() {
    const file = readJson(join(this.magpieDir, "providers.json"), {}) || {}
    const provider = Array.isArray(file.providers)
      ? file.providers.find(item => item?.id === "wps-lingxi")
      : null
    const names = provider?.accountNames
    this.accountNames = names && typeof names === "object" && !Array.isArray(names) ? names : {}
    return this.accountNames
  }

  recordUsage(accountId, sample = {}, fromQueue = false) {
    if (!accountId) return
    if (!this.ready && !fromQueue) {
      this.queue.push({ type: "usage", accountId, sample })
      return
    }
    try {
      const at = sample.at || new Date().toISOString()
      const balance = finite(sample.balance)
      const total = finite(sample.total)
      const consumed = finite(sample.consumed)
      const previous = this.stats.quota[accountId] || {}
      this.stats.quota[accountId] = {
        at,
        name: sample.name || previous.name || "",
        balance,
        total,
        consumed,
        expiring: Array.isArray(sample.expiring) ? sample.expiring : previous.expiring || [],
        windows: Array.isArray(sample.windows) ? sample.windows : previous.windows || [],
      }
      observeBatches(this.stats, accountId, sample.batches, at)
      const batchTotal = lifetimeConsumed(this.stats, accountId)
      const lifetime = Math.max(batchTotal, Number(consumed) || 0)
      if (Number.isFinite(lifetime)) this.stats.lifetimeFloor[accountId] = lifetime
      if (Number.isFinite(lifetime)) observeConsumption(this.stats, accountId, at, lifetime)
      writeJson(this.statsFile, this.stats)
      this.schedulePublish()
    } catch (error) {
      this.warnOnce("record usage", error)
    }
  }

  recordGain(accountId, outcome = {}, fromQueue = false) {
    if (!accountId) return
    if (!this.ready && !fromQueue) {
      this.queue.push({ type: "gain", accountId, outcome })
      return
    }
    try {
      const at = outcome.at || new Date().toISOString()
      const day = billingDay(at)
      const credit = Number(outcome.credit)
      if (day && Number.isFinite(credit) && credit > 0) {
        this.stats.checkinGains[day] ||= {}
        this.stats.checkinGains[day][accountId] = Math.max(this.stats.checkinGains[day][accountId] || 0, credit)
      }
      this.stats.checkinMeta ||= {}
      this.stats.checkinMeta[accountId] = {
        day,
        at,
        credit: Number.isFinite(credit) ? credit : null,
        streak: Number(outcome.streak) || null,
        outcome: String(outcome.outcome || ""),
      }
      writeJson(this.statsFile, this.stats)
      this.schedulePublish()
    } catch (error) {
      this.warnOnce("record gain", error)
    }
  }

  async refreshNow(requestId) {
    if (process.env.MAGPIE_LINGXI_NO_ACTIVE_REFRESH === "1") {
      return { ok: false, errors: [{ error: "主动刷新已关闭" }], snapshot: this.snapshot({ includeService: false }) }
    }
    if (typeof this.refreshBalances !== "function") {
      return { ok: false, errors: [{ error: "刷新未配置" }], snapshot: this.snapshot({ includeService: false }) }
    }
    const now = Date.now()
    if (now - this.lastRefreshAt < REFRESH_COOLDOWN_MS) {
      return { ok: true, errors: [], cached: true, snapshot: this.snapshot({ includeService: false }) }
    }
    if (this.activeRefresh) return this.activeRefresh
    this.lastRefreshAt = now
    this.activeRefresh = (async () => {
      let results = []
      try {
        results = await this.refreshBalances()
      } catch (error) {
        results = [{ error: "刷新失败" }]
      }
      const errors = []
      for (const result of Array.isArray(results) ? results : []) {
        if (!result || result.error) {
          errors.push({ account: result?.accountId ? accountTail(result.accountId) : "", error: String(result?.error || "失败") })
          continue
        }
        const data = result.data || {}
        const bonus = data.bonus_summary || {}
        const purchased = data.purchased_summary || {}
        const consumed = (Number(bonus.total_consumed) || 0) + (Number(purchased.total_consumed) || 0)
        const total = (Number(data.total_bonus) || 0) + (Number(data.total_purchased) || 0) + (Number(data.total_contract) || 0)
        const batches = [
          ...(Array.isArray(data.bonus_credits) ? data.bonus_credits : []),
          ...(Array.isArray(data.purchased_credits) ? data.purchased_credits : []),
        ]
        this.recordUsage(result.accountId, {
          at: result.at || new Date().toISOString(),
          balance: Number(data.total_balance) || 0,
          total,
          consumed,
          batches,
          expiring: [],
        }, true)
      }
      this.refreshReceipt = {
        id: typeof requestId === "string" ? requestId : "",
        at: new Date().toISOString(),
        ok: errors.length === 0,
        errors,
      }
      this.refreshHost()
      this.publish()
      writeJson(this.statsFile, this.stats)
      return { ok: errors.length === 0, errors, snapshot: this.snapshot({ includeService: false }) }
    })().finally(() => {
      this.activeRefresh = null
    })
    return this.activeRefresh
  }

  schedulePublish() {
    if (this.publishTimer) return
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null
      this.publish()
    }, 1000)
    this.publishTimer.unref?.()
  }

  setModels(models) {
    this.models = models || {}
    this.schedulePublish()
  }

  snapshot(options = {}) {
    this.readAccountNames()
    const snapshot = buildSnapshot({
      stats: this.stats,
      quotas: this.quotas,
      checkins: this.checkins,
      providerAccounts: this.providerAccounts,
      models: this.models,
      quotaHistory: this.history,
      accountNames: this.accountNames,
      version: this.version,
      now: new Date(),
      refresh: this.refreshReceipt,
      service: options.includeService === false ? null : this.service
        ? { url: this.service.url, token: this.service.token }
        : null,
    })
    return snapshot
  }

  publish() {
    if (!this.pageDir) return
    try {
      writeSnapshot(this.pageDir, this.snapshot({ includeService: true }))
      writeJson(this.statsFile, this.stats)
    } catch (error) {
      this.warnOnce("publish", error)
    }
  }
}

const collectors = new Map()

export function startStats(config = {}) {
  if (process.env.MAGPIE_LINGXI_NO_PANEL === "1") return noopApi()
  const pageDir = config.pageDir
  if (!pageDir || !existsSync(join(pageDir, "index.html"))) return noopApi()
  const dataDir = resolveStatsDir(config.input)
  const existing = collectors.get(dataDir)
  if (existing) {
    existing.options = config.options || existing.options
    existing.pageDir = pageDir
    existing.version = config.version || existing.version
    existing.models = config.models || existing.models
    existing.refreshBalances = config.refreshBalances || existing.refreshBalances
    return existing.api
  }
  const collector = new StatsCollector(config)
  const api = {
    recordUsage: (accountId, sample) => collector.recordUsage(accountId, sample),
    recordGain: (accountId, outcome) => collector.recordGain(accountId, outcome),
    setModels: models => collector.setModels(models),
    refresh: () => collector.refreshNow("manual"),
    snapshot: () => collector.snapshot({ includeService: false }),
  }
  collector.api = api
  collectors.set(dataDir, collector)
  setImmediate(() => collector.init().catch(error => collector.warnOnce("init", error)))
  return api
}

function noopApi() {
  return {
    recordUsage() {},
    recordGain() {},
    setModels() {},
    refresh: async () => ({ ok: false, errors: [{ error: "panel disabled" }], snapshot: null }),
    snapshot: () => null,
  }
}

export const _internal = {
  billingDay, addDays, dayList, parseUsageLine, tailJsonl, recordRequest,
  batchId, observeBatches, lifetimeConsumed, observeConsumption, consumedForDay,
  quotaSummary, ingestQuotas, ingestCheckins, ingestUsage, pruneStats,
  buildSnapshot, buildSnapshotFromFiles, pageBuild, writeSnapshot, loadStats,
  emptyStats, resolveMagpieDir, resolveStatsDir, accountKey, accountTail,
}
