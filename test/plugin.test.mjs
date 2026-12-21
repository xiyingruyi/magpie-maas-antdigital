// 实现级 TDD 测试（DS 自写自维护）：插件形态、config 钩子、登录方法声明
// 数据全为合成占位值，无真实凭据。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { AntdigitalAuthPlugin, _internal } from '../index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)

const hooks = await AntdigitalAuthPlugin({})

test('AC-01: provider id 合规且与显示名一致', async () => {
  assert.strictEqual(_internal.ID, 'maas-antdigital')
  assert.match(_internal.ID, /^[a-z0-9-]+$/)
  assert.strictEqual(_internal.DISPLAY_NAME, 'Maas AntDigital')
  assert.strictEqual(hooks.provider.id, _internal.ID)
  assert.strictEqual(hooks.auth.provider, _internal.ID)
  const cfg = {}
  await hooks.config(cfg)
  assert.strictEqual(cfg.provider[_internal.ID].name, 'Maas AntDigital')
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.strictEqual(pkg.magpie.name, 'Maas AntDigital')
})

test('AC-02: index.mjs 只导出插件函数与 _internal；opencode.mjs 只导出插件函数', async () => {
  const ns = await import('../index.mjs')
  assert.deepStrictEqual(Object.keys(ns).sort(), ['AntdigitalAuthPlugin', '_internal'])
  assert.strictEqual(typeof ns.AntdigitalAuthPlugin, 'function')
  assert.ok(ns._internal && typeof ns._internal === 'object' && !Array.isArray(ns._internal))
  const nsOpen = await import('../opencode.mjs')
  assert.deepStrictEqual(Object.keys(nsOpen), ['AntdigitalAuthPlugin'])
  assert.strictEqual(nsOpen.AntdigitalAuthPlugin, ns.AntdigitalAuthPlugin)
})

test('AC-03/AC-32: 钩子形态完整且不含 checkin/action/refresh', () => {
  assert.strictEqual(typeof hooks.config, 'function')
  assert.strictEqual(typeof hooks.auth.loader, 'function')
  assert.strictEqual(typeof hooks.auth.usage, 'function')
  assert.strictEqual(typeof hooks.provider.models, 'function')
  assert.ok(Array.isArray(hooks.auth.methods))
  for (const k of ['checkin', 'action', 'refresh']) {
    assert.ok(!(k in hooks.auth), 'auth 不应含 ' + k)
  }
})

test('AC-04: config 声明 provider 且不覆盖用户已有配置、不影响其它 provider', async () => {
  const fresh = {}
  await hooks.config(fresh)
  assert.deepStrictEqual(fresh.provider['maas-antdigital'], {
    name: 'Maas AntDigital',
    npm: '@ai-sdk/openai-compatible',
    api: 'https://maas-api.antdigital.com/v1',
    models: {},
  })

  const mine = {
    provider: {
      'maas-antdigital': { name: 'UserCustom', models: { m1: {} } },
      'other-prov': { name: 'Other' },
    },
  }
  await hooks.config(mine)
  assert.deepStrictEqual(mine.provider['maas-antdigital'], { name: 'UserCustom', models: { m1: {} } })
  assert.deepStrictEqual(mine.provider['other-prov'], { name: 'Other' })

  const withOtherOnly = { provider: { 'other-prov': { name: 'Other' } } }
  await hooks.config(withOtherOnly)
  assert.deepStrictEqual(withOtherOnly.provider['other-prov'], { name: 'Other' })
  assert.strictEqual(withOtherOnly.provider['maas-antdigital'].name, 'Maas AntDigital')
})

test('AC-05: 登录方式（API Key+可选Cookie / 仅API Key / 浏览器自动抓Cookie）、prompts 顺序与校验', () => {
  assert.strictEqual(hooks.auth.methods.length, 3)
  const m = hooks.auth.methods[0]
  assert.strictEqual(m.type, 'api')
  assert.strictEqual(typeof m.label, 'string')
  assert.ok(m.label.length > 0)
  assert.strictEqual(typeof m.authorize, 'function')
  assert.ok(Array.isArray(m.prompts))
  assert.deepStrictEqual(m.prompts.map((p) => p.key), ['apiKey', 'cookie'])
  // apiKey 必填，cookie 可选（留空返回 undefined）
  assert.strictEqual(m.prompts[0].type, 'password')
  assert.ok(typeof m.prompts[0].validate('') === 'string' && m.prompts[0].validate('').length > 0)
  assert.ok(typeof m.prompts[0].validate('   ') === 'string')
  assert.strictEqual(m.prompts[0].validate('x'), undefined)
  assert.strictEqual(m.prompts[1].type, 'password')
  assert.strictEqual(m.prompts[1].validate(''), undefined, 'Cookie 应为可选项，允许留空')
  assert.strictEqual(m.prompts[1].validate('   '), undefined)
  assert.strictEqual(m.prompts[1].validate('x'), undefined)

  const keyOnly = hooks.auth.methods[1]
  assert.strictEqual(keyOnly.type, 'api')
  assert.strictEqual(typeof keyOnly.label, 'string')
  assert.ok(keyOnly.label.length > 0)
  assert.strictEqual(typeof keyOnly.authorize, 'function')
  assert.deepStrictEqual(keyOnly.prompts.map((p) => p.key), ['apiKey'])
  assert.strictEqual(keyOnly.prompts[0].type, 'password')
  assert.ok(typeof keyOnly.prompts[0].validate('') === 'string')
  assert.strictEqual(keyOnly.prompts[0].validate('x'), undefined)

  const browser = hooks.auth.methods[2]
  assert.strictEqual(browser.type, 'oauth')
  assert.strictEqual(typeof browser.label, 'string')
  assert.ok(browser.label.length > 0)
  assert.strictEqual(typeof browser.authorize, 'function')
  assert.ok(Array.isArray(browser.prompts))
  assert.deepStrictEqual(browser.prompts.map((p) => p.key), ['apiKey'])
  for (const p of browser.prompts) {
    assert.strictEqual(p.type, 'password')
    assert.strictEqual(typeof p.validate, 'function')
    assert.ok(typeof p.validate('') === 'string' && p.validate('').length > 0)
    assert.ok(typeof p.validate('   ') === 'string')
    assert.strictEqual(p.validate('x'), undefined)
  }
})
