// MiniMax H3 video generation translation layer for AntDigital MaaS (蚂蚁数科 MaaS).
// Translates OpenAI-compatible Videos API requests from Magpie gateway into
// DTMaaS's MiniMax-style async video generation endpoints:
//   POST /v1/videos             -> POST https://maas-api.antdigital.com/v2/video_generation
//   GET  /v1/videos/{id}        -> GET  https://maas-api.antdigital.com/v2/query/video_generation/{task_id}
//   GET  /v1/videos/{id}/content -> stream MP4 from task.content.url (pre-signed, no API key)
// Zero runtime dependencies; no local state; all endpoints are constants.

import { Buffer } from 'node:buffer'

export const API_ROOT = 'https://maas-api.antdigital.com'
export const RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9']

export const H3_SPECS = {
  'minimax-h3': {
    name: 'MiniMax H3',
    resolutions: ['768P', '480P', '2K'],
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
  },
  'minimax-h3-fast': {
    name: 'MiniMax H3 Fast',
    resolutions: ['768P', '480P'],
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
    required: { style: 'style1' },
  },
  'minimax-h3-lite': {
    name: 'MiniMax H3 Lite',
    resolutions: ['480P', '768P'],
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
  },
  'minimax-h3-max': {
    name: 'MiniMax H3 Max',
    resolutions: ['480P', '768P'],
    minSeconds: 5,
    maxSeconds: 15,
    defaultSeconds: 5,
  },
  'minimax-h3-highspeed': {
    name: 'MiniMax H3 Highspeed',
    resolutions: ['480P', '768P'],
    minSeconds: 4,
    maxSeconds: 15,
    defaultSeconds: 5,
  },
}

const DEFAULT_SPEC = H3_SPECS['minimax-h3']
export const PASSTHROUGH_FIELDS = ['style', 'generate_audio', 'prompt_expansion_mode', 'extra']

class BadRequest extends Error {}

const num = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return undefined
}

export const httpStatus = (status) => {
  const n = Number(status)
  return Number.isInteger(n) && n >= 200 && n <= 599 ? n : 502
}

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status: httpStatus(status),
    headers: { 'content-type': 'application/json' },
  })

const jsonError = (status, message) =>
  jsonResponse({ error: { message: String(message || 'request failed'), type: 'antdigital_video_error' } }, status)

const readJson = async (res) => {
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { text, json }
}

export const isH3VideoModel = (id) => {
  const s = String(id || '').trim().toLowerCase()
  return /^minimax-h3(?:-|$)/.test(s) && !s.includes('image')
}

export const specOf = (model) => H3_SPECS[String(model || '').toLowerCase()] || DEFAULT_SPEC

export const encodeVendorId = (taskId, model) => {
  const payload = JSON.stringify({ t: String(taskId), m: String(model || '') })
  return 'h3_' + Buffer.from(payload, 'utf8').toString('base64url')
}

export const decodeVendorId = (id) => {
  const s = String(id || '')
  if (s.startsWith('h3_')) {
    try {
      const obj = JSON.parse(Buffer.from(s.slice(3), 'base64url').toString('utf8'))
      if (obj && typeof obj.t === 'string' && obj.t) {
        return { taskId: obj.t, model: typeof obj.m === 'string' ? obj.m : '' }
      }
    } catch {
      /* fall through */
    }
  }
  if (/^[A-Za-z0-9_-]+$/.test(s)) return { taskId: s, model: '' }
  return null
}

const asDataUrl = (v) => {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && typeof v.url === 'string') return v.url
  return ''
}

const resolutionFromSize = (size) => {
  const m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(String(size || '').trim())
  if (!m) return ''
  const short = Math.min(Number(m[1]), Number(m[2]))
  if (!(short > 0)) return ''
  if (short >= 1000) return '2K'
  if (short >= 640) return '768P'
  if (short <= 540) return '480P'
  return ''
}

const nearestRatio = (value) => {
  const m = /^(\d+(?:\.\d+)?)\s*[:x×*]\s*(\d+(?:\.\d+)?)$/i.exec(String(value || '').trim())
  if (!m) return ''
  const a = Number(m[1])
  const b = Number(m[2])
  if (!(a > 0 && b > 0)) return ''
  const want = Math.log(a / b)
  let best = ''
  let bestD = Infinity
  for (const r of RATIOS) {
    const [x, y] = r.split(':').map(Number)
    const d = Math.abs(Math.log(x / y) - want)
    if (d < bestD) {
      bestD = d
      best = r
    }
  }
  return best
}

