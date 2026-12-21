// v0.5.0 增强特性单元测试：
// - P0.1 Ling SSE [DONE] 自动补齐 + loader.fetch 域名/重定向保护
// - P0.2 公开模型目录增强（限时免费标签、视觉/推理能力、compatible-mode 兜底、fellBack 标记、精选排序）
// - P0.3 控制台 Set-Cookie 滚动持久化 + 3xx 重定向过期判定
// - P1.4 更丰富的额度窗口（本月已消费 Credits + activePackages 明细）
// - P1.5 默认浏览器登录 API Key 留空自动提取 BY_CREDIT 套餐 Key

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AntdigitalAuthPlugin, _internal } from '../index.mjs'
import { J, withFetch } from './helpers.mjs'

const hooks = await AntdigitalAuthPlugin({})
const KEY = 'SYNTHETIC_API_KEY_V05'
const COOKIE = 'authorization=hmac%20SYNTHV05; ALIPAYJSESSIONID=SESSV05'

const makeSseResponse = (chunks, extraHeaders = {}) => {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'content-length': '999', ...extraHeaders },
  })
}

// ================= P0.1 Ling SSE [DONE] 修复 =================

test('P0.1: completeStream 在干净结束且缺少 [DONE] 时自动补齐 data: [DONE]', async () => {
  const res = makeSseResponse([
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  ])
  const out = _internal.completeStream(res)
  assert.strictEqual(out.headers.get('content-length'), null)
  const text = await out.text()
  assert.ok(text.trimEnd().endsWith('data: [DONE]'), '应补齐 data: [DONE]: ' + text)
})

test('P0.1: completeStream 已有 [DONE] / 报错帧 / 中途截断时不重复或不误补', async () => {
  // 1) 已有 [DONE]
  const already = makeSseResponse([
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ])
  const alreadyText = await _internal.completeStream(already).text()
  assert.strictEqual(alreadyText.match(/\[DONE\]/g).length, 1)

  // 2) 含 error 字段
  const errored = makeSseResponse([
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: {"error":{"message":"upstream"}}\n\n',
  ])
  const errText = await _internal.completeStream(errored).text()
  assert.ok(!errText.includes('[DONE]'))

  // 3) 截断流（无 finish_reason）
  const truncated = makeSseResponse(['data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'])
  const truncText = await _internal.completeStream(truncated).text()
  assert.ok(!truncText.includes('[DONE]'))

  // 4) 尾部半截未换行文本
  const halfLine = makeSseResponse([
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    'data: {"choices":[{"index":0',
  ])
  const halfText = await _internal.completeStream(halfLine).text()
  assert.ok(!halfText.includes('[DONE]'))
})

