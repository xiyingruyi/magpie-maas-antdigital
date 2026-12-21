// Magpie / OpenCode provider plugin for AntDigital MaaS (蚂蚁数科 MaaS).
// Zero-dependency implementation; all endpoints are constants, no local state.

import pkg from './package.json' with { type: 'json' }
import { ICON } from './icon.mjs'
import {
  DEFAULT_LOGIN_TIMEOUT_MS as BROWSER_LOGIN_TIMEOUT_MS,
  LOGIN_PAGE_URL,
  detectDefaultBrowser,
  signInWithBrowser,
} from './browser-login.mjs'
import { API_ROOT, isH3VideoModel, makeVideoHandler, specOf } from './video.mjs'

const ID = 'maas-antdigital'
const DISPLAY_NAME = 'Maas AntDigital'
const NPM = '@ai-sdk/openai-compatible'
const CHAT_BASE = 'https://maas-api.antdigital.com/v1'
const COMPAT_MODELS_URL = 'https://maas-api.antdigital.com/compatible-mode/v1/models'
const CONSOLE_BASE = 'https://maas.antdigital.com'
const PUBLIC_CATALOG_URL = CONSOLE_BASE + '/api/v1/model-service/public/page-list'
const MODELS_URL = CHAT_BASE + '/models?limit=100'
const LOGIN_MODELS_URL = CHAT_BASE + '/models?limit=1'
const USER_INFO_PATH = '/onexapi/common/spi/userInfo'
const SOURCE = 'maas-antdigital/' + pkg.version
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const REFERER = CONSOLE_BASE + '/'
const TIMEOUT = 20000
const USAGE_TIMEOUT = 30000
const MAX_BODY = 1 << 20
const MAX_MODEL_PAGES = 10
const DEFAULT_CONTEXT = 128000
const DEFAULT_OUTPUT = 32000

const FELL_BACK = Symbol.for('magpie.fellBack')
const FELL_BACK_WHY = Symbol.for('magpie.fellBackWhy')

// Put popular chat/coding models first in the model list.
const FEATURED_MODELS = [
  'deepseek-v4.1-flash-1214',
  'ling-3.2-air',
  'ling-3.2-flash',
  'qwen3-coder-flash',
  'glm-5.4',
]

// Last-good set of limited-time free model names (in-memory only, survives transient public API blips).
let lastGoodFreeNames = new Set()
const resetPublicCatalogCache = () => {
  lastGoodFreeNames = new Set()
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

const text = (v) => (typeof v === 'string' ? v.trim() : '')

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string') {
    const s = v.trim()
    if (/^-?\d+(\.\d+)?$/.test(s)) {
      const n = Number(s)
      return Number.isFinite(n) ? n : null
    }
  }
  return null
}

const normalizeApiKey = (v) => (typeof v === 'string' ? v.trim() : '')

const normalizeCookie = (v) => {
  if (typeof v !== 'string') return ''
  return v
    .trim()
    .replace(/^cookie\s*:\s*/i, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const scrub = (value, secrets = []) => {
  let out = value === null || value === undefined ? '' : String(value)
  const list = Array.isArray(secrets)
    ? secrets.filter((s) => typeof s === 'string' && s.length >= 4).sort((a, b) => b.length - a.length)
    : []
  for (const secret of list) {
    out = out.split(secret).join('[redacted]')
  }
  const pattern = /((?:authorization|ALIPAYJSESSIONID|sessionid|session|token|cookie)\s*[=:]\s*)[^\s;,]+/gi
  return out.replace(pattern, '$1[redacted]')
}

const isExpired = (status, body) => {
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) return true
  if (!isPlainObject(body) || body.success !== false) return false
  if (Number(body.errorCode) === 10002) return true
  if (typeof body.errorMsg === 'string' && /^forbidden$/i.test(body.errorMsg.trim())) return true
  if (typeof body.errorDetail === 'string' && /verifyUserSession failed/i.test(body.errorDetail)) return true
  return false
}

const isHtmlLoginPage = (res) =>
  Boolean(res && res.isHtml && /login|signin|sign-in|alipay|passport|sso|oauth|登\s*录/i.test(String(res.rawSnippet || '')))

const mergeSetCookies = (existingCookie, setCookies) => {
  const list = Array.isArray(setCookies) ? setCookies : typeof setCookies === 'string' && setCookies ? [setCookies] : []
  if (!list.length) return { cookie: normalizeCookie(existingCookie), changed: false }
  const jar = new Map()
  const base = normalizeCookie(existingCookie)
  if (base) {
    for (const part of base.split(/;\s*/)) {
      if (!part) continue
      const eq = part.indexOf('=')
      if (eq > 0) {
        const k = part.slice(0, eq).trim()
        const v = part.slice(eq + 1).trim()
        if (k) jar.set(k, v)
      }
    }
  }
  let changed = false
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const segments = raw.split(';')
    const pair = segments[0] || ''
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (!name) continue
    const maxAgeZero = segments.slice(1).some((attr) => /^max-age\s*=\s*0(?:\D|$)/i.test(attr.trim()))
    if (value === '' || maxAgeZero) {
      if (jar.delete(name)) changed = true
    } else if (jar.get(name) !== value) {
      jar.set(name, value)
      changed = true
    }
  }
  const merged = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  return { cookie: merged, changed }
}

const findFieldByRegex = (json, keyRe) => {
  const seen = new Set()
  const walk = (v, depth) => {
    if (depth > 8 || v === null || typeof v !== 'object') return ''
    if (seen.has(v)) return ''
    seen.add(v)
    if (Array.isArray(v)) {
      for (const item of v) {
        const r = walk(item, depth + 1)
        if (r) return r
      }
      return ''
    }
    for (const [k, val] of Object.entries(v)) {
      if (keyRe.test(k) && (typeof val === 'string' || typeof val === 'number')) {
        const s = String(val).trim()
        if (s) return s
      }
    }
    for (const val of Object.values(v)) {
      const r = walk(val, depth + 1)
      if (r) return r
    }
    return ''
  }
  return walk(json, 0)
}

const findTenantId = (json) => findFieldByRegex(json, /^tenantid$/i)

const findUserId = (json) => findFieldByRegex(json, /^(?:userid|uid)$/i)

const LABEL_KEYS = [
  'nickName',
  'nickname',
  'displayName',
  'name',
  'userName',
  'loginName',
  'loginId',
  'email',
  'mobile',
  'phone',
  'phoneNumber',
  'accountName',
  'loginAccount',
  'userAccount',
  'alipayLogonId',
  'logonId',
  'tenantName',
  'operatorName',
]

const findLabelValue = (json, key) => {
  const seen = new Set()
  const target = key.toLowerCase()
  const walk = (v, depth) => {
    if (depth > 8 || v === null || typeof v !== 'object') return ''
    if (seen.has(v)) return ''
    seen.add(v)
    if (Array.isArray(v)) {
      for (const item of v) {
        const r = walk(item, depth + 1)
        if (r) return r
      }
      return ''
    }
    for (const [k, val] of Object.entries(v)) {
      if (k.toLowerCase() === target && typeof val === 'string' && val.trim()) return val
    }
    for (const val of Object.values(v)) {
      const r = walk(val, depth + 1)
      if (r) return r
    }
    return ''
  }
  return walk(json, 0)
}

const maskLabel = (raw) => {
  const s = String(raw).trim()
  if (!s) return ''
  if (s.includes('@')) {
    const at = s.indexOf('@')
    const local = s.slice(0, at)
    const domain = s.slice(at + 1)
    return (local ? local[0] : '') + '***@' + domain
  }
  const digits = s.replace(/[\s-]/g, '').replace(/^\+?86/, '')
  if (/^\d{7,}$/.test(digits)) return digits.slice(0, 3) + '****' + digits.slice(-4)
  return s.slice(0, 40)
}

const maskedUserLabel = (json) => {
  for (const key of LABEL_KEYS) {
    const raw = findLabelValue(json, key)
    if (raw) {
      const masked = maskLabel(raw)
      if (masked) return masked
    }
  }
  return ''
}

