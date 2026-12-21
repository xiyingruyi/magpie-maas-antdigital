// 浏览器会话加固测试：CDP pipe 传输、关窗检测、临时 profile 清理、进程树终止与残留清扫
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import {
  buildChromiumCdpArgs,
  cleanupProfileDir,
  killChildProcessTree,
  makeWindowCloseTracker,
  pipeJsonRpcConnect,
  signInWithBrowser,
  sweepStaleProfiles,
} from '../browser-login.mjs'

const tick = () => new Promise((resolve) => setImmediate(resolve))

const makePipeChild = () => {
  const toChild = new PassThrough()
  const fromChild = new PassThrough()
  const child = new EventEmitter()
  child.stdio = [null, null, null, toChild, fromChild]
  return { child, toChild, fromChild }
}

const writtenFrames = (chunks) => {
  const text = Buffer.concat(chunks).toString('utf8')
  assert.ok(text.endsWith('\0'), 'CDP pipe 帧必须以 NUL 结尾')
  return text
    .split('\0')
    .filter(Boolean)
    .map((frame) => JSON.parse(frame))
}

test('AC-33h: buildChromiumCdpArgs 使用 --remote-debugging-pipe，不包含任何调试端口参数', () => {
  const winArgs = buildChromiumCdpArgs({
    exe: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    profileDir: 'C:\\Temp\\maas-profile',
    headless: true,
    os: 'win32',
  })
  assert.ok(winArgs.includes('--remote-debugging-pipe'))
  assert.ok(winArgs.includes('--user-data-dir=C:\\Temp\\maas-profile'))
  assert.ok(winArgs.includes('--edge-skip-compat-layer-relaunch'))
  assert.ok(winArgs.includes('--headless=new'))
  assert.strictEqual(winArgs[winArgs.length - 1], 'https://maas.antdigital.com/console/apiKey')
  assert.ok(winArgs.every((a) => !a.startsWith('--remote-debugging-port') && !a.startsWith('--remote-debugging-address')))

  const macArgs = buildChromiumCdpArgs({
    exe: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    profileDir: '/tmp/maas-profile',
    headless: false,
    os: 'darwin',
  })
  assert.ok(macArgs.includes('--use-mock-keychain'))
  assert.ok(!macArgs.includes('--headless=new'))
  assert.ok(!macArgs.includes('--edge-skip-compat-layer-relaunch'))
  assert.ok(macArgs.every((a) => !a.startsWith('--remote-debugging-port')))
})

test('AC-33h: pipeJsonRpcConnect 以 JSON+NUL 分帧，支持 UTF-8 多字节跨 chunk 与多帧粘包', async () => {
  const { child, toChild, fromChild } = makePipeChild()
  const chunks = []
  toChild.on('data', (chunk) => chunks.push(chunk))
  const rpc = pipeJsonRpcConnect(child, Date.now() + 5000)

  const first = rpc.send('Browser.getVersion')
  await tick()
  const sentFirst = writtenFrames(chunks)
  assert.deepStrictEqual(sentFirst, [{ id: 1, method: 'Browser.getVersion', params: {} }])

  const frame = Buffer.from(JSON.stringify({ id: 1, result: { title: '蚂蚁数科登录 é', ok: true } }) + '\0', 'utf8')
  const splitAt = frame.indexOf(Buffer.from('蚂', 'utf8')) + 1
  fromChild.write(frame.subarray(0, splitAt))
  await tick()
  fromChild.write(frame.subarray(splitAt))
  assert.deepStrictEqual(await first, { title: '蚂蚁数科登录 é', ok: true })

  chunks.length = 0
  const second = rpc.send('One')
  const third = rpc.send('Two')
  await tick()
  const sentMore = writtenFrames(chunks)
  assert.deepStrictEqual(
    sentMore.map((m) => m.method),
    ['One', 'Two'],
  )
  const one = JSON.stringify({ id: sentMore[0].id, result: { n: 1 } })
  const two = JSON.stringify({ id: sentMore[1].id, error: { message: 'boom' } })
  fromChild.write(one + '\0' + two + '\0')
  assert.deepStrictEqual(await second, { n: 1 })
  await assert.rejects(third, /boom/)

  const pending = rpc.send('Never')
  child.emit('exit', 1)
  await assert.rejects(pending, /closed/)
  rpc.close()
})

test('AC-33h: pipeJsonRpcConnect 在子进程 spawn 错误/读流结束时拒绝 pending 且 send 立即拒绝', async () => {
  const { child, fromChild } = makePipeChild()
  const rpc = pipeJsonRpcConnect(child, Date.now() + 5000)
  const pending = rpc.send('Pending')
  fromChild.end()
  await assert.rejects(pending, /closed/)
  await assert.rejects(rpc.send('AfterClose'), /closed/)

  const second = makePipeChild()
  const rpc2 = pipeJsonRpcConnect(second.child, Date.now() + 5000)
  const pending2 = rpc2.send('Pending2')
  second.child.emit('error', new Error('spawn failed'))
  await assert.rejects(pending2, /closed/)
})

