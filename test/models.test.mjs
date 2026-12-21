// 实现级 TDD 测试（DS 自写自维护）：模型过滤/映射与 provider.models
// 数据全为合成占位值/公开模型名，无真实凭据。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AntdigitalAuthPlugin, _internal } from '../index.mjs'
import { J, F13, withFetch } from './helpers.mjs'

const hooks = await AntdigitalAuthPlugin({})
const KEY = 'SYNTHETIC_API_KEY_A1'

const CHAT_ROWS = [
  {
    id: 'deepseek-v4.1-flash-1214',
    display_name: 'DeepSeek-V4.1-Flash-1214',
    created_at: '2026-12-14T10:00:00Z',
    max_input_tokens: 1000000,
    max_tokens: 384000,
  },
  { id: 'glm-5.4', display_name: 'GLM-5.4', created_at: '2026-11-01T08:00:00Z' },
  { id: 'qwen3-vl-plus', display_name: 'Qwen3-VL-Plus' },
]

const NONCHAT_ROWS = [
  { id: 'text-embedding-v4', display_name: 'Text Embedding V4' },
  { id: 'qwen3-tts-flash', display_name: 'Qwen3 TTS' },
  { id: 'wan2.7-t2v', display_name: 'Wan T2V' },
  { id: 'agentar_video_pro', display_name: 'AgentAR Video' },
]

test('AC-17b: isNonChatModel 过滤表', () => {
  const yes = [
    'text-embedding-v4',
    'qwen3-rerank',
    'qwen3-tts-flash',
    'qwen3-asr-flash',
    'qwen-audio-3.1-tts-next',
    'qwen-image-2.0',
    'wan2.7-t2v',
    'wan2.6-t2i',
    'wan3.0-video',
    'agentar_video_pro',
    'happyhorse-1.1-r2v',
    'lingdt-decision-1.1-4b',
  ]
  const no = ['deepseek-v4.1-flash-1214', 'glm-5.4', 'qwen3-vl-plus', 'kimi-k3', 'qwen3.5-27b', 'lingsante-medguard-4b']
  for (const id of yes) assert.strictEqual(_internal.isNonChatModel(id), true, id + ' 应排除')
  for (const id of no) assert.strictEqual(_internal.isNonChatModel(id), false, id + ' 应保留')
  // 大小写不敏感
  assert.strictEqual(_internal.isNonChatModel('TEXT-EMBEDDING-V4'), true)
})

test('isVisionModel: -vl 分隔符与已知多模态系列启发式 + 公开目录 VISUAL_UNDERSTANDING', () => {
  const v = _internal.isVisionModel
  assert.strictEqual(v('qwen3-vl-plus'), true)
  assert.strictEqual(v('ling-3.0-flash-vl'), true)
  assert.strictEqual(v('ling-3.2-air'), true)
  assert.strictEqual(v('ling-3.2-flash'), true)
  assert.strictEqual(v('deepseek-v4.1-flash-1214'), true)
  assert.strictEqual(v('vl-model'), true)
  assert.strictEqual(v('model.vl'), true)
  assert.strictEqual(v('glm-5.4'), false)
  assert.strictEqual(v('glm-5.4', { typeList: ['TEXT_GENERATE', 'VISUAL_UNDERSTANDING'] }), true)
  assert.strictEqual(v('svlx'), false)
  assert.strictEqual(v(''), false)
})

test('AC-13: modelFromRow 行映射（完整形状）', () => {
  const m = _internal.modelFromRow({
    id: 'deepseek-v4.1-flash-1214',
    display_name: 'DeepSeek-V4.1-Flash-1214',
    created_at: '2026-12-14T10:00:00Z',
    max_input_tokens: 1000000,
    max_tokens: 384000,
  })
  assert.deepStrictEqual(m, {
    id: 'deepseek-v4.1-flash-1214',
    name: 'DeepSeek-V4.1-Flash-1214',
    api: {
      id: 'deepseek-v4.1-flash-1214',
      url: 'https://maas-api.antdigital.com/v1',
      npm: '@ai-sdk/openai-compatible',
    },
    status: 'active',
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 1000000, output: 384000 },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: '2026-12-14',
    variants: {},
  })
})

test('AC-13b: modelFromRow 缺省值（无 display_name/限额/时间）与 VL 能力', () => {
  const plain = _internal.modelFromRow({ id: 'x' })
  assert.strictEqual(plain.name, 'x')
  assert.strictEqual(plain.release_date, '')
  assert.deepStrictEqual(plain.limit, { context: 128000, output: 32000 })
  assert.strictEqual(plain.capabilities.attachment, false)
  assert.strictEqual(plain.capabilities.input.image, false)
  assert.strictEqual(plain.api.id, 'x')

  const vl = _internal.modelFromRow({ id: 'qwen3-vl-plus', display_name: 'Qwen3-VL-Plus' })
  assert.strictEqual(vl.capabilities.attachment, true)
  assert.strictEqual(vl.capabilities.input.image, true)
  assert.strictEqual(vl.capabilities.output.image, false)
  assert.strictEqual(vl.capabilities.reasoning, false)
  assert.strictEqual(vl.capabilities.toolcall, true)

  // 0/负限额回落默认值
  const zero = _internal.modelFromRow({ id: 'z', max_input_tokens: 0, max_tokens: -1 })
  assert.deepStrictEqual(zero.limit, { context: 128000, output: 32000 })
})

