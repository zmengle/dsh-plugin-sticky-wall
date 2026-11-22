/**
 * 便签墙 · git 同步端到端自测（真 git 进程 + 本地裸仓库，不联网）。
 *
 * 普通沙箱里 spawn 会被拒（EPERM），所以这个文件默认不跑在 `npm test` 里；
 * 需要在允许子进程的环境执行：`node test/git.integration.test.mjs`。
 * 覆盖：A 启用加密 → 配置本地裸仓库 → 同步；B 同口令接入 → 双向合并 → 冲突副本。
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const runId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
const root = join(here, '.tmp', `git-${runId}`)
process.env.DSH_HOME = join(root, 'home')
mkdirSync(process.env.DSH_HOME, { recursive: true })

const { createGit } = await import('../lib/git.js')
const plugin = await import('../index.js')

const PASS = 'integration-pass-123'
const bare = join(root, 'remote.git')

function makeContext() {
  const routes = []
  const tools = []
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    inject: (deps, callback) => {
      if (Array.isArray(deps) && deps.includes('tools')) callback({ tools: { register: (tool) => tools.push(tool) } })
    },
    get: () => undefined,
  }
  return { ctx, routes, tools }
}

function makeRequest(method, url, body) {
  const stream = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  stream.method = method
  stream.url = url
  stream.headers = { 'content-type': 'application/json', host: '127.0.0.1:5354', 'sec-fetch-site': 'same-origin' }
  return stream
}

function makeResponse() {
  const out = { status: 0, body: '' }
  return {
    out,
    writeHead(status) { out.status = status },
    end(body) { out.body = typeof body === 'string' ? body : String(body ?? '') },
  }
}

async function call(routes, method, path, body) {
  const res = makeResponse()
  await routes[0].handler(makeRequest(method, path, body), res)
  return { status: res.out.status, json: res.out.body === '' ? null : JSON.parse(res.out.body) }
}

async function boot(label) {
  const dir = join(root, label)
  mkdirSync(dir, { recursive: true })
  const storePath = join(dir, 'sticky-wall.json')
  const { ctx, routes } = makeContext()
  plugin.apply(ctx, { storePath })
  await new Promise((resolve) => setTimeout(resolve, 100))
  return { storePath, routes }
}

async function enableSync(routes, options = {}) {
  const enabled = await call(routes, 'POST', '/api/dsh-sticky-wall/security/enable', {
    passphrase: PASS,
    keepPlain: false,
  })
  assert.equal(enabled.status, 200, '启用加密失败：' + JSON.stringify(enabled.json))
  const configured = await call(routes, 'POST', '/api/dsh-sticky-wall/sync/config', {
    enabled: true,
    remote: bare,
    userName: 'cnb',
    branch: 'main',
    intervalMinutes: 0,
    ...options,
  })
  assert.equal(configured.status, 200, '配置同步失败：' + JSON.stringify(configured.json))
  return configured
}

async function sync(routes, label) {
  const result = await call(routes, 'POST', '/api/dsh-sticky-wall/sync/now', {})
  assert.equal(result.status, 200, `${label} 同步失败：` + JSON.stringify(result.json))
  return result
}

const git = createGit()
const bareInit = await git.run(['init', '--bare', '--quiet', bare])
assert.equal(bareInit.code, 0, '创建裸仓库失败：' + bareInit.stderr)

// ---------------------------------------------------------------------------
// A：启用加密 + 首次同步
// ---------------------------------------------------------------------------

const a = await boot('device-a')
await enableSync(a.routes)
const aSnapshot = await call(a.routes, 'GET', '/api/dsh-sticky-wall/snapshot')
assert.equal(aSnapshot.json.store.encrypted, true)
const deviceA = aSnapshot.json.store.deviceId
const first = await sync(a.routes, 'A 首次')
assert.equal(first.json.last.pushed, true)

const show = await git.run(['--git-dir', bare, 'show', `main:devices/${deviceA}.json`])
assert.equal(show.code, 0, '裸仓库里应有 A 的设备文件：' + show.stderr)
const remoteEnvelope = JSON.parse(show.stdout)
assert.equal(remoteEnvelope.encrypted, true)
assert.ok(!show.stdout.includes('欢迎'), '远端不能有明文')

// ---------------------------------------------------------------------------
// B：同口令接入 → 双向合并
// ---------------------------------------------------------------------------

const b = await boot('device-b')
await enableSync(b.routes)
const bSnapshot0 = await call(b.routes, 'GET', '/api/dsh-sticky-wall/snapshot')
assert.equal(bSnapshot0.json.store.encrypted, true)
const deviceB = bSnapshot0.json.store.deviceId
assert.notEqual(deviceA, deviceB)

await sync(b.routes, 'B 首次')
const bAfterJoin = await call(b.routes, 'GET', '/api/dsh-sticky-wall/snapshot')
assert.ok(bAfterJoin.json.notes.length >= 4, `B 应该合并到 A 的便签（现在 ${bAfterJoin.json.notes.length} 张）`)

// A 新增一张，B 拉取
const added = await call(a.routes, 'POST', '/api/dsh-sticky-wall/upsert', { notes: [{ text: '来自 A 的便签' }] })
assert.equal(added.status, 200)
const noteId = added.json.saved[0]
await sync(a.routes, 'A 新增后')
await sync(b.routes, 'B 拉取')
const bPulled = await call(b.routes, 'GET', '/api/dsh-sticky-wall/snapshot')
assert.ok(bPulled.json.notes.some((note) => note.text === '来自 A 的便签'), 'B 没拉到 A 的新便签')

// ---------------------------------------------------------------------------
// 冲突：双方都改同一张
// ---------------------------------------------------------------------------

await call(a.routes, 'POST', '/api/dsh-sticky-wall/upsert', { notes: [{ id: noteId, text: 'A 改的版本' }] })
await call(b.routes, 'POST', '/api/dsh-sticky-wall/upsert', { notes: [{ id: noteId, text: 'B 改的版本' }] })
await sync(a.routes, 'A 冲突前')
await sync(b.routes, 'B 冲突')

const bFinal = await call(b.routes, 'GET', '/api/dsh-sticky-wall/snapshot')
const conflict = bFinal.json.notes.find((note) => note.conflictOf === noteId)
assert.ok(conflict !== undefined, '应该生成冲突副本')
assert.ok(String(conflict.text).includes('[冲突副本]'), '冲突副本要有标记')
assert.ok(String(conflict.text).includes('A 改的版本') || String(conflict.text).includes('B 改的版本'))

console.log('git integration: all checks passed')
console.log('  bare repo:', bare)
console.log('  device A:', deviceA, ' device B:', deviceB)
console.log('  B notes:', bFinal.json.notes.length, ' conflict:', conflict.id)