test('P0.1: loader.fetch 仅允许官方 API 域名、强制 redirect:error 并修复 chat/completions SSE', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
  assert.strictEqual(typeof loaded.fetch, 'function')

  // 拒绝外域 URL，防凭据泄漏
  await assert.rejects(() => loaded.fetch('https://evil.example.com/v1/chat/completions', { method: 'POST' }), /maas-api\.antdigital\.com/)

  // 正常流式对话自动补 [DONE]，且传 redirect: 'error'
  const orig = globalThis.fetch
  let seenInit = null
  globalThis.fetch = async (_input, init) => {
    seenInit = init
    return makeSseResponse([
      'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    ])
  }
  try {
    const res = await loaded.fetch('https://maas-api.antdigital.com/v1/chat/completions', { method: 'POST', body: '{}' })
    assert.strictEqual(seenInit.redirect, 'error')
    const body = await res.text()
    assert.ok(body.includes('data: [DONE]'))
  } finally {
    globalThis.fetch = orig
  }
})

// ================= P0.2 公开模型目录增强 + 兜底 + fellBack =================

test('P0.2: 公开目录增强（限时免费标签、视觉/推理能力、全 false compat 放行、精选置顶）', async () => {
  _internal.resetPublicCatalogCache()
  await withFetch(
    [
      [
        '/v1/models',
        () =>
          J(200, {
            data: [
              { id: 'lingsante-3.1-air-vl', display_name: 'LingSante-3.1-Air-VL' },
              { id: 'glm-5.4', display_name: 'GLM-5.4' },
              { id: 'deepseek-v4.1-flash-1214', display_name: 'DeepSeek-V4.1-Flash-1214' },
              { id: 'vendor-video-x', display_name: 'Vendor Video X' },
              { id: 'minimax-h3', display_name: 'MiniMax-H3' },
              { id: 'minimax-h3-image', display_name: 'MiniMax-H3-Image' },
            ],
            has_more: false,
          }),
      ],
      [
        'free=true',
        () =>
          J(200, {
            success: true,
            data: {
              total: 1,
              items: [{ name: 'lingsante-3.1-air-vl', type: 'VISUAL_UNDERSTANDING' }],
            },
          }),
      ],
      [
        '/model-service/public/page-list',
        () =>
          J(200, {
            success: true,
            data: {
              total: 5,
              items: [
                {
                  name: 'deepseek-v4.1-flash-1214',
                  type: 'TEXT_GENERATE',
                  typeList: ['TEXT_GENERATE', 'CODE_GENERATE', 'VISUAL_UNDERSTANDING'],
                  // 全 false compat 不应误杀新模型
                  modelProtocolCompatibility: { openai_chat_completions: false, 'System One': false },
                  contextLength: '1000000',
                  maxCompletionTokens: 384000,
                },
                {
                  name: 'glm-5.4',
                  type: 'TEXT_GENERATE',
                  typeList: ['TEXT_GENERATE', 'VISUAL_UNDERSTANDING'],
                  modelProtocolCompatibility: { openai_chat_completions: true },
                  contextLength: 1000000,
                  maxCompletionTokens: 128000,
                },
                {
                  name: 'lingsante-3.1-air-vl',
                  type: 'VISUAL_UNDERSTANDING',
                  typeList: ['VISUAL_UNDERSTANDING'],
                  modelProtocolCompatibility: { openai_chat_completions: true },
                },
                {
                  name: 'vendor-video-x',
                  type: 'VIDEO_GENERATE',
                  modelProtocolCompatibility: { openai_chat_completions: false, 'google video': true },
                },
                {
                  name: 'minimax-h3',
                  type: 'VIDEO_GENERATE',
                  modelProtocolCompatibility: { openai_chat_completions: false },
                },
              ],
            },
          }),
      ],
    ],
    async () => {
      const r = await hooks.provider.models({}, { auth: { key: KEY } })
      const keys = Object.keys(r)
      // 精选置顶：deepseek-v4.1-flash-1214 和 glm-5.4 在前
      assert.strictEqual(keys[0], 'deepseek-v4.1-flash-1214')
      assert.strictEqual(keys[1], 'glm-5.4')
      assert.ok(!('vendor-video-x' in r), '非 H3 视频模型应被目录过滤')
      assert.ok(!('minimax-h3-image' in r), 'minimax-h3-image 应被过滤')
      assert.ok('minimax-h3' in r, 'MiniMax H3 视频模型应保留')
      assert.deepStrictEqual(r['minimax-h3'].modalities.output, ['video'])
      assert.strictEqual(r['minimax-h3'].capabilities.output.video, true)

      // 公开目录补齐上下文与视觉能力
      assert.strictEqual(r['glm-5.4'].limit.context, 1000000)
      assert.strictEqual(r['glm-5.4'].limit.output, 128000)
      assert.strictEqual(r['glm-5.4'].capabilities.input.image, true)
      assert.strictEqual(r['glm-5.4'].capabilities.reasoning, true)

      // 限免标签
      assert.strictEqual(r['lingsante-3.1-air-vl'].free, true)
      assert.strictEqual(r['lingsante-3.1-air-vl'].tag, '限时免费')
      assert.strictEqual(r['glm-5.4'].free, undefined)
    },
  )

  // 限免接口瞬断时沿用上次成功的限免缓存
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [{ id: 'lingsante-3.1-air-vl' }], has_more: false })],
      ['free=true', () => J(500, { error: 'blip' })],
      ['/model-service/public/page-list', () => J(500, { error: 'blip' })],
    ],
    async () => {
      const r = await hooks.provider.models({}, { auth: { key: KEY } })
      assert.strictEqual(r['lingsante-3.1-air-vl'].free, true)
      assert.strictEqual(r['lingsante-3.1-air-vl'].tag, '限时免费')
    },
  )
  _internal.resetPublicCatalogCache()
})