test('§9.2 modelsFromList 契约：过滤、缺省、容错、去重（先到先得）', () => {
  const r = _internal.modelsFromList({ data: [{ id: 'a', display_name: 'A' }, { id: 'b' }, { id: 'text-embedding-v4' }] })
  assert.deepStrictEqual(Object.keys(r).sort(), ['a', 'b'])
  assert.strictEqual(r.a.name, 'A')
  assert.strictEqual(r.b.name, 'b')
  assert.deepStrictEqual(r.b.limit, { context: 128000, output: 32000 })
  assert.deepStrictEqual(_internal.modelsFromList({}), {})
  assert.deepStrictEqual(_internal.modelsFromList(null), {})
  assert.deepStrictEqual(_internal.modelsFromList({ data: {} }), {})
  // 去重先到先得；无 id 行跳过
  const dup = _internal.modelsFromList({
    data: [{ id: 'a', display_name: 'First' }, { id: 'a', display_name: 'Second' }, {}, { id: '  ' }],
  })
  assert.deepStrictEqual(Object.keys(dup), ['a'])
  assert.strictEqual(dup.a.name, 'First')
})

test('AC-13: provider.models 过滤与行映射（请求断言）', async () => {
  await withFetch(
    [['/v1/models', () => J(200, { data: [...CHAT_ROWS, ...NONCHAT_ROWS], first_id: '', last_id: '', has_more: false })]],
    async (calls) => {
      const r = await hooks.provider.models({}, { auth: { key: KEY } })
      assert.deepStrictEqual(Object.keys(r).sort(), ['deepseek-v4.1-flash-1214', 'glm-5.4', 'qwen3-vl-plus'])
      assert.strictEqual(r['deepseek-v4.1-flash-1214'].name, 'DeepSeek-V4.1-Flash-1214')
      assert.deepStrictEqual(r['glm-5.4'].limit, { context: 128000, output: 32000 })
      assert.strictEqual(r['glm-5.4'].release_date, '2026-11-01')
      assert.strictEqual(r['qwen3-vl-plus'].capabilities.attachment, true)
      assert.strictEqual(r['qwen3-vl-plus'].capabilities.input.image, true)
      assert.strictEqual(r['qwen3-vl-plus'].release_date, '')
      const modelCalls = calls.filter((c) => c.url.includes('/v1/models'))
      assert.strictEqual(modelCalls.length, 1)
      assert.strictEqual(modelCalls[0].url, 'https://maas-api.antdigital.com/v1/models?limit=100')
      assert.strictEqual(modelCalls[0].headers.get('authorization'), 'Bearer ' + KEY)
      assert.strictEqual(modelCalls[0].headers.get('cookie'), null)
    },
  )
})

test('AC-14: 无 auth/无 key 不请求且保留原列表（同引用）', async () => {
  const sentinel = { legacy: 'keep' }
  await withFetch([['/', () => J(200, { data: [] })]], async (calls) => {
    const a = await hooks.provider.models({ models: sentinel }, {})
    assert.strictEqual(a, sentinel)
    const b = await hooks.provider.models({ models: sentinel }, { auth: {} })
    assert.strictEqual(b, sentinel)
    const c = await hooks.provider.models({ models: sentinel }, { auth: { key: '   ' } })
    assert.strictEqual(c, sentinel)
    assert.deepStrictEqual(await hooks.provider.models({}, {}), {})
    assert.strictEqual(calls.length, 0)
  })
})

test('AC-15: models 401/403 → reject 且 signIn expired、不回显 key', async () => {
  await withFetch([['/v1/models', () => J(401, { type: 'error', error: { message: 'Invalid API key' } })]], async () => {
    await assert.rejects(
      () => hooks.provider.models({}, { auth: { key: KEY } }),
      (e) => e && e.signIn === 'expired' && !String(e.message).includes(KEY),
    )
  })
  await withFetch([['/v1/models', () => J(403, F13)]], async () => {
    await assert.rejects(
      () => hooks.provider.models({}, { auth: { key: KEY } }),
      (e) => e && e.signIn === 'expired' && !String(e.message).includes(KEY),
    )
  })
})