const pickResolution = (spec, input) => {
  const asked = typeof input.resolution === 'string' ? input.resolution.trim() : ''
  if (asked) {
    const hit = spec.resolutions.find((r) => r.toLowerCase() === asked.toLowerCase())
    return hit || asked.toUpperCase()
  }
  const want = resolutionFromSize(input.size)
  if (want) {
    const hit = spec.resolutions.find((r) => r.toUpperCase() === want)
    if (hit) return hit
    if (want === '2K' || want === '480P') {
      const near = spec.resolutions.find((r) => r.toUpperCase() === '768P')
      if (near) return near
    }
  }
  return spec.resolutions[0] || '768P'
}

const pickRatio = (input) => {
  const asked = typeof input.ratio === 'string' ? input.ratio.trim() : ''
  if (asked) {
    if (/^adaptive$/i.test(asked)) return 'adaptive'
    return nearestRatio(asked) || asked
  }
  const size = typeof input.size === 'string' ? input.size.trim() : ''
  if (!size) return ''
  if (/^adaptive$/i.test(size)) return 'adaptive'
  return nearestRatio(size)
}

export const buildVideoBody = (model, input = {}) => {
  const spec = specOf(model)
  const prompt = typeof input.prompt === 'string' ? input.prompt : ''

  const frames = []
  const first = asDataUrl(input.input_reference)
  if (first) frames.push({ url: first, role: 'first_frame' })
  const last = asDataUrl(input.last_frame)
  if (last) frames.push({ url: last, role: 'last_frame' })

  const refs = (Array.isArray(input.reference_images) ? input.reference_images : []).map(asDataUrl).filter(Boolean)

  if (frames.length && refs.length) {
    throw new BadRequest(
      'MiniMax H3 accepts either first/last frame or reference_images, not both. · MiniMax H3 不能同时传首尾帧与参考图，请二选一。',
    )
  }
  if (refs.length > 9) {
    throw new BadRequest(`MiniMax H3 takes at most 9 reference images, got ${refs.length}. · MiniMax H3 最多支持 9 张参考图。`)
  }

  const content = []
  if (prompt.trim()) content.push({ type: 'text', text: prompt })
  for (const f of frames) content.push({ type: 'image_url', image_url: { url: f.url }, role: f.role })
  for (const url of refs) content.push({ type: 'image_url', image_url: { url }, role: 'reference_image' })
  if (!content.length) {
    throw new BadRequest('Missing prompt, first frame, or reference images. · 请提供视频提示词、首帧或参考图。')
  }

  let seconds = num(input.seconds) ?? num(input.duration) ?? spec.defaultSeconds
  seconds = Math.round(seconds)
  seconds = Math.min(Math.max(seconds, spec.minSeconds), spec.maxSeconds)

  const req = {
    model,
    content,
    duration: seconds,
    resolution: pickResolution(spec, input),
  }

  if (!frames.length) {
    let ratio = pickRatio(input)
    if (!ratio && (refs.length === 0 || String(model).toLowerCase() === 'minimax-h3-lite')) ratio = '16:9'
    if (ratio) req.ratio = ratio
  }

  for (const k of PASSTHROUGH_FIELDS) {
    if (input[k] !== undefined && input[k] !== null && input[k] !== '') req[k] = input[k]
  }
  for (const [k, v] of Object.entries(spec.required || {})) {
    if (req[k] === undefined) req[k] = v
  }
  return req
}

export const pickTaskId = (json) => {
  if (!json || typeof json !== 'object') return ''
  const cand =
    json.task_id ??
    json.taskId ??
    json.data?.task_id ??
    json.data?.taskId ??
    json.task?.task_id ??
    json.task?.id ??
    json.id
  return cand == null ? '' : String(cand)
}

export const pickTask = (json) => {
  if (!json || typeof json !== 'object') return null
  if (json.task && typeof json.task === 'object' && (json.task.status != null || json.task.state != null || json.task.id != null)) {
    return json.task
  }
  if (json.data && typeof json.data === 'object') {
    if (json.data.task && typeof json.data.task === 'object') return json.data.task
    if (json.data.status != null || json.data.state != null || json.data.id != null) return json.data
  }
  if (json.status != null || json.state != null) return json
  return null
}

export const taskStatusOf = (task) => String(task?.status ?? task?.state ?? task?.task_status ?? '').trim().toLowerCase()

