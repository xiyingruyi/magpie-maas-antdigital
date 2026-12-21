// P2: MiniMax H3 视频生成协议转译单元测试（全离线 stub）
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AntdigitalAuthPlugin } from '../index.mjs'
import {
  buildVideoBody,
  decodeVendorId,
  encodeVendorId,
  isH3VideoModel,
  mapTaskStatus,
} from '../video.mjs'
import { J, withFetch } from './helpers.mjs'

const hooks = await AntdigitalAuthPlugin({})
const KEY = 'SYNTHETIC_VIDEO_KEY_99'

test('P2: isH3VideoModel 识别 H3 视频模型并排除 H3 图像模型', () => {
  assert.strictEqual(isH3VideoModel('minimax-h3'), true)
  assert.strictEqual(isH3VideoModel('minimax-h3-fast'), true)
  assert.strictEqual(isH3VideoModel('minimax-h3-lite'), true)
  assert.strictEqual(isH3VideoModel('minimax-h3-max'), true)
  assert.strictEqual(isH3VideoModel('minimax-h3-highspeed'), true)
  assert.strictEqual(isH3VideoModel('minimax-h3-image'), false)
  assert.strictEqual(isH3VideoModel('minimax-m2.5'), false)
  assert.strictEqual(isH3VideoModel('wan2.7-t2v'), false)
})

test('P2: encodeVendorId / decodeVendorId 往返编码与裸 ID 兼容', () => {
  const id = encodeVendorId('task-12345', 'minimax-h3-fast')
  assert.ok(id.startsWith('h3_'))
  assert.deepStrictEqual(decodeVendorId(id), { taskId: 'task-12345', model: 'minimax-h3-fast' })
  assert.deepStrictEqual(decodeVendorId('raw_task_99'), { taskId: 'raw_task_99', model: '' })
  assert.strictEqual(decodeVendorId('bad/id?x=1'), null)
})

test('P2: buildVideoBody 映射提示词、分辨率/比例、时长钳位、首尾帧与 minimax-h3-fast 默认 style', () => {
  const b1 = buildVideoBody('minimax-h3', { prompt: 'a cat running', size: '1920x1080', seconds: 20 })
  assert.strictEqual(b1.model, 'minimax-h3')
  assert.strictEqual(b1.resolution, '2K')
  assert.strictEqual(b1.ratio, '16:9')
  assert.strictEqual(b1.duration, 15, '超过 maxSeconds 应钳位到 15')
  assert.deepStrictEqual(b1.content, [{ type: 'text', text: 'a cat running' }])

  const fast = buildVideoBody('minimax-h3-fast', { prompt: 'sunset', seconds: 2 })
  assert.strictEqual(fast.duration, 4, '低于 minSeconds 应钳位到 4')
  assert.strictEqual(fast.style, 'style1', 'minimax-h3-fast 必须自动补齐 style1')

  // 首尾帧模式不强制 ratio
  const framed = buildVideoBody('minimax-h3', {
    prompt: 'zoom in',
    input_reference: 'data:image/png;base64,AAA',
    last_frame: 'data:image/png;base64,BBB',
  })
  assert.strictEqual(framed.ratio, undefined)
  assert.strictEqual(framed.content.length, 3)
  assert.strictEqual(framed.content[1].role, 'first_frame')
  assert.strictEqual(framed.content[2].role, 'last_frame')

  // 首尾帧与参考图互斥
  assert.throws(
    () =>
      buildVideoBody('minimax-h3', {
        prompt: 'both',
        input_reference: 'data:image/png;base64,AAA',
        reference_images: ['data:image/png;base64,BBB'],
      }),
    /not both|二选一/,
  )

  // 超过 9 张参考图报错
  assert.throws(
    () =>
      buildVideoBody('minimax-h3', {
        prompt: 'too many',
        reference_images: Array.from({ length: 10 }, (_, i) => `data:image/png;base64,${i}`),
      }),
    /9/,
  )
})