test('AC-16: models 非鉴权失败 → 保留原列表并标记 fellBack', async () => {
  const sentinel = { legacy: 'keep' }
  const cases = [
    [['/v1/models', () => J(500, { error: 'x' })]],
    [['/v1/models', () => J(502, 'bad gateway')]],
    [['/v1/models', () => { throw new Error('net') }]],
    [['/v1/models', () => J(200, '<html>not json</html>')]],
    [['/v1/models', () => J(200, { data: { bad: true } })]],
    [['/v1/models', () => J(200, { data: null })]],
  ]
  for (const routes of cases) {
    await withFetch(routes, async () => {
      const r = await hooks.provider.models({ models: sentinel }, { auth: { key: KEY } })
      assert.strictEqual(r.legacy, 'keep')
      assert.strictEqual(r[_internal.FELL_BACK], true)
      assert.ok(typeof r[_internal.FELL_BACK_WHY] === 'string' && r[_internal.FELL_BACK_WHY].length > 0)
    })
  }
})

test('AC-17: 分页 after_id / 去重先到先得 / 循环游标保护 / 上限 10 页 / has_more 无 last_id 停止', async () => {
  let page = 0
  await withFetch(
    [
      [
        '/v1/models',
        () => {
          page++
          return page === 1
            ? J(200, { data: [{ id: 'a', display_name: 'A' }], has_more: true, last_id: 'X' })
            : J(200, { data: [{ id: 'b' }, { id: 'a', display_name: 'A-dup' }], has_more: false })
        },
      ],
    ],
    async (calls) => {
      const r = await hooks.provider.models({}, { auth: { key: KEY } })
      assert.deepStrictEqual(Object.keys(r).sort(), ['a', 'b'])
      assert.strictEqual(r.a.name, 'A')
      const mCalls = calls.filter((c) => c.url.includes('/v1/models'))
      assert.strictEqual(mCalls.length, 2)
      assert.ok(mCalls[0].url.endsWith('/v1/models?limit=100'))
      assert.ok(mCalls[1].url.includes('after_id=X'), '第二页应带 after_id=X: ' + mCalls[1].url)
      assert.ok(mCalls[1].url.includes('limit=100'))
    },
  )

  // 重复游标保护：相同 last_id 立即停止，不死循环
  let dupPage = 0
  await withFetch(
    [['/v1/models', () => J(200, { data: [{ id: 'd' + dupPage++ }], has_more: true, last_id: 'SAME' })]],
    async (calls) => {
      const r = await hooks.provider.models({}, { auth: { key: KEY } })
      const mCalls = calls.filter((c) => c.url.includes('/v1/models'))
      assert.strictEqual(mCalls.length, 2, '重复游标应在第 2 页即停止')
      assert.deepStrictEqual(Object.keys(r).sort(), ['d0', 'd1'])
    },
  )

  let n = 0
  await withFetch(
    [['/v1/models', () => J(200, { data: [{ id: 'p' + n }], has_more: true, last_id: 'L' + n++ })]],
    async (calls) => {
      const r = await hooks.provider.models({}, { auth: { key: KEY } })
      const mCalls = calls.filter((c) => c.url.includes('/v1/models'))
      assert.strictEqual(mCalls.length, 10, '最多 10 页')
      assert.strictEqual(Object.keys(r).length, 10)
      assert.ok(r.p9)
    },
  )

  await withFetch(
    [['/v1/models', () => J(200, { data: [{ id: 's1' }], has_more: true })]],
    async (calls) => {
      const r = await hooks.provider.models({}, { auth: { key: KEY } })
      const mCalls = calls.filter((c) => c.url.includes('/v1/models'))
      assert.strictEqual(mCalls.length, 1, 'has_more 无 last_id 应停止')
      assert.deepStrictEqual(Object.keys(r), ['s1'])
    },
  )
})

test('provider.models: 过滤后为空 → 返回带 fellBack 标记的原列表；分页中途失败 → 回退原列表', async () => {
  const sentinel = { legacy: 'keep' }
  await withFetch(
    [['/v1/models', () => J(200, { data: [...NONCHAT_ROWS], has_more: false })]],
    async () => {
      const r = await hooks.provider.models({ models: sentinel }, { auth: { key: KEY } })
      assert.strictEqual(r.legacy, 'keep')
      assert.strictEqual(r[_internal.FELL_BACK], true)
    },
  )
  let page = 0
  await withFetch(
    [
      [
        '/v1/models',
        () => {
          page++
          if (page === 1) return J(200, { data: [{ id: 'a' }], has_more: true, last_id: 'NEXT' })
          throw new Error('net on page 2')
        },
      ],
    ],
    async (calls) => {
      const r = await hooks.provider.models({ models: sentinel }, { auth: { key: KEY } })
      assert.strictEqual(r.legacy, 'keep')
      assert.strictEqual(r[_internal.FELL_BACK], true)
      const primaryCalls = calls.filter((c) => c.url.includes('/v1/models?limit=100'))
      assert.strictEqual(primaryCalls.length, 2)
    },
  )
})