const accountDisplayName = (user, tenantId) => {
  const label = text(user)
  if (label) return label
  const tid = text(tenantId)
  if (!tid) return ''
  return tid.length <= 12 ? tid : 'AntDigital-' + tid.slice(-6)
}

const requiredValidator = (what) => (value) => {
  const s = typeof value === 'string' ? value.trim() : ''
  if (s) return undefined
  return `${what} is required. · 缺少${what}，请粘贴后再继续。`
}

const MSG_EXPIRED =
  'AntDigital MaaS: the console sign-in expired — sign in again with a fresh cookie from maas.antdigital.com. · AntDigital MaaS 控制台登录已失效，请重新登录 maas.antdigital.com 并粘贴新的 Cookie。'

const MSG_COOKIE_EXPIRED_KEEP =
  'AntDigital MaaS: console Cookie expired (API Key check temporarily unavailable). Re-sign in when you want live quota. · AntDigital MaaS 控制台 Cookie 已过期（暂无法校验 API Key 状态），如需查看实时额度请重新登录。'

const MSG_COOKIE_EXPIRED_ASIDE = '已过期（无实时额度，对话照常）'

const MSG_NO_COOKIE_ASIDE = '未配置控制台 Cookie（无额度读数，对话照常）'

const MSG_MISSING_KEY =
  'AntDigital MaaS: missing API Key. Paste the API Key from the console API Key page. · AntDigital MaaS 缺少 API Key，请粘贴控制台 API Key 页面复制的 API Key。'

const MSG_NO_PLAN_KEY =
  'AntDigital MaaS: console sign-in succeeded, but no active Token Plan API Key (BY_CREDIT) was found. Create one under Console → API Key (type: Token Plan for Agent) or paste an existing API Key. · 控制台已登录，但未找到可用的 Token Plan 套餐 Key（BY_CREDIT）；请前往控制台 API Key 页面创建「Token Plan for Agent」类型 Key，或在登录时手动粘贴已有 API Key。'

const MSG_MISSING_COOKIE =
  'AntDigital MaaS: missing console Cookie. Copy the whole Cookie request header from the browser after signing in to maas.antdigital.com. · AntDigital MaaS 缺少控制台 Cookie，请在浏览器登录 maas.antdigital.com 后复制完整 Cookie 请求头。'

const msgBadKey = (status) =>
  `AntDigital MaaS: the API Key was rejected (HTTP ${status}). Check the key on the console API Key page. · AntDigital MaaS API Key 被拒绝（HTTP ${status}），请检查并重新粘贴有效的 API Key。`

const MSG_CONSOLE_NETWORK =
  'AntDigital MaaS: could not reach the console to verify the Cookie (network error). Check your connection and try again. · AntDigital MaaS 无法连接控制台校验 Cookie（网络错误），请检查网络后重试。'

const msgConsoleStatus = (status) =>
  `AntDigital MaaS: the console Cookie check failed (HTTP ${status}). Try again later. · AntDigital MaaS 控制台 Cookie 校验失败（HTTP ${status}），请稍后重试。`

const MSG_CONSOLE_UNREADABLE =
  'AntDigital MaaS: the console Cookie check returned an unreadable response. · AntDigital MaaS 控制台 Cookie 校验返回了无法解析的响应。'

const MSG_NO_TENANT =
  'AntDigital MaaS: the console profile returned no tenant id. Make sure you are signed in to the right console account. · AntDigital MaaS 控制台用户信息未包含 tenantId，请确认登录了正确的控制台账号。'

const MSG_BROWSER_LOGIN_FAILED =
  'AntDigital MaaS: browser sign-in did not produce a valid console login. Try again, or use the manual Cookie method. · AntDigital MaaS 浏览器登录未取得有效的控制台登录态，请重试或改用手动粘贴 Cookie。'

const MSG_BROWSER_LOGIN_CANCELLED =
  'AntDigital MaaS: browser sign-in was cancelled (window closed). Try again, or use the manual Cookie method. · AntDigital MaaS 浏览器登录已取消（窗口被关闭），请重试或改用手动粘贴 Cookie。'

const MSG_BROWSER_LOGIN_TIMEOUT =
  'AntDigital MaaS: browser sign-in timed out. Try again, or use the manual Cookie method. · AntDigital MaaS 浏览器登录超时，请重试或改用手动粘贴 Cookie。'

const boundedError = (message, secrets) => scrub(message, secrets).slice(0, 300)

const readSetCookies = (headers) => {
  if (!headers) return []
  if (typeof headers.getSetCookie === 'function') {
    const list = headers.getSetCookie()
    return Array.isArray(list) ? list : []
  }
  if (typeof headers.get === 'function') {
    const single = headers.get('set-cookie')
    return single ? [single] : []
  }
  return []
}

// fetch is read from globalThis at call time so tests/proxies can stub it.
const fetchJson = async (url, headers, timeoutMs, { redirect = 'error' } = {}) => {
  const init = { method: 'GET', headers, redirect }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    init.signal = AbortSignal.timeout(timeoutMs)
  }
  try {
    const res = await globalThis.fetch(url, init)
    const setCookies = readSetCookies(res.headers)
    let body = null
    let rawSnippet = ''
    let isHtml = false
    try {
      const raw = await res.text()
      rawSnippet = raw ? raw.slice(0, 512) : ''
      if (raw && raw.length <= MAX_BODY) {
        try {
          body = JSON.parse(raw)
        } catch {
          body = null
          isHtml = /<!doctype html|<html/i.test(rawSnippet)
        }
      }
    } catch {
      body = null
    }
    return { status: res.status, ok: Boolean(res.ok), body, networkError: false, setCookies, isHtml, rawSnippet }
  } catch {
    return { status: 0, ok: false, body: null, networkError: true, setCookies: [], isHtml: false, rawSnippet: '' }
  }
}

const selectPlanKey = (payload) => {
  const root = isPlainObject(payload) && 'data' in payload && payload.data !== undefined ? payload.data : payload
  const rawList = Array.isArray(root?.list)
    ? root.list
    : Array.isArray(root?.records)
      ? root.records
      : Array.isArray(root)
        ? root
        : []
  const off = (v) => v != null && ['DISABLED', 'FALSE', '0', 'OFF', 'N', 'NO'].includes(String(v).toUpperCase())
  const offStatus = (s) =>
    ['2', '3', '4', 'DISABLED', 'EXPIRED', 'EXHAUSTED', 'STOPPED', 'OFF'].includes(String(s ?? '').toUpperCase())
  const kind = (k) => String(k?.tokenType ?? k?.type ?? '').toUpperCase()
  const yes = (v) => v === true || v === 1 || ['1', 'Y', 'YES', 'TRUE'].includes(String(v).toUpperCase())
  const active = rawList
    .filter((k) => isPlainObject(k) && typeof k.tokenValue === 'string' && k.tokenValue.trim())
    .filter((k) => !offStatus(k.status) && !off(k.userEnable) && !off(k.systemEnable))
  const hasType = active.some((k) => kind(k))
  const candidates = (hasType ? active.filter((k) => kind(k) === 'BY_CREDIT') : active).sort(
    (a, b) => Number(yes(b.isDefault)) - Number(yes(a.isDefault)),
  )
  return candidates[0] || null
}

const fetchPlanApiKey = async (cookie, { userId = '', tenantId = '' } = {}) => {
  let activeCookie = normalizeCookie(cookie)
  const ids = [...new Set([text(userId), text(tenantId)].filter(Boolean))]
  for (const id of ids) {
    const url = `${CONSOLE_BASE}/api/v1/user-tokens/${encodeURIComponent(id)}?tokenType=BY_CREDIT&pageNum=1&pageSize=50`
    const res = await fetchJson(url, consoleHeaders(activeCookie), TIMEOUT, { redirect: 'manual' })
    const merged = mergeSetCookies(activeCookie, res.setCookies)
    if (merged.changed) activeCookie = merged.cookie
    if (res.networkError || !res.ok || res.body === null) continue
    if (isPlainObject(res.body) && res.body.success === false) continue
    const picked = selectPlanKey(res.body)
    if (picked) return { key: picked.tokenValue.trim(), cookie: activeCookie }
  }
  return { key: '', cookie: activeCookie }
}