test('P0.2: /v1/models 失败时自动回退 /compatible-mode/v1/models', async () => {
  await withFetch(
    [
      ['/v1/models?limit=100', () => J(503, { error: 'busy' })],
      [
        '/compatible-mode/v1/models',
        () => J(200, { data: [{ id: 'ling-3.2-air', created: 1765670400 }] }),
      ],
    ],
    async () => {
      const r = await hooks.provider.models({}, { auth: { key: KEY } })
      assert.ok('ling-3.2-air' in r)
      assert.strictEqual(r['ling-3.2-air'].capabilities.input.image, true)
      assert.strictEqual(r['ling-3.2-air'].capabilities.reasoning, true)
      assert.strictEqual(r[_internal.FELL_BACK], undefined)
    },
  )
})

// ================= P0.3 Set-Cookie 滚动持久化 + 3xx 重定向过期 =================

test('P0.3: mergeSetCookies 合并更新、保留旧项并删除清空项', () => {
  const m1 = _internal.mergeSetCookies('a=1; b=2', ['b=22; Path=/; HttpOnly', 'c=3; Secure'])
  assert.strictEqual(m1.changed, true)
  assert.strictEqual(m1.cookie, 'a=1; b=22; c=3')

  const m2 = _internal.mergeSetCookies('a=1; b=22', ['b=22; Path=/'])
  assert.strictEqual(m2.changed, false)

  const m3 = _internal.mergeSetCookies('a=1; b=22', ['a=; Max-Age=0; Path=/'])
  assert.strictEqual(m3.changed, true)
  assert.strictEqual(m3.cookie, 'b=22')
})

test('P0.3: usage 收到控制台 Set-Cookie 时自动回写持久化到 client.auth.set；302 跳转判定 Cookie 过期', async () => {
  const writes = []
  const plugin = await AntdigitalAuthPlugin({
    client: {
      auth: {
        set: async (arg) => {
          writes.push(arg)
        },
      },
    },
  })

  await withFetch(
    [
      [
        '/credit/plan/overview',
        () =>
          new Response(
            JSON.stringify({ success: true, data: { totalCredit: 100, totalRemainingCredit: 80, totalConsumedCredit: 20 } }),
            {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'set-cookie': 'ALIPAYJSESSIONID=ROTATED_SESS_99; Path=/; HttpOnly',
              },
            },
          ),
      ],
      ['/credit/plan/packages', () => J(200, { success: true, data: [] })],
      ['/balance', () => J(200, { success: true, data: { balance: '0', currencyValue: '156' } })],
    ],
    async (calls) => {
      const r = await plugin.auth.usage(async () => ({
        type: 'api',
        key: KEY,
        accountId: 'Ada',
        uid: 't-rot',
        metadata: { cookie: COOKIE, tenantId: 't-rot', email: 'Ada', user: 'Ada' },
      }))
      assert.strictEqual(r.signIn, 'renewed')
      assert.strictEqual(writes.length, 1)
      assert.ok(writes[0].body.metadata.cookie.includes('ALIPAYJSESSIONID=ROTATED_SESS_99'))
      assert.ok(writes[0].body.metadata.cookie.includes('authorization=hmac%20SYNTHV05'))
      // 后续 packages/balance 请求应已携带刷新后的 Cookie
      assert.ok(calls[1].headers.get('cookie').includes('ROTATED_SESS_99'))
    },
  )

  // 302 跳转登录页判定 Cookie 过期（API Key 仍有效 -> renewed + 温和提示）
  await withFetch(
    [
      ['/credit/plan/overview', () => new Response('', { status: 302, headers: { location: 'https://maas.antdigital.com/login' } })],
      ['/v1/models?limit=1', () => J(200, { data: [{ id: 'm1' }] })],
    ],
    async () => {
      const r = await plugin.auth.usage(async () => ({
        type: 'api',
        key: KEY,
        metadata: { cookie: COOKIE, tenantId: 't-rot' },
      }))
      assert.strictEqual(r.signIn, 'renewed')
      assert.ok(r.windows.some((w) => w.aside === true && /Cookie|过期/.test(w.name + w.display)))
    },
  )
})