test('P2: mapTaskStatus 覆盖常见状态映射', () => {
  assert.strictEqual(mapTaskStatus('queued'), 'queued')
  assert.strictEqual(mapTaskStatus('Preparing'), 'queued')
  assert.strictEqual(mapTaskStatus('running'), 'in_progress')
  assert.strictEqual(mapTaskStatus('SUCCEEDED'), 'completed')
  assert.strictEqual(mapTaskStatus('expired'), 'failed')
})

test('P2: loader.fetch 完整端到端视频流（POST /v1/videos → GET /v1/videos/{id} → GET /v1/videos/{id}/content）', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
  let capturedCreateBody = null

  await withFetch(
    [
      [
        '/v2/video_generation',
        (rec) => {
          assert.strictEqual(rec.method, 'POST')
          assert.strictEqual(rec.headers.get('authorization'), 'Bearer ' + KEY)
          return J(200, { task_id: 'T-H3-001' })
        },
      ],
      [
        '/v2/query/video_generation/T-H3-001',
        (rec) => {
          assert.strictEqual(rec.method, 'GET')
          assert.strictEqual(rec.headers.get('authorization'), 'Bearer ' + KEY)
          return J(200, {
            task_id: 'T-H3-001',
            status: 'succeeded',
            model: 'minimax-h3-fast',
            duration: 5,
            content: { url: 'https://cdn.example.invalid/out.mp4?sig=abc' },
          })
        },
      ],
      [
        'https://cdn.example.invalid/out.mp4',
        (rec) => {
          assert.strictEqual(rec.headers.get('authorization'), null, '下载预签名 MP4 绝不携带 AntDigital API Key')
          return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '8' } })
        },
      ],
    ],
    async () => {
      // 1) 创建视频任务
      const createRes = await loaded.fetch('https://maas-api.antdigital.com/v1/videos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'minimax-h3-fast', prompt: 'neon rain', size: '1280x720', seconds: 5 }),
      })
      assert.strictEqual(createRes.status, 200)
      const created = await createRes.json()
      assert.strictEqual(created.object, 'video')
      assert.strictEqual(created.status, 'queued')
      assert.strictEqual(created.model, 'minimax-h3-fast')
      assert.ok(created.id.startsWith('h3_'))
      capturedCreateBody = created

      // 2) 轮询视频状态
      const pollRes = await loaded.fetch(`https://maas-api.antdigital.com/v1/videos/${encodeURIComponent(created.id)}`, {
        method: 'GET',
      })
      assert.strictEqual(pollRes.status, 200)
      const polled = await pollRes.json()
      assert.strictEqual(polled.status, 'completed')
      assert.strictEqual(polled.progress, 100)
      assert.strictEqual(polled.seconds, '5')

      // 3) 下载 MP4 内容
      const contentRes = await loaded.fetch(
        `https://maas-api.antdigital.com/v1/videos/${encodeURIComponent(created.id)}/content`,
        { method: 'GET' },
      )
      assert.strictEqual(contentRes.status, 200)
      assert.strictEqual(contentRes.headers.get('content-type'), 'video/mp4')
      const buf = new Uint8Array(await contentRes.arrayBuffer())
      assert.deepStrictEqual(buf, mp4Bytes)
    },
  )
  assert.ok(capturedCreateBody)
})

test('P2: MiniMax base_resp 非零错误码与未就绪下载返回正确 HTTP 状态', async () => {
  const loaded = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
  const vid = encodeVendorId('T-ERR-1', 'minimax-h3')

  await withFetch(
    [
      ['/v2/video_generation', () => J(200, { base_resp: { status_code: 1008, status_msg: 'insufficient balance' } })],
      ['/v2/query/video_generation/T-ERR-1', () => J(200, { status: 'running', progress: 42 })],
    ],
    async () => {
      const failCreate = await loaded.fetch('https://maas-api.antdigital.com/v1/videos', {
        method: 'POST',
        body: JSON.stringify({ model: 'minimax-h3', prompt: 'test' }),
      })
      assert.strictEqual(failCreate.status, 502)
      const errJson = await failCreate.json()
      assert.match(errJson.error.message, /insufficient balance.*1008/)

      const notReady = await loaded.fetch(`https://maas-api.antdigital.com/v1/videos/${encodeURIComponent(vid)}/content`)
      assert.strictEqual(notReady.status, 409)
    },
  )
})