const authorize = async (inputs) => {
  const rawApiKey = inputs && typeof inputs === 'object' ? inputs.apiKey : ''
  const rawCookie = inputs && typeof inputs === 'object' ? inputs.cookie : ''
  const apiKey = normalizeApiKey(rawApiKey)
  let cookie = normalizeCookie(rawCookie)
  if (!apiKey) return { type: 'failed', error: boundedError(MSG_MISSING_KEY, [cookie, apiKey]) }

  const keyCheck = await fetchJson(
    LOGIN_MODELS_URL,
    { accept: 'application/json', authorization: 'Bearer ' + apiKey, 'user-agent': SOURCE },
    TIMEOUT,
  )
  if (keyCheck.status === 401 || keyCheck.status === 403) {
    return { type: 'failed', error: boundedError(msgBadKey(keyCheck.status), [cookie, apiKey]) }
  }

  // Cookie 为可选项：未填写时只依赖已验证的 API Key 登录，对话与模型列表照常，仅无额度读数。
  if (!cookie) {
    if (keyCheck.networkError) {
      return { type: 'failed', error: boundedError(MSG_CONSOLE_NETWORK, [apiKey]) }
    }
    if (!keyCheck.ok) {
      return { type: 'failed', error: boundedError(msgBadKey(keyCheck.status), [apiKey]) }
    }
    return { type: 'success', key: apiKey, metadata: {} }
  }

  const info = await fetchJson(
    CONSOLE_BASE + USER_INFO_PATH,
    { accept: 'application/json', cookie, referer: REFERER, 'user-agent': BROWSER_UA },
    TIMEOUT,
    { redirect: 'manual' },
  )
  const merged = mergeSetCookies(cookie, info.setCookies)
  if (merged.changed) cookie = merged.cookie
  if (info.networkError) {
    return { type: 'failed', error: boundedError(MSG_CONSOLE_NETWORK, [cookie, apiKey]) }
  }
  if (isExpired(info.status, info.body) || isHtmlLoginPage(info)) {
    return { type: 'failed', error: boundedError(MSG_EXPIRED, [cookie, apiKey]) }
  }
  if (!info.ok) {
    return { type: 'failed', error: boundedError(msgConsoleStatus(info.status), [cookie, apiKey]) }
  }
  if (info.body === null) {
    return { type: 'failed', error: boundedError(MSG_CONSOLE_UNREADABLE, [cookie, apiKey]) }
  }
  const tenantId = findTenantId(info.body)
  if (!tenantId) return { type: 'failed', error: boundedError(MSG_NO_TENANT, [cookie, apiKey]) }
  const user = maskedUserLabel(info.body)
  const accountId = accountDisplayName(user, tenantId)
  const metadata = { cookie, tenantId, email: accountId }
  if (user) metadata.user = user
  return { type: 'success', key: apiKey, accountId, uid: tenantId, metadata }
}

const optionalValidator = () => undefined

const loginMethod = {
  type: 'api',
  label: 'API Key 登录（Cookie 仅用于额度查询，留空照常对话）',
  prompts: [
    {
      type: 'password',
      key: 'apiKey',
      message: 'AntDigital MaaS API Key (required). · 粘贴 AntDigital MaaS API Key（必填）。',
      placeholder: '<your MaaS API Key>',
      validate: requiredValidator('API Key'),
    },
    {
      type: 'password',
      key: 'cookie',
      message:
        'Optional console Cookie for quota only (leave empty to chat normally). · 可选：控制台 Cookie（仅用于额度查询，留空照常对话）。',
      placeholder: '<optional: paste Cookie header for quota>',
      validate: optionalValidator,
    },
  ],
  authorize,
}