test('AC-33h: makeWindowCloseTracker 连续 N 次空窗口才判关闭，BiDi 宽限期不误判', () => {
  const cdp = makeWindowCloseTracker({ requiredMisses: 2 })
  cdp.markSeen()
  assert.strictEqual(cdp.observe(1), false)
  assert.strictEqual(cdp.observe(0), false)
  assert.strictEqual(cdp.observe(0), true)
  assert.strictEqual(cdp.observe(1), false)

  const bidi = makeWindowCloseTracker({ graceMs: 8000, startedAt: 1000, requiredMisses: 2 })
  assert.strictEqual(bidi.observe(0, 2000), false)
  assert.strictEqual(bidi.observe(0, 9001), false)
  assert.strictEqual(bidi.observe(0, 10000), true)
})

test('AC-33h: signInWithBrowser 发现窗口已关闭立即 cancelled 并关闭清理，不等超时', async () => {
  let closeCalls = 0
  let windowChecks = 0
  const startedAt = Date.now()
  await assert.rejects(
    signInWithBrowser({
      validate: async () => ({ ok: true }),
      timeoutMs: 60000,
      openSession: async () => ({
        getCookies: async () => [],
        isClosed: () => false,
        isWindowClosed: async () => {
          windowChecks++
          return true
        },
        close: async () => {
          closeCalls++
        },
      }),
    }),
    (e) => {
      assert.strictEqual(e.cancelled, true)
      assert.match(e.message, /浏览器窗口被关闭了|window was closed/i)
      return true
    },
  )
  assert.strictEqual(windowChecks, 1)
  assert.strictEqual(closeCalls, 1)
  assert.ok(Date.now() - startedAt < 2000)
})

test('AC-33h: cleanupProfileDir 重试直到目录消失，耗尽重试返回 false 且不抛异常', async () => {
  let rmCalls = 0
  let exists = true
  const ok = await cleanupProfileDir('/tmp/profile', {
    rm: () => {
      rmCalls++
      if (rmCalls >= 3) exists = false
      else throw new Error('EBUSY')
    },
    exists: () => exists,
    delay: async () => {},
    attempts: 5,
  })
  assert.strictEqual(ok, true)
  assert.strictEqual(rmCalls, 3)

  let staleCalls = 0
  const fail2 = await cleanupProfileDir('/tmp/profile', {
    rm: () => {
      staleCalls++
    },
    exists: () => true,
    delay: async () => {},
    attempts: 3,
  })
  assert.strictEqual(fail2, false)
  assert.strictEqual(staleCalls, 3)
})

test('AC-33h: killChildProcessTree 在 Windows 使用 taskkill /PID /T /F，失败回退 child.kill；非 Windows 直接 kill', async () => {
  const spawnCalls = []
  const killer = new EventEmitter()
  const spawnFn = (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts })
    return killer
  }
  let killed = 0
  const child = { pid: 1234, kill: () => killed++ }
  const p = killChildProcessTree(child, { os: 'win32', spawnFn, timeoutMs: 100 })
  assert.strictEqual(spawnCalls.length, 1)
  assert.strictEqual(spawnCalls[0].cmd, 'taskkill')
  assert.deepStrictEqual(spawnCalls[0].args, ['/PID', '1234', '/T', '/F'])
  killer.emit('exit', 0, null)
  await p
  assert.strictEqual(killed, 0)

  let killedPosix = 0
  await killChildProcessTree({ pid: 5, kill: () => killedPosix++ }, { os: 'linux' })
  assert.strictEqual(killedPosix, 1)
})

test('AC-33h: sweepStaleProfiles 只清自有前缀的旧真实目录，跳过新目录/符号链接/普通文件/无关目录', async () => {
  const now = 10_000_000
  const old = now - 2 * 60 * 60 * 1000
  const fresh = now - 10 * 60 * 1000
  const entries = [
    'maas-antdigital-login-old',
    'maas-antdigital-ff-login-old',
    'maas-antdigital-login-new',
    'maas-antdigital-login-file',
    'maas-antdigital-login-link',
    'unrelated-profile',
  ]
  const stats = {
    'maas-antdigital-login-old': { isSymbolicLink: () => false, isDirectory: () => true, mtimeMs: old },
    'maas-antdigital-ff-login-old': { isSymbolicLink: () => false, isDirectory: () => true, mtimeMs: old },
    'maas-antdigital-login-new': { isSymbolicLink: () => false, isDirectory: () => true, mtimeMs: fresh },
    'maas-antdigital-login-file': { isSymbolicLink: () => false, isDirectory: () => false, mtimeMs: old },
    'maas-antdigital-login-link': { isSymbolicLink: () => true, isDirectory: () => true, mtimeMs: old },
    'unrelated-profile': { isSymbolicLink: () => false, isDirectory: () => true, mtimeMs: old },
  }
  const cleaned = []
  const count = await sweepStaleProfiles({
    dir: '/tmp/fake-tmp',
    now,
    readdir: () => entries,
    lstat: (full) => stats[String(full).split(/[\\/]+/).pop()],
    cleanup: async (full) => {
      cleaned.push(String(full).split(/[\\/]+/).pop())
      return true
    },
  })
  assert.strictEqual(count, 2)
  assert.deepStrictEqual(cleaned.sort(), ['maas-antdigital-ff-login-old', 'maas-antdigital-login-old'])
})
