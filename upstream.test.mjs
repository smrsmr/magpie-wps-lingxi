import { test } from 'node:test'
import assert from 'node:assert/strict'

const {
  extractSid,
  textOf,
  extractTurn,
  conversationKey,
  normalizeEffort,
} = await import('./lingxi-upstream.mjs')
const { resolveModel, agentEventToDelta, findAppServer } = await import('./lingxi-agent.mjs')

test('extractSid', async (t) => {
  await t.test('prefers an explicit wps_sid', () => {
    assert.equal(extractSid({ wps_sid: 'AAA' }), 'AAA')
  })
  await t.test('reads the cookie header', () => {
    assert.equal(extractSid({ cookie: 'wps_sid=BBB; other=1' }), 'BBB')
  })
  await t.test('falls back to access token', () => {
    assert.equal(extractSid({ access: 'CCC' }), 'CCC')
    assert.equal(extractSid({ access: 'wps_sid=DDD' }), 'DDD')
  })
  await t.test('returns empty when nothing is usable', () => {
    assert.equal(extractSid(null), '')
    assert.equal(extractSid({}), '')
  })
})

test('textOf', async (t) => {
  await t.test('plain string', () => {
    assert.equal(textOf({ content: 'hello' }), 'hello')
  })
  await t.test('multimodal parts', () => {
    const text = textOf({ content: [{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: 'x' } }, { type: 'text', text: 'b' }] })
    assert.equal(text, 'a\nb')
  })
  await t.test('tool results', () => {
    assert.equal(textOf({ content: [{ type: 'tool_result', content: 'done' }] }), 'done')
  })
  await t.test('null content', () => {
    assert.equal(textOf({ role: 'assistant' }), '')
  })
})

test('extractTurn', async (t) => {
  await t.test('single user message', () => {
    assert.equal(extractTurn([{ role: 'user', content: 'q1' }]), 'q1')
  })
  await t.test('only the messages after the last assistant turn', () => {
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
    ]
    assert.equal(extractTurn(messages), 'q2')
  })
  await t.test('tool results are carried into the next turn', () => {
    const messages = [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'tool', content: 'tool output' },
    ]
    assert.equal(extractTurn(messages), 'tool output')
  })
})

test('conversationKey', async (t) => {
  await t.test('stable for the same conversation', () => {
    const a = conversationKey([{ role: 'system', content: 's' }, { role: 'user', content: 'q' }])
    const b = conversationKey([{ role: 'system', content: 's' }, { role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }])
    assert.equal(a, b)
  })
  await t.test('different for different conversations', () => {
    const a = conversationKey([{ role: 'user', content: 'q1' }])
    const b = conversationKey([{ role: 'user', content: 'q2' }])
    assert.notEqual(a, b)
  })
})

test('normalizeEffort', async (t) => {
  await t.test('accepts named and numeric levels', () => {
    assert.equal(normalizeEffort('low'), 'low')
    assert.equal(normalizeEffort('HIGH'), 'high')
    assert.equal(normalizeEffort('max'), 'max')
    assert.equal(normalizeEffort('0'), 'low')
    assert.equal(normalizeEffort('1'), 'high')
    assert.equal(normalizeEffort('2'), 'max')
  })
  await t.test('rejects unknown levels', () => {
    assert.equal(normalizeEffort('unknown'), undefined)
    assert.equal(normalizeEffort('constructor'), undefined)
    assert.equal(normalizeEffort(''), undefined)
    assert.equal(normalizeEffort(null), undefined)
  })
})

test('resolveModel', async (t) => {
  await t.test('maps provider prefixed ids', () => {
    assert.deepEqual(resolveModel('wps-lingxi/deepseek-v4.1-flash'), { provider: 'lingxi', model_name: 'deepseek-v4.1-flash' })
  })
  await t.test('maps the plan aliases', () => {
    assert.deepEqual(resolveModel('plan_pro'), { provider: 'lingxi', model_name: 'pro' })
    assert.deepEqual(resolveModel('plan_max'), { provider: 'lingxi', model_name: 'max' })
  })
  await t.test('falls back to the default model', () => {
    assert.deepEqual(resolveModel('auto'), { provider: 'lingxi', model_name: 'deepseek-v4.1-flash' })
    assert.deepEqual(resolveModel(''), { provider: 'lingxi', model_name: 'deepseek-v4.1-flash' })
  })
  await t.test('keeps explicit provider/model pairs', () => {
    assert.deepEqual(resolveModel('openrouter/qwen3.8_max'), { provider: 'openrouter', model_name: 'qwen3.8_max' })
  })
})

test('agentEventToDelta', async (t) => {
  await t.test('maps the official component types', () => {
    assert.deepEqual(agentEventToDelta('component.content', { type: 'c_text', delta: 'hi' }), { content: 'hi' })
    assert.deepEqual(agentEventToDelta('component.content', { type: 'c_reasoning', delta: 'think' }), { reasoning_content: 'think' })
  })
  await t.test('ignores tool calls and other events', () => {
    assert.equal(agentEventToDelta('component.content', { type: 'c_tool_call', delta: 'x' }), null)
    assert.equal(agentEventToDelta('component.start', { type: 'c_text' }), null)
    assert.equal(agentEventToDelta('run.end', {}), null)
  })
})

test('findAppServer', async (t) => {
  await t.test('returns null or a real executable', () => {
    const found = findAppServer()
    if (found) assert.match(found.exe, /lingxi\.exe$/)
    else assert.equal(found, null)
  })
})