const browserAuthorizeFlow = (inputs, deps = {}) => {
  const suppliedApiKey = normalizeApiKey(inputs && typeof inputs === 'object' ? inputs.apiKey : '')

  const signIn = typeof deps === 'function' ? deps : deps.signIn || signInWithBrowser
  const detectBrowser =
    typeof deps === 'function'
      ? detectDefaultBrowser
      : typeof deps.detectBrowser === 'function'
        ? deps.detectBrowser
        : detectDefaultBrowser

  let detected = null
  try {
    detected = detectBrowser()
  } catch {
    detected = null
  }

  // Fallback only for browsers that cannot provide isolated automatic cookie capture
  // (e.g. Arc/Dia or unknown non-Chromium/non-Firefox browsers on Linux/Windows).
  // Never force-launch Google Chrome: open the console directly in the OS default browser.
  if (!detected || !detected.supported || !detected.executable) {
    const label = detected && detected.name ? detected.name : '系统默认浏览器'
    const labelEn = detected && detected.name ? detected.name : 'your default browser'
    return {
      url: LOGIN_PAGE_URL,
      method: 'code',
      instructions:
        `Opening ${LOGIN_PAGE_URL} in ${labelEn} (does not support automatic isolated cookie capture). Sign in there (or reuse an existing session), open DevTools → Network, copy the full Cookie request header from any console request, and paste it below.\n` +
        `检测到系统默认浏览器为 ${label}（不支持自动隔离读取 Cookie），已直接用你的默认浏览器打开蚂蚁数科控制台（${LOGIN_PAGE_URL}），不会强制启动 Google Chrome。请在默认浏览器中完成登录（已登录可直接复用），打开开发者工具 → 网络（Network），复制任意控制台请求的完整 Cookie 请求头并粘贴到下方输入框。`,
      async callback(code) {
        let cookie = normalizeCookie(code)
        if (!cookie) return { type: 'failed', error: boundedError(MSG_MISSING_COOKIE, [suppliedApiKey]) }
        let apiKey = suppliedApiKey
        if (!apiKey) {
          const info = await fetchJson(CONSOLE_BASE + USER_INFO_PATH, consoleHeaders(cookie), TIMEOUT, {
            redirect: 'manual',
          })
          const merged = mergeSetCookies(cookie, info.setCookies)
          if (merged.changed) cookie = merged.cookie
          if (info.networkError) return { type: 'failed', error: boundedError(MSG_CONSOLE_NETWORK, [cookie]) }
          if (isExpired(info.status, info.body) || isHtmlLoginPage(info)) {
            return { type: 'failed', error: boundedError(MSG_EXPIRED, [cookie]) }
          }
          if (!info.ok) return { type: 'failed', error: boundedError(msgConsoleStatus(info.status), [cookie]) }
          if (info.body === null) return { type: 'failed', error: boundedError(MSG_CONSOLE_UNREADABLE, [cookie]) }
          const tenantId = findTenantId(info.body)
          const userId = findUserId(info.body)
          if (!tenantId) return { type: 'failed', error: boundedError(MSG_NO_TENANT, [cookie]) }
          const found = await fetchPlanApiKey(cookie, { userId, tenantId })
          cookie = found.cookie
          if (!found.key) return { type: 'failed', error: boundedError(MSG_NO_PLAN_KEY, [cookie]) }
          apiKey = found.key
        }
        const res = await authorize({ apiKey, cookie })
        if (res.type !== 'success') return res
        return {
          type: 'success',
          key: res.key,
          access: res.key,
          apiKey: res.key,
          accountId: res.accountId,
          uid: res.uid,
          metadata: res.metadata,
        }
      },
    }
  }

  const engine = detected.engine || 'cdp'
  const browserName = detected.name || 'default browser'
  const keyNoteEn = suppliedApiKey
    ? ''
    : ' Because no API Key was entered, the plugin will also automatically fetch your active Token Plan (BY_CREDIT) API Key from the console after sign-in.'
  const keyNoteZh = suppliedApiKey ? '' : '因未填写 API Key，登录成功后会自动从控制台提取可用的 Token Plan 套餐 Key（BY_CREDIT）。'
  const instructions =
    engine === 'webkit'
      ? `A native macOS WebKit window (same engine as ${browserName}, non-persistent in-memory session) opens on the AntDigital console — sign in there (Alipay scan / password / SMS as prompted); the plugin reads only the maas.antdigital.com console Cookie, validates it against the console API, then closes the window.${keyNoteEn} No password is read or stored, daily Safari data is untouched, and Google Chrome is not launched. The window waits up to 5 minutes.\n` +
        `将打开 macOS 原生 WebKit 独立登录窗口（与你的默认浏览器 ${browserName} 同源内核，纯内存无痕会话，不会启动 Google Chrome）并加载蚂蚁数科控制台，请在里面完成登录（支付宝扫码/账号密码/短信均可）。插件只读取 maas.antdigital.com 的控制台 Cookie 并校验，成功后自动关闭窗口；${keyNoteZh}不读取密码、不碰日常 Safari 数据，最长等待 5 分钟。`
      : engine === 'bidi'
        ? `A private ${browserName} window (your system default browser) opens on the AntDigital console — sign in there (Alipay scan / password / SMS as prompted); the plugin reads only the maas.antdigital.com console Cookie over WebDriver BiDi, validates it against the console API, then closes the window.${keyNoteEn} No password is read or stored. The window waits up to 5 minutes.\n` +
          `将使用你的系统默认浏览器（${browserName}）弹出独立窗口并打开蚂蚁数科控制台，请在里面完成登录（支付宝扫码/账号密码/短信均可）。插件通过 WebDriver BiDi 只读取 maas.antdigital.com 的控制台 Cookie 并校验，成功后自动关闭窗口；${keyNoteZh}不读取密码，最长等待 5 分钟。`
        : `A private ${browserName} window (your system default browser) opens on the AntDigital console — sign in there (Alipay scan / password / SMS as prompted); the plugin reads only the maas.antdigital.com console Cookie, validates it against the console API, then closes the window.${keyNoteEn} No password is read or stored. The window waits up to 5 minutes.\n` +
          `将使用你的系统默认浏览器（${browserName}）弹出独立窗口并打开蚂蚁数科控制台，请在里面完成登录（支付宝扫码/账号密码/短信均可）。插件只读取 maas.antdigital.com 的控制台 Cookie 并校验，成功后自动关闭窗口；${keyNoteZh}不读取密码，最长等待 5 分钟。`

  return {
    url: '',
    opened: true,
    method: 'auto',
    instructions,
    async callback(_code, ctx = {}) {
      const signal = ctx && ctx.signal
      if (suppliedApiKey) {
        const keyCheck = await fetchJson(
          LOGIN_MODELS_URL,
          { accept: 'application/json', authorization: 'Bearer ' + suppliedApiKey, 'user-agent': SOURCE },
          TIMEOUT,
        )
        if (keyCheck.status === 401 || keyCheck.status === 403) {
          return { type: 'failed', error: boundedError(msgBadKey(keyCheck.status), [suppliedApiKey]) }
        }
        if (keyCheck.networkError) {
          return {
            type: 'failed',
            error: MSG_CONSOLE_NETWORK,
          }
        }
      }
      try {
        const res = await signIn({
          browserPath: detected.executable,
          engine,
          signal,
          timeoutMs: BROWSER_LOGIN_TIMEOUT_MS,
          validate: async (rawCookie) => {
            let activeCookie = normalizeCookie(rawCookie)
            const info = await fetchJson(CONSOLE_BASE + USER_INFO_PATH, consoleHeaders(activeCookie), TIMEOUT, {
              redirect: 'manual',
            })
            const m1 = mergeSetCookies(activeCookie, info.setCookies)
            if (m1.changed) activeCookie = m1.cookie
            if (info.networkError || !info.ok || info.body === null || isExpired(info.status, info.body) || isHtmlLoginPage(info)) {
              return { ok: false }
            }
            const tenantId = findTenantId(info.body)
            if (!tenantId) return { ok: false }
            const base = CONSOLE_BASE + '/api/v1/tenants/' + encodeURIComponent(tenantId)
            const ov = await fetchJson(base + '/credit/plan/overview', consoleHeaders(activeCookie), USAGE_TIMEOUT, {
              redirect: 'manual',
            })
            const m2 = mergeSetCookies(activeCookie, ov.setCookies)
            if (m2.changed) activeCookie = m2.cookie
            if (ov.networkError || !ov.ok || isExpired(ov.status, ov.body) || isHtmlLoginPage(ov)) return { ok: false }
            const meta = { tenantId, rotatedCookie: activeCookie }
            const userId = findUserId(info.body)
            if (userId) meta.userId = userId
            const user = maskedUserLabel(info.body)
            if (user) meta.user = user
            return { ok: true, meta }
          },
        })
        if (!res || !res.ok || typeof res.cookie !== 'string' || !res.cookie) {
          return { type: 'failed', error: boundedError(MSG_BROWSER_LOGIN_FAILED, [suppliedApiKey]) }
        }
        const meta = res.meta && typeof res.meta === 'object' ? res.meta : {}
        let activeCookie =
          typeof meta.rotatedCookie === 'string' && meta.rotatedCookie.trim() ? meta.rotatedCookie.trim() : res.cookie
        const tenantId = typeof meta.tenantId === 'string' ? meta.tenantId.trim() : ''
        if (!tenantId) return { type: 'failed', error: boundedError(MSG_NO_TENANT, [suppliedApiKey, activeCookie]) }
        const userId = typeof meta.userId === 'string' ? meta.userId.trim() : ''
        const user = meta.user ? String(meta.user).trim() : ''
        let apiKey = suppliedApiKey
        if (!apiKey) {
          const found = await fetchPlanApiKey(activeCookie, { userId, tenantId })
          activeCookie = found.cookie
          if (!found.key) {
            return { type: 'failed', error: boundedError(MSG_NO_PLAN_KEY, [activeCookie]) }
          }
          apiKey = found.key
        }
        const accountId = accountDisplayName(user, tenantId)
        const metadata = { cookie: activeCookie, tenantId, email: accountId }
        if (user) metadata.user = user
        return { type: 'success', key: apiKey, access: apiKey, apiKey, accountId, uid: tenantId, metadata }
      } catch (e) {
        const message =
          e && e.cancelled
            ? MSG_BROWSER_LOGIN_CANCELLED
            : e && e.timeout
              ? MSG_BROWSER_LOGIN_TIMEOUT
              : e && e.message
                ? e.message
                : MSG_BROWSER_LOGIN_FAILED
        return { type: 'failed', error: boundedError(message, [suppliedApiKey]) }
      }
    },
  }
}

const makeBrowserMethod = (deps = {}) => ({
  type: 'oauth',
  id: 'browser',
  label: '默认浏览器登录控制台（自动获取 Cookie，API Key 可留空自动提取）',
  prompts: [
    {
      type: 'password',
      key: 'apiKey',
      message:
        'Optional AntDigital MaaS API Key (leave empty to auto-fetch your Token Plan BY_CREDIT key after browser sign-in). · 可选：粘贴 AntDigital MaaS API Key（留空将在浏览器登录后自动获取 Token Plan 套餐 Key）。',
      placeholder: '<optional: leave empty to auto-fetch Token Plan key>',
      validate: optionalValidator,
    },
  ],
  authorize: (inputs) => browserAuthorizeFlow(inputs, deps),
})

// ---------------------------------------------------------------------------
// Streaming SSE fix for Ling models + unified chat/video custom fetch
// ---------------------------------------------------------------------------

const completeStream = (response) => {
  const decoder = new TextDecoder()
  const active = new Set()
  let pending = ''
  let finished = false
  let terminal = false

  const inspect = (line) => {
    if (terminal || !line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (data === '[DONE]') {
      terminal = true
      return
    }
    if (!data) return
    try {
      const event = JSON.parse(data)
      if (event && event.error) terminal = true
      for (const choice of event?.choices ?? []) {
        const index = choice?.index ?? 0
        if (choice?.finish_reason) {
          if (choice.finish_reason === 'error') terminal = true
          finished = true
          active.delete(index)
        } else {
          active.add(index)
        }
      }
    } catch {
      terminal = true
    }
  }

  const body = response.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        controller.enqueue(chunk)
        const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
        pending = lines.pop()
        for (const line of lines) inspect(line)
      },
      flush(controller) {
        const rest = pending + decoder.decode()
        if (rest.trim()) {
          for (const line of rest.split('\n')) inspect(line)
        }
        if (finished && !terminal && active.size === 0 && !rest.trim()) {
          controller.enqueue(new TextEncoder().encode('\ndata: [DONE]\n\n'))
        }
      },
    }),
  )

  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