// ================= P1.5 浏览器登录 API Key 留空自动提取 BY_CREDIT =================

test('P1.5: selectPlanKey 过滤停用项、优先 BY_CREDIT 与默认 Key', () => {
  const picked = _internal.selectPlanKey({
    data: {
      list: [
        { tokenValue: 'sk-disabled', tokenType: 'BY_CREDIT', status: 2, isDefault: true },
        { tokenValue: 'sk-payg', tokenType: 'PAY_AS_YOU_GO', status: 1, isDefault: true },
        { tokenValue: 'sk-credit-normal', tokenType: 'BY_CREDIT', status: 1, isDefault: false },
        { tokenValue: 'sk-credit-default', tokenType: 'BY_CREDIT', status: 1, isDefault: true },
      ],
    },
  })
  assert.strictEqual(picked.tokenValue, 'sk-credit-default')
})

test('P1.5: 默认浏览器登录留空 API Key 时自动提取 BY_CREDIT 套餐 Key；未找到时返回清晰指引', async () => {
  await withFetch(
    [
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-auto', userId: 'u-auto', nickName: 'AutoUser' } })],
      ['/credit/plan/overview', () => J(200, { success: true, data: { totalCredit: 1000, totalRemainingCredit: 900 } })],
      [
        '/api/v1/user-tokens/u-auto',
        () =>
          J(200, {
            success: true,
            data: { list: [{ tokenValue: 'sk-auto-credit-key', tokenType: 'BY_CREDIT', status: 1, isDefault: true }] },
          }),
      ],
    ],
    async () => {
      const method = _internal.makeBrowserMethod({
        detectBrowser: () => ({ supported: true, engine: 'webkit', executable: '/usr/bin/osascript', name: 'Safari' }),
        signIn: async ({ validate }) => {
          const v = await validate(COOKIE)
          return { ok: true, cookie: COOKIE, meta: v.meta }
        },
      })
      const flow = method.authorize({ apiKey: '' })
      assert.strictEqual(flow.method, 'auto')
      assert.ok(flow.instructions.includes('BY_CREDIT'))
      const res = await flow.callback('', {})
      assert.strictEqual(res.type, 'success')
      assert.strictEqual(res.key, 'sk-auto-credit-key')
      assert.strictEqual(res.accountId, 'AutoUser')
      assert.strictEqual(res.uid, 't-auto')
      assert.strictEqual(res.metadata.cookie, COOKIE)
    },
  )

  // 未找到 BY_CREDIT Key 时返回清晰错误提示且不泄漏 Cookie
  await withFetch(
    [
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-empty', userId: 'u-empty' } })],
      ['/credit/plan/overview', () => J(200, { success: true, data: { totalCredit: 100, totalRemainingCredit: 100 } })],
      ['/api/v1/user-tokens/', () => J(200, { success: true, data: { list: [] } })],
    ],
    async () => {
      const method = _internal.makeBrowserMethod({
        detectBrowser: () => ({ supported: true, engine: 'cdp', executable: '/Applications/Edge', name: 'Edge' }),
        signIn: async ({ validate }) => {
          const v = await validate(COOKIE)
          return { ok: true, cookie: COOKIE, meta: v.meta }
        },
      })
      const flow = method.authorize({})
      const res = await flow.callback('', {})
      assert.strictEqual(res.type, 'failed')
      assert.match(res.error, /BY_CREDIT|Token Plan/)
      assert.ok(!res.error.includes('SYNTHV05'))
    },
  )
})