export const mapTaskStatus = (raw) => {
  switch (String(raw || '').trim().toLowerCase()) {
    case 'queued':
    case 'pending':
    case 'preparing':
    case 'waiting':
    case 'created':
    case 'submitted':
      return 'queued'
    case 'running':
    case 'processing':
    case 'in_progress':
    case 'in-progress':
    case 'generating':
      return 'in_progress'
    case 'succeeded':
    case 'success':
    case 'completed':
    case 'complete':
    case 'done':
    case 'finished':
      return 'completed'
    case 'failed':
    case 'fail':
    case 'error':
    case 'expired':
    case 'cancelled':
    case 'canceled':
    case 'timeout':
    case 'timed_out':
      return 'failed'
    default:
      return raw ? 'in_progress' : 'queued'
  }
}

export const contentUrlOf = (task) => {
  const cand =
    task?.content?.url ??
    task?.content?.video_url ??
    task?.content?.videoUrl ??
    task?.video_url ??
    task?.videoUrl ??
    task?.output?.url ??
    task?.result?.url ??
    task?.file_url ??
    task?.url
  return typeof cand === 'string' ? cand.trim() : ''
}

export const taskErrorOf = (task) => {
  const e = task?.error
  let code = ''
  let message = ''
  if (e && typeof e === 'object') {
    code = e.code != null ? String(e.code) : ''
    message = e.message != null ? String(e.message) : ''
  } else if (typeof e === 'string') {
    message = e
  }
  if (!message) message = String(task?.error_message ?? task?.errorMessage ?? task?.fail_reason ?? task?.message ?? '')
  if (!code && task?.error_code != null) code = String(task.error_code)
  return { code, message: message || 'the video failed' }
}

export const taskModelOf = (task) => {
  const m = task?.model ?? task?.model_id ?? task?.modelId
  return typeof m === 'string' ? m : ''
}

export const miniMaxFailure = (json) => {
  const br = json && typeof json === 'object' ? json.base_resp : null
  if (!br || typeof br !== 'object' || br.status_code == null) return null
  const code = Number(br.status_code)
  if (!Number.isFinite(code) || code === 0) return null
  return {
    code: String(br.status_code),
    message: String(br.status_msg || br.status_message || `MiniMax error ${br.status_code}`),
  }
}

export const upstreamErrorText = (json, text, status) => {
  const said =
    json?.error?.message ||
    json?.error?.msg ||
    (typeof json?.error === 'string' ? json.error : '') ||
    json?.base_resp?.status_msg ||
    json?.message ||
    json?.msg ||
    ''
  const code = json?.error?.code || json?.base_resp?.status_code || json?.code || ''
  const detail = String(said || text || '').trim().slice(0, 300)
  if (detail && code !== '' && code != null && !String(detail).includes(String(code))) {
    return `${detail} (${code})`
  }
  return detail || `AntDigital MaaS HTTP ${status}`
}

const bodyText = (body) => {
  if (typeof body === 'string') return body
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString('utf8')
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8')
  return ''
}

/**
 * Match and handle OpenAI-compatible Videos API requests:
 *   POST /v1/videos
 *   GET  /v1/videos/{id}
 *   GET  /v1/videos/{id}/content
 * Returns a Response when the URL is a video route, or null otherwise.
 */