const makePluginFetch = ({ getAuth, apiKey } = {}) => {
  const resolveKey = async () => {
    if (typeof getAuth === 'function') {
      try {
        const auth = await getAuth()
        const k = normalizeApiKey(auth && auth.key)
        if (k) return k
      } catch {
        /* fall back to initial key */
      }
    }
    return normalizeApiKey(apiKey)
  }

  const handleVideo = makeVideoHandler({ getKey: resolveKey, userAgent: SOURCE, apiRoot: API_ROOT })

  return async (input, init = {}) => {
    const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input)
    let url
    try {
      url = new URL(rawUrl)
    } catch {
      throw new Error('AntDigital MaaS: invalid request URL')
    }
    if (url.origin !== API_ROOT) {
      throw new Error('AntDigital MaaS plugin only forwards requests to https://maas-api.antdigital.com')
    }

    const videoResponse = await handleVideo(url, init)
    if (videoResponse) return videoResponse

    const response = await globalThis.fetch(input, { ...init, redirect: 'error' })
    const pathname = url.pathname.replace(/\/+$/, '')
    const contentType = String(response.headers.get('content-type') || '').toLowerCase()
    if (pathname === '/v1/chat/completions' && response.ok && contentType.startsWith('text/event-stream') && response.body) {
      return completeStream(response)
    }
    return response
  }
}

const config = async (cfg) => {
  if (!cfg || typeof cfg !== 'object') return
  if (!cfg.provider || typeof cfg.provider !== 'object') cfg.provider = {}
  if (!(ID in cfg.provider)) {
    cfg.provider[ID] = { name: DISPLAY_NAME, npm: NPM, api: CHAT_BASE, models: {} }
  }
}

const loader = async (getAuth) => {
  let auth = null
  try {
    auth = typeof getAuth === 'function' ? await getAuth() : null
  } catch {
    auth = null
  }
  const key = normalizeApiKey(auth && auth.key)
  return key ? { baseURL: CHAT_BASE, apiKey: key, fetch: makePluginFetch({ getAuth, apiKey: key }) } : {}
}

const fmtNum = (n) => {
  if (typeof n !== 'number' || !Number.isFinite(n)) return ''
  return String(Math.round(n * 100) / 100)
}

const moneyText = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(2) : '')

const formatMoney = (balance, currencyValue) => {
  const amount = num(balance)
  if (amount === null) return null
  const code = currencyValue === null || currencyValue === undefined ? '' : String(currencyValue).trim()
  if (code === '' || code === '156') {
    return { balance: amount, text: '¥' + moneyText(amount), unit: 'CNY' }
  }
  if (code === '840') {
    return { balance: amount, text: '$' + moneyText(amount), unit: 'USD' }
  }
  return { balance: amount, text: moneyText(amount) + ' ' + code, unit: code }
}

const parseTime = (v) => {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null
    return v < 1e11 ? v * 1000 : v
  }
  if (typeof v === 'string') {
    const s = v.trim()
    if (!s) return null
    const ms = Date.parse(s)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

const packageList = (packages) => {
  const d = packages && typeof packages === 'object' ? packages.data : undefined
  if (Array.isArray(d)) return d
  if (isPlainObject(d)) {
    for (const k of ['list', 'records', 'packages']) {
      if (Array.isArray(d[k])) return d[k]
    }
  }
  if (Array.isArray(packages)) return packages
  return []
}

const earliestExpiry = (packages, data, now) => {
  let bestMs = null
  let bestCredits = null
  const consider = (ms, credits) => {
    if (bestMs === null || ms < bestMs) {
      bestMs = ms
      bestCredits = credits
    }
  }
  for (const p of packageList(packages)) {
    if (!isPlainObject(p)) continue
    const rem = num(p.remainingCredit)
    const at = parseTime(p.expireTime)
    if (rem !== null && rem > 0 && at !== null) consider(at, rem)
  }
  if (bestMs !== null) return { at: new Date(bestMs).toISOString(), credits: bestCredits }
  const active = isPlainObject(data) && Array.isArray(data.activePackages) ? data.activePackages : []
  for (const p of active) {
    if (!isPlainObject(p)) continue
    const rem = num(p.remainingCredit)
    const days = num(p.expireDays)
    if (rem !== null && rem > 0 && days !== null && days > 0) consider(now + days * 86400000, rem)
  }
  if (bestMs !== null) return { at: new Date(bestMs).toISOString(), credits: bestCredits }
  const days = isPlainObject(data) ? num(data.nearestExpireDays) : null
  if (days !== null && days > 0) return { at: new Date(now + days * 86400000).toISOString(), credits: null }
  return { at: null, credits: null }
}

const usageError = (message) => ({ windows: [], error: message, signIn: 'kept' })

const buildPackageWindows = (data, packages, now) => {
  const active = isPlainObject(data) && Array.isArray(data.activePackages) ? data.activePackages : []
  if (!active.length) return []
  const detailed = packageList(packages)
  const out = []
  for (const p of active) {
    if (!isPlainObject(p)) continue
    const pTotal = num(p.totalCredit)
    const pRemain = num(p.remainingCredit)
    const pUsed =
      num(p.usedCredit) ?? (pTotal !== null && pRemain !== null ? Math.max(0, pTotal - pRemain) : null)
    if (pTotal === null && pRemain === null) continue
    const name = text(p.packageDisplayName) || text(p.packageName) || text(p.packageCode) || 'Credits 套餐'
    const w = { name, unit: 'credits', aside: true }
    if (pTotal !== null && pTotal > 0 && pUsed !== null) {
      w.used = Math.max(0, Math.round((pUsed / pTotal) * 1000) / 10)
      w.amount = pUsed
      w.limit = pTotal
    }
    if (pRemain !== null && pTotal !== null) {
      w.display = `${fmtNum(pRemain)} / ${fmtNum(pTotal)} credits left`
    } else if (pRemain !== null) {
      w.display = `${fmtNum(pRemain)} credits left`
    } else if (pTotal !== null) {
      w.display = `${fmtNum(pTotal)} credits`
    }
    const matched = detailed.find(
      (d) =>
        isPlainObject(d) &&
        ((p.packageId && d.packageId === p.packageId) ||
          (p.id && d.id === p.id) ||
          (p.packageCode && d.packageCode === p.packageCode) ||
          (text(d.packageDisplayName) && text(d.packageDisplayName) === name)),
    )
    const expireMs = parseTime(p.expireTime) ?? (matched ? parseTime(matched.expireTime) : null)
    if (expireMs !== null) {
      w.runsOutAt = new Date(expireMs).toISOString()
    } else {
      const expireDays = num(p.expireDays)
      if (expireDays !== null && expireDays > 0) {
        w.runsOutAt = new Date(now + expireDays * 86400000).toISOString()
      }
    }
    out.push(w)
  }
  return out
}

const buildUsage = ({ overview, packages = null, balance = null, user = '', now = Date.now() } = {}) => {
  const data = isPlainObject(overview) && isPlainObject(overview.data) ? overview.data : null
  if (!data) {
    return usageError(
      'AntDigital MaaS usage: unexpected overview response shape (missing data). · AntDigital MaaS 额度接口返回格式异常（缺少 data）。',
    )
  }
  const remaining = num(data.totalRemainingCredit)
  let consumed = num(data.totalConsumedCredit)
  let total = num(data.totalCredit)
  if (consumed === null && total !== null && remaining !== null) consumed = total - remaining
  if (total === null && consumed !== null && remaining !== null) total = consumed + remaining
  if (total === null || remaining === null || consumed === null) {
    return usageError(
      'AntDigital MaaS usage: unexpected overview response shape (missing credit numbers). · AntDigital MaaS 额度接口返回格式异常（缺少额度数值）。',
    )
  }
  const credits = { name: 'Credits' }
  if (total > 0) {
    credits.used = Math.max(0, Math.round((consumed / total) * 1000) / 10)
    credits.amount = consumed
    credits.limit = total
    credits.unit = 'credits'
  }
  credits.display = `${fmtNum(remaining)} / ${fmtNum(total)} credits left`
  const exp = earliestExpiry(packages, data, now)
  if (exp.at) credits.runsOutAt = exp.at
  if (exp.at && exp.credits !== null) credits.runsOut = exp.credits
  const windows = [credits]
  const balData = isPlainObject(balance) && isPlainObject(balance.data) ? balance.data : null
  if (balData) {
    const money = formatMoney(balData.balance, balData.currencyValue)
    if (money) {
      windows.push({ name: 'Balance', balance: money.balance, balanceText: money.text, unit: money.unit, aside: true })
    }
  }
  const monthly = num(data.monthlyConsumedCredit)
  if (monthly !== null) {
    windows.push({
      name: '本月已消费 Credits',
      amount: monthly,
      unit: 'credits',
      display: `${fmtNum(monthly)} credits`,
      aside: true,
    })
  }
  for (const pw of buildPackageWindows(data, packages, now)) {
    windows.push(pw)
  }
  let plan = 'Token Plan for Agent'
  if (Array.isArray(data.activePackages)) {
    const first = data.activePackages[0]
    if (isPlainObject(first) && text(first.packageDisplayName)) plan = text(first.packageDisplayName)
  }
  const out = { plan }
  if (typeof user === 'string' && user.trim()) out.user = user.trim()
  if (exp.at) out.until = exp.at
  out.windows = windows
  out.signIn = 'renewed'
  return out
}

const verifyApiKeyAlive = async (apiKey) => {
  const key = normalizeApiKey(apiKey)
  if (!key) return { state: 'missing', status: 0 }
  const res = await fetchJson(
    LOGIN_MODELS_URL,
    { accept: 'application/json', authorization: 'Bearer ' + key, 'user-agent': SOURCE },
    TIMEOUT,
  )
  if (res.status === 401 || res.status === 403) return { state: 'invalid', status: res.status }
  if (res.ok) return { state: 'valid', status: res.status }
  return { state: 'unknown', status: res.status }
}

const buildUsageSnapshot = (usageResult, now = Date.now()) => {
  if (!isPlainObject(usageResult) || !Array.isArray(usageResult.windows) || usageResult.windows.length === 0) {
    return null
  }
  const windows = usageResult.windows
    .filter((w) => isPlainObject(w) && typeof w.name === 'string' && w.name.trim())
    .map((w) => ({ ...w }))
  if (windows.length === 0) return null
  const snap = {
    plan: text(usageResult.plan) || 'Token Plan for Agent',
    windows,
    updatedAt: new Date(now).toISOString(),
  }
  if (text(usageResult.until)) snap.until = text(usageResult.until)
  return snap
}

const buildFallbackUsage = ({ cache = null, user = '', hasCookie = true } = {}) => {
  const hasCache = isPlainObject(cache) && Array.isArray(cache.windows) && cache.windows.length > 0
  const plan = (hasCache && text(cache.plan)) || 'Token Plan for Agent'
  const windows = []
  if (hasCache) {
    for (const w of cache.windows) {
      if (!isPlainObject(w) || typeof w.name !== 'string' || !w.name.trim()) continue
      const copy = { ...w }
      if (copy.name === 'Credits' && typeof copy.display === 'string' && copy.display && !/cached|缓存/i.test(copy.display)) {
        copy.display = `${copy.display} (缓存)`
      }
      windows.push(copy)
    }
  }
  windows.push({
    name: hasCookie ? '控制台 Cookie' : '额度读数',
    display: hasCookie ? MSG_COOKIE_EXPIRED_ASIDE : MSG_NO_COOKIE_ASIDE,
    aside: true,
  })
  const out = { plan }
  if (typeof user === 'string' && user.trim()) out.user = user.trim()
  if (hasCache && text(cache.until)) out.until = text(cache.until)
  out.windows = windows
  out.signIn = 'renewed'
  return out
}

const NON_CHAT_PATTERNS = [
  /embed/,
  /rerank/,
  /tts/,
  /asr/,
  /audio/,
  /image/,
  /video/,
  /t2i/,
  /t2v/,
  /i2v/,
  /r2v/,
  /decision/,
  /^happyhorse/,
  /^wan\d/,
  /^agentar_/,
]

const isNonChatModel = (id) => {
  if (typeof id !== 'string' || !id) return false
  const s = id.toLowerCase()
  return NON_CHAT_PATTERNS.some((re) => re.test(s))
}

const VISION_NAME_RE = /(^|[-_.])vl([-_.]|$)|^(?:ling-3\.2-(?:air|flash)|deepseek-v4\.1-flash|qwen4-max)/i
const REASONING_NAME_RE =
  /^(?:ling-3\.|lingsante-3\.|deepseek-(?:v4|r\d)|glm-5|kimi-k[23]|minimax-m[234]|qwen3\.|qwen4|step-3\.)/i

const catalogTypes = (catalogEntry) => {
  if (!isPlainObject(catalogEntry)) return []
  if (Array.isArray(catalogEntry.typeList)) {
    return catalogEntry.typeList.map((t) => String(t).trim().toUpperCase()).filter(Boolean)
  }
  return String(catalogEntry.type || '')
    .split(/[\s,]+/)
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean)
}

const isVisionModel = (id, catalogEntry = null) => {
  if (catalogTypes(catalogEntry).includes('VISUAL_UNDERSTANDING')) return true
  return typeof id === 'string' && VISION_NAME_RE.test(id)
}

const isReasoningModel = (id) => typeof id === 'string' && REASONING_NAME_RE.test(id)

const isChatModel = (id, catalogEntry = null) => {
  if (typeof id !== 'string' || !id.trim()) return false
  if (isNonChatModel(id)) return false
  if (isH3VideoModel(id)) return false
  if (isPlainObject(catalogEntry)) {
    const compat = catalogEntry.modelProtocolCompatibility
    if (isPlainObject(compat)) {
      if (compat.openai_chat_completions === true) return true
      if (compat.openai_chat_completions === false && compat['System One'] === true) return false
      const anyProtocolEnabled = Object.values(compat).some((v) => v === true)
      if (compat.openai_chat_completions === false && anyProtocolEnabled) return false
    }
    const type = String(catalogEntry.type || '').trim().toUpperCase()
    if (['VIDEO_GENERATE', 'IMAGE_GENERATE', 'AUDIO_GENERATE'].includes(type)) return false
    if (['TEXT_GENERATE', 'CODE_GENERATE', 'VISUAL_UNDERSTANDING'].includes(type)) return true
  }
  return true
}

const positiveNum = (v) => {
  const n = num(v)
  return n !== null && n > 0 ? n : null
}

const releaseDateOf = (r) => {
  const created = typeof r.created_at === 'string' ? r.created_at : ''
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(created)
  if (dateMatch) return dateMatch[1]
  const ts = positiveNum(r.created)
  if (ts !== null) {
    const ms = ts < 1e11 ? ts * 1000 : ts
    const d = new Date(ms)
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10)
  }
  return ''
}

const modelFromRow = (row, { catalogEntry = null, isFree = false } = {}) => {
  const r = isPlainObject(row) ? row : {}
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const display =
    (typeof r.display_name === 'string' && r.display_name.trim()) ||
    (isPlainObject(catalogEntry) && typeof catalogEntry.displayName === 'string' && catalogEntry.displayName.trim()) ||
    ''
  const vl = isVisionModel(id, catalogEntry)
  const reasoning = isReasoningModel(id)
  const out = {
    id,
    name: display || id,
    api: { id, url: CHAT_BASE, npm: NPM },
    status: 'active',
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: {
      context:
        positiveNum(r.max_input_tokens ?? r.context_length ?? r.context_window ?? catalogEntry?.contextLength) ??
        DEFAULT_CONTEXT,
      output:
        positiveNum(r.max_tokens ?? r.max_output_tokens ?? r.max_output ?? catalogEntry?.maxCompletionTokens ?? catalogEntry?.maxTokens) ??
        DEFAULT_OUTPUT,
    },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: vl,
      toolcall: true,
      input: { text: true, image: vl, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: releaseDateOf(r),
    variants: {},
  }
  if (isFree) {
    out.free = true
    out.tag = '限时免费'
  }
  return out
}

const videoModelFromRow = (row, { catalogEntry = null, isFree = false } = {}) => {
  const r = isPlainObject(row) ? row : {}
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const spec = specOf(id)
  const display =
    (typeof r.display_name === 'string' && r.display_name.trim()) ||
    (isPlainObject(catalogEntry) && typeof catalogEntry.displayName === 'string' && catalogEntry.displayName.trim()) ||
    spec.name ||
    id
  const out = {
    id,
    name: display,
    api: { id, url: CHAT_BASE, npm: NPM },
    status: 'active',
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 0, output: 0 },
    modalities: { input: ['text', 'image'], output: ['video'] },
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: true,
      toolcall: false,
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: false, image: false, audio: false, video: true, pdf: false },
      interleaved: false,
    },
    release_date: releaseDateOf(r),
    variants: {},
  }
  if (isFree) {
    out.free = true
    out.tag = '限时免费'
  }
  return out
}