export const makeVideoHandler = ({ getKey, userAgent = 'maas-antdigital', apiRoot = API_ROOT, fetchImpl } = {}) => {
  const doFetch = (...args) => (fetchImpl || globalThis.fetch)(...args)

  const upstreamHeaders = (key) => ({
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': userAgent,
  })

  const queryTask = async (taskId, key, signal) => {
    const res = await doFetch(`${apiRoot}/v2/query/video_generation/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      headers: upstreamHeaders(key),
      redirect: 'error',
      signal,
    })
    const { text, json } = await readJson(res)
    if (!res.ok) return { error: jsonError(res.status, upstreamErrorText(json, text, res.status)) }
    const failed = miniMaxFailure(json)
    if (failed) return { error: jsonError(502, `${failed.message} (${failed.code})`) }
    const task = pickTask(json)
    if (!task) return { error: jsonError(502, `Unexpected video task response: ${text.slice(0, 200)}`) }
    return { task }
  }

  const createVideo = async (body, key, signal) => {
    const model = String(body.model || '').trim()
    if (!model) return jsonError(400, 'Missing video model (e.g. minimax-h3). · 请指定视频模型（如 minimax-h3）。')
    let upstream
    try {
      upstream = buildVideoBody(model, body)
    } catch (err) {
      if (err instanceof BadRequest) return jsonError(400, err.message)
      throw err
    }
    const res = await doFetch(`${apiRoot}/v2/video_generation`, {
      method: 'POST',
      headers: upstreamHeaders(key),
      body: JSON.stringify(upstream),
      redirect: 'error',
      signal,
    })
    const { text, json } = await readJson(res)
    if (!res.ok) return jsonError(res.status, upstreamErrorText(json, text, res.status))
    const failed = miniMaxFailure(json)
    if (failed) return jsonError(502, `${failed.message} (${failed.code})`)
    const taskId = pickTaskId(json)
    if (!taskId) return jsonError(502, `No task_id returned by AntDigital MaaS (${text.slice(0, 200)})`)
    return jsonResponse(
      {
        id: encodeVendorId(taskId, model),
        object: 'video',
        status: 'queued',
        progress: 0,
        created_at: Math.floor(Date.now() / 1000),
        model,
      },
      200,
    )
  }

  const pollVideo = async (vendorId, key, signal) => {
    const decoded = decodeVendorId(vendorId)
    if (!decoded) return jsonError(400, `Invalid video id: ${vendorId}`)
    const { task, error } = await queryTask(decoded.taskId, key, signal)
    if (error) return error
    const status = mapTaskStatus(taskStatusOf(task))
    const model = taskModelOf(task) || decoded.model || ''
    const out = { id: vendorId, object: 'video', status, progress: 0, model }
    const said = num(task.progress)
    if (said !== undefined) out.progress = Math.max(0, Math.min(100, Math.round(said)))
    else if (status === 'completed') out.progress = 100
    else if (status === 'in_progress') out.progress = 50
    const secs = num(task.duration)
    if (secs !== undefined) out.seconds = String(secs)
    if (status === 'failed') {
      const e = taskErrorOf(task)
      out.error = { code: e.code || 'failed', message: e.message }
    }
    return jsonResponse(out, 200)
  }

  const contentVideo = async (vendorId, key, signal) => {
    const decoded = decodeVendorId(vendorId)
    if (!decoded) return jsonError(400, `Invalid video id: ${vendorId}`)
    const { task, error } = await queryTask(decoded.taskId, key, signal)
    if (error) return error
    const status = mapTaskStatus(taskStatusOf(task))
    if (status === 'failed') {
      const e = taskErrorOf(task)
      return jsonError(409, `The video failed: ${e.message}${e.code ? ` (${e.code})` : ''}`)
    }
    if (status !== 'completed') {
      return jsonError(409, `The video is not ready yet: ${status}`)
    }
    const url = contentUrlOf(task)
    if (!url || !/^https?:\/\//i.test(url)) {
      return jsonError(502, 'AntDigital MaaS finished the video but returned no valid download URL')
    }
    // Pre-signed object-storage URL: do not forward the AntDigital API key.
    const res = await doFetch(url, { signal })
    if (!res.ok) return jsonError(502, `Could not download video content: HTTP ${res.status}`)
    const headers = { 'content-type': res.headers.get('content-type') || 'video/mp4' }
    const len = res.headers.get('content-length')
    if (len) headers['content-length'] = len
    return new Response(res.body, { status: 200, headers })
  }

  return async (url, init = {}) => {
    const pathname = url.pathname.replace(/\/+$/, '')
    const m = /\/videos(?:\/([^/]+))?(?:\/(content))?$/.exec(pathname)
    if (!m) return null

    const key = typeof getKey === 'function' ? await getKey() : ''
    if (!key) return jsonError(401, 'Not signed in to AntDigital MaaS: missing API Key')

    const method = String(init.method || 'GET').toUpperCase()
    const signal = init.signal

    if (!m[1]) {
      if (method !== 'POST') return jsonError(405, `${method} is not supported on /videos`)
      let body = {}
      try {
        body = JSON.parse(bodyText(init.body) || '{}')
      } catch {
        return jsonError(400, 'Request body is not valid JSON')
      }
      return createVideo(body, key, signal)
    }

    const vendorId = decodeURIComponent(m[1])
    if (m[2] === 'content') {
      if (method !== 'GET') return jsonError(405, `${method} is not supported on /videos/{id}/content`)
      return contentVideo(vendorId, key, signal)
    }
    if (method !== 'GET') return jsonError(405, `${method} is not supported on /videos/{id}`)
    return pollVideo(vendorId, key, signal)
  }
}