const modelsFromList = (body, { catalogMap = null, freeSet = null } = {}) => {
  const list = isPlainObject(body) && Array.isArray(body.data) ? body.data : []
  const collected = new Map()
  for (const row of list) {
    if (!isPlainObject(row)) continue
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!id || collected.has(id)) continue
    const lower = id.toLowerCase()
    const catalogEntry = catalogMap instanceof Map ? catalogMap.get(lower) || null : null
    const isFree = freeSet instanceof Set ? freeSet.has(lower) : false
    if (isH3VideoModel(id)) {
      collected.set(id, videoModelFromRow({ ...row, id }, { catalogEntry, isFree }))
    } else if (isChatModel(id, catalogEntry)) {
      collected.set(id, modelFromRow({ ...row, id }, { catalogEntry, isFree }))
    }
  }
  const ordered = {}
  for (const featured of FEATURED_MODELS) {
    if (collected.has(featured)) ordered[featured] = collected.get(featured)
  }
  for (const [id, entry] of collected) {
    if (!(id in ordered)) ordered[id] = entry
  }
  return ordered
}

const fetchPublicCatalog = async ({ freeOnly = false } = {}) => {
  const map = new Map()
  for (let page = 1; page <= 10; page++) {
    const url = new URL(PUBLIC_CATALOG_URL)
    if (freeOnly) url.searchParams.set('free', 'true')
    url.searchParams.set('page', String(page))
    url.searchParams.set('pageSize', '100')
    const res = await fetchJson(url.toString(), { accept: 'application/json', 'user-agent': SOURCE }, TIMEOUT)
    if (res.networkError || !res.ok || !isPlainObject(res.body)) return null
    if (res.body.success === false) return null
    const data = isPlainObject(res.body.data) ? res.body.data : res.body
    const items = Array.isArray(data.items) ? data.items : []
    for (const item of items) {
      if (!isPlainObject(item)) continue
      const name = text(item.name).toLowerCase()
      if (name) map.set(name, item)
    }
    const total = num(data.total)
    if (!items.length || (total !== null && page * 100 >= total)) break
  }
  return map
}

const fetchCatalogEnrichment = async () => {
  const [allMap, freeMap] = await Promise.all([
    fetchPublicCatalog({ freeOnly: false }).catch(() => null),
    fetchPublicCatalog({ freeOnly: true }).catch(() => null),
  ])
  if (freeMap instanceof Map) {
    lastGoodFreeNames = new Set(freeMap.keys())
  }
  return {
    catalogMap: allMap instanceof Map ? allMap : new Map(),
    freeSet: freeMap instanceof Map ? new Set(freeMap.keys()) : new Set(lastGoodFreeNames),
  }
}

const msgModelsRejected = (status) =>
  `AntDigital MaaS: the API Key was rejected (HTTP ${status}). Sign in again with a valid API key. · AntDigital MaaS API Key 被拒绝（HTTP ${status}），请重新登录并填写有效的 API Key。`

const fetchPrimaryModels = async (key, headers) => {
  const rows = []
  const seenCursors = new Set()
  let url = MODELS_URL
  for (let page = 0; page < MAX_MODEL_PAGES; page++) {
    const res = await fetchJson(url, headers, TIMEOUT)
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error(scrub(msgModelsRejected(res.status), [key])), { signIn: 'expired' })
    }
    if (res.networkError || !res.ok || !isPlainObject(res.body) || !Array.isArray(res.body.data)) {
      const why = res.networkError ? 'network error' : res.ok ? 'unexpected response shape' : `HTTP ${res.status}`
      return { ok: false, reason: `/v1/models failed (${why})`, rows: [] }
    }
    rows.push(...res.body.data)
    const hasMore = res.body.has_more === true
    const lastId = typeof res.body.last_id === 'string' ? res.body.last_id.trim() : ''
    if (!hasMore || !lastId || seenCursors.has(lastId)) break
    seenCursors.add(lastId)
    url = MODELS_URL + '&after_id=' + encodeURIComponent(lastId)
  }
  return { ok: true, reason: '', rows }
}

const fetchCompatModels = async (key, headers) => {
  const res = await fetchJson(COMPAT_MODELS_URL, headers, TIMEOUT)
  if (res.status === 401 || res.status === 403) {
    throw Object.assign(new Error(scrub(msgModelsRejected(res.status), [key])), { signIn: 'expired' })
  }
  if (res.networkError || !res.ok || !isPlainObject(res.body) || !Array.isArray(res.body.data)) {
    const why = res.networkError ? 'network error' : res.ok ? 'unexpected response shape' : `HTTP ${res.status}`
    return { ok: false, reason: `/compatible-mode/v1/models failed (${why})`, rows: [] }
  }
  return { ok: true, reason: '', rows: res.body.data }
}

const fallbackModels = (prev, why) => {
  const out = isPlainObject(prev) ? { ...prev } : {}
  out[FELL_BACK] = true
  out[FELL_BACK_WHY] = why
  return out
}

const models = async (provider, ctx) => {
  const prev = provider && typeof provider === 'object' && provider.models !== undefined ? provider.models : {}
  const key = normalizeApiKey(ctx && ctx.auth && ctx.auth.key)
  if (!key) return prev
  const headers = { accept: 'application/json', authorization: 'Bearer ' + key, 'user-agent': SOURCE }

  let rows = null
  let failWhy = ''
  const primary = await fetchPrimaryModels(key, headers)
  if (primary.ok && primary.rows.length > 0) {
    rows = primary.rows
  } else {
    const compat = await fetchCompatModels(key, headers)
    if (compat.ok && compat.rows.length > 0) {
      rows = compat.rows
    } else if (primary.ok) {
      rows = []
      failWhy = 'AntDigital MaaS returned an empty model list'
    } else {
      failWhy = `AntDigital MaaS models unavailable (${primary.reason}; ${compat.reason})`
    }
  }

  if (!rows || rows.length === 0) {
    return fallbackModels(prev, failWhy || 'AntDigital MaaS returned no usable models')
  }

  const { catalogMap, freeSet } = await fetchCatalogEnrichment()
  const built = modelsFromList({ data: rows }, { catalogMap, freeSet })
  if (Object.keys(built).length > 0) return built
  return fallbackModels(prev, 'AntDigital MaaS returned no chat or supported video models')
}

const MSG_USAGE_NO_COOKIE =
  'AntDigital MaaS usage: no console Cookie saved — sign in again with a fresh cookie. · AntDigital MaaS 未保存控制台 Cookie，请重新登录并粘贴新的 Cookie。'

const MSG_USAGE_UNREACHABLE =
  'AntDigital MaaS usage: could not reach the console (network error). · AntDigital MaaS 无法连接控制台获取额度（网络错误），请稍后重试。'

const MSG_USAGE_NO_TENANT =
  'AntDigital MaaS usage: the console profile returned no tenant id. · AntDigital MaaS 控制台用户信息未包含 tenantId。'

const msgUsageStatus = (status) =>
  `AntDigital MaaS usage: the console returned HTTP ${status}. · AntDigital MaaS 控制台接口返回 HTTP ${status}。`

const consoleHeaders = (cookie) => ({
  accept: 'application/json',
  cookie,
  referer: REFERER,
  'user-agent': BROWSER_UA,
})

const makeUsage = (authClient) => async (getAuth) => {
  let auth = null
  try {
    auth = typeof getAuth === 'function' ? await getAuth() : null
  } catch {
    auth = null
  }
  const meta =
    auth && typeof auth === 'object' && auth.metadata && typeof auth.metadata === 'object' ? auth.metadata : {}
  const apiKey = normalizeApiKey(auth && auth.key)
  let activeCookie = typeof meta.cookie === 'string' ? meta.cookie.trim() : ''
  let cookieRotated = false
  const secrets = [activeCookie, apiKey, typeof meta.tenantId === 'string' ? meta.tenantId : '']
  let tenantId = typeof meta.tenantId === 'string' ? meta.tenantId.trim() : ''
  const hasAccountId = Boolean(auth && typeof auth.accountId === 'string' && auth.accountId.trim())
  const hasMetaEmail = Boolean(typeof meta.email === 'string' && meta.email.trim())
  let user =
    (typeof meta.user === 'string' && meta.user.trim()) ||
    (typeof meta.email === 'string' && meta.email.trim()) ||
    (auth && typeof auth.accountId === 'string' && auth.accountId.trim()) ||
    ''
  const cache = isPlainObject(meta.usageCache) ? meta.usageCache : null

  const persistAuth = async ({ accountId = '', snapshot = null } = {}) => {
    if (!auth || !authClient || typeof authClient.set !== 'function') return
    const nextAuth = {
      ...auth,
      ...(accountId ? { accountId } : {}),
      ...(tenantId ? { uid: tenantId } : {}),
      metadata: {
        ...meta,
        ...(activeCookie ? { cookie: activeCookie } : {}),
        ...(tenantId ? { tenantId } : {}),
        ...(accountId ? { email: accountId } : {}),
        ...(user ? { user } : {}),
        ...(snapshot ? { usageCache: snapshot } : {}),
      },
    }
    try {
      await authClient.set({ path: { id: ID }, body: nextAuth })
    } catch {
      /* best-effort persistence */
    }
  }

  const consoleGet = async (url, timeoutMs) => {
    const res = await fetchJson(url, consoleHeaders(activeCookie), timeoutMs, { redirect: 'manual' })
    const merged = mergeSetCookies(activeCookie, res.setCookies)
    if (merged.changed) {
      activeCookie = merged.cookie
      cookieRotated = true
      secrets.push(activeCookie)
    }
    return res
  }

  const handleCookieUnavailable = async (hasCookie) => {
    if (cookieRotated) await persistAuth()
    const keyRes = await verifyApiKeyAlive(apiKey)
    if (keyRes.state === 'invalid') {
      return { windows: [], error: boundedError(msgBadKey(keyRes.status), secrets), signIn: 'expired' }
    }
    if (keyRes.state === 'valid') {
      const displayUser = accountDisplayName(user, tenantId) || user
      return buildFallbackUsage({ cache, user: displayUser, hasCookie })
    }
    if (keyRes.state === 'missing') {
      return {
        windows: [],
        error: boundedError(hasCookie ? MSG_EXPIRED : MSG_USAGE_NO_COOKIE, secrets),
        signIn: hasCookie ? 'expired' : 'kept',
      }
    }
    return {
      windows: [],
      error: boundedError(hasCookie ? MSG_COOKIE_EXPIRED_KEEP : MSG_USAGE_NO_COOKIE, secrets),
      signIn: 'kept',
    }
  }

  if (!activeCookie) {
    if (!apiKey) {
      return { windows: [], error: boundedError(MSG_USAGE_NO_COOKIE, secrets), signIn: 'kept' }
    }
    return handleCookieUnavailable(false)
  }

  if (!tenantId) {
    const info = await consoleGet(CONSOLE_BASE + USER_INFO_PATH, USAGE_TIMEOUT)
    if (isExpired(info.status, info.body) || isHtmlLoginPage(info)) {
      return handleCookieUnavailable(true)
    }
    if (info.networkError) {
      if (cookieRotated) await persistAuth()
      return { windows: [], error: boundedError(MSG_USAGE_UNREACHABLE, secrets), signIn: 'kept' }
    }
    if (!info.ok) {
      if (cookieRotated) await persistAuth()
      return { windows: [], error: boundedError(msgUsageStatus(info.status), secrets), signIn: 'kept' }
    }
    tenantId = findTenantId(info.body)
    if (!user) user = maskedUserLabel(info.body)
    if (!tenantId) {
      if (cookieRotated) await persistAuth()
      return { windows: [], error: boundedError(MSG_USAGE_NO_TENANT, secrets), signIn: 'kept' }
    }
  }

  const base = CONSOLE_BASE + '/api/v1/tenants/' + encodeURIComponent(tenantId)
  const ov = await consoleGet(base + '/credit/plan/overview', USAGE_TIMEOUT)
  if (isExpired(ov.status, ov.body) || isHtmlLoginPage(ov)) {
    return handleCookieUnavailable(true)
  }
  if (ov.networkError) {
    if (cookieRotated) await persistAuth()
    return { windows: [], error: boundedError(MSG_USAGE_UNREACHABLE, secrets), signIn: 'kept' }
  }
  if (!ov.ok) {
    if (cookieRotated) await persistAuth()
    return { windows: [], error: boundedError(msgUsageStatus(ov.status), secrets), signIn: 'kept' }
  }
  const [pk, bal] = await Promise.all([
    consoleGet(base + '/credit/plan/packages', USAGE_TIMEOUT),
    consoleGet(base + '/balance', USAGE_TIMEOUT),
  ])
  const accountId = accountDisplayName(user, tenantId)
  const packagesBody = pk && pk.ok ? pk.body : null
  const balanceBody = bal && bal.ok ? bal.body : null
  const now = Date.now()
  const result = buildUsage({ overview: ov.body, packages: packagesBody, balance: balanceBody, user: accountId || user, now })
  const snapshot = !result.error ? buildUsageSnapshot(result, now) : null
  const needBackfill = Boolean(accountId && (!hasAccountId || !hasMetaEmail))
  const prevCacheJson = cache ? JSON.stringify({ plan: cache.plan, until: cache.until, windows: cache.windows }) : ''
  const nextCacheJson = snapshot ? JSON.stringify({ plan: snapshot.plan, until: snapshot.until, windows: snapshot.windows }) : ''
  const needCacheSave = Boolean(snapshot && prevCacheJson !== nextCacheJson)
  if (needBackfill || needCacheSave || cookieRotated) {
    await persistAuth({ accountId, snapshot })
  }
  return result
}

export const AntdigitalAuthPlugin = async (input) => ({
  config,
  auth: {
    provider: ID,
    icon: ICON,
    keysUrl: LOGIN_PAGE_URL,
    methods: [loginMethod, makeBrowserMethod()],
    loader,
    usage: makeUsage(input && input.client && input.client.auth),
  },
  provider: {
    id: ID,
    models,
  },
})

export const _internal = {
  ID,
  DISPLAY_NAME,
  NPM,
  CHAT_BASE,
  COMPAT_MODELS_URL,
  CONSOLE_BASE,
  PUBLIC_CATALOG_URL,
  MODELS_URL,
  DEFAULT_CONTEXT,
  DEFAULT_OUTPUT,
  FELL_BACK,
  FELL_BACK_WHY,
  FEATURED_MODELS,
  normalizeApiKey,
  normalizeCookie,
  mergeSetCookies,
  scrub,
  isExpired,
  findTenantId,
  findUserId,
  maskedUserLabel,
  formatMoney,
  buildUsage,
  buildUsageSnapshot,
  buildFallbackUsage,
  verifyApiKeyAlive,
  completeStream,
  makePluginFetch,
  selectPlanKey,
  fetchPlanApiKey,
  isNonChatModel,
  isVisionModel,
  isReasoningModel,
  isChatModel,
  isH3VideoModel,
  modelFromRow,
  videoModelFromRow,
  modelsFromList,
  resetPublicCatalogCache,
  ICON,
  browserAuthorizeFlow,
  makeBrowserMethod,
}
