/**
 * 便签墙 Host 侧自测（无框架，直接 `node test/host.test.mjs`）。
 *
 * 覆盖两类最容易出数据事故的东西：
 *   1. lib/storage.js：v1→v2 升级、校验和、坏文件隔离、外部删除重写、每日快照；
 *   2. index.js 的 HTTP 端点：upsert / import（replace 的 confirm）、锁定态、工具拒绝。
 *
 * 为什么不放在 `node --test` 里：本机沙箱对 spawn 捕获输出有限制，`node --test <目录>` 会 EPERM。
 * 这个脚本只读写自己的临时目录（test/.tmp/），不碰用户的 ~/.dsh/sticky-wall.json。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const runId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
const root = join(here, '.tmp', runId)

process.env.DSH_HOME = join(root, 'home')
mkdirSync(process.env.DSH_HOME, { recursive: true })

const { createStorage } = await import('../lib/storage.js')
const plugin = await import('../index.js')

let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.error(`  FAIL ${name}\n       ${error?.stack || error}`)
  }
}

/** 每次测试一个独立目录，互不影响。 */
function freshDir(label) {
  const dir = join(root, label)
  mkdirSync(dir, { recursive: true })
  return dir
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const envelopeOf = (notes) => ({
  format: 'dsh-sticky-wall',
  version: 2,
  savedAt: new Date().toISOString(),
  checksum: `sha256:${sha256Hex(JSON.stringify(notes))}`,
  notes,
})

// ---------------------------------------------------------------------------
// storage
// ---------------------------------------------------------------------------

console.log('storage')

await test('v1 文件能读，并在下次保存时升级成 v2 信封', async () => {
  const dir = freshDir('migrate')
  const storePath = join(dir, 'notes.json')
  const notes = [{ id: 'n-1', text: '老数据', lines: [{ id: 'l-1', kind: 'text', text: '老数据', done: false }], updatedAt: 1 }]
  writeFileSync(storePath, JSON.stringify({ version: 1, notes }), 'utf8')

  const storage = createStorage({ storePath })
  const loaded = storage.load()
  assert.equal(loaded.version, 1)
  assert.equal(loaded.notes.length, 1)
  assert.equal(loaded.needsUpgrade, true)

  await storage.save(loaded.notes)
  const raw = readJson(storePath)
  assert.equal(raw.format, 'dsh-sticky-wall')
  assert.equal(raw.version, 2)
  assert.equal(raw.checksum, `sha256:${sha256Hex(JSON.stringify(loaded.notes))}`)
})

await test('校验和不匹配时隔离原文件，不当空墙覆盖', async () => {
  const dir = freshDir('checksum')
  const storePath = join(dir, 'notes.json')
  const notes = [{ id: 'n-1', text: '原始' }]
  const tampered = envelopeOf(notes)
  tampered.notes[0].text = '被改过'
  writeFileSync(storePath, JSON.stringify(tampered), 'utf8')

  const storage = createStorage({ storePath })
  const loaded = storage.load()
  assert.equal(loaded.notes.length, 0)
  assert.ok(loaded.corruptBackup.includes('.corrupt-'), '应有隔离备份')
  assert.equal(existsSync(loaded.corruptBackup), true, '隔离备份文件存在')
  // 原路径已让位；下一次保存写的是新文件，不覆盖隔离备份
  await storage.save([])
  assert.equal(existsSync(storePath), true)
  assert.equal(readJson(storePath).notes.length, 0)
})

await test('文件被外部删掉后，同样的内容也会重写（不再被“没变就跳过”骗）', async () => {
  const dir = freshDir('external-delete')
  const storePath = join(dir, 'notes.json')
  const storage = createStorage({ storePath })
  const notes = [{ id: 'n-1', text: 'a' }]
  await storage.save(notes)
  assert.equal(existsSync(storePath), true)
  rmSync(storePath)
  await storage.save(notes)
  assert.equal(existsSync(storePath), true)
  assert.equal(readJson(storePath).notes[0].id, 'n-1')
})

await test('每日快照：第一次保存时留一份，同一天不重复', async () => {
  const dir = freshDir('daily')
  const storePath = join(dir, 'notes.json')
  const storage = createStorage({ storePath })
  const first = [{ id: 'n-1', text: 'old' }]
  await storage.save(first)
  // 手动把 lastDailyAt 改成昨天，模拟跨天
  const config = storage.getConfig()
  storage.patchConfig({ lastDailyAt: Date.now() - 26 * 3600 * 1000 })
  await storage.save([{ id: 'n-1', text: 'new' }])
  const backups = readdirSync(storage.paths.backupDir)
  assert.ok(backups.some((name) => name.includes('.daily.')), `应生成 daily 快照，实际 ${backups.join(',')}`)
  assert.equal(readJson(join(storage.paths.backupDir, backups.find((n) => n.includes('.daily.')))).notes[0].text, 'old')
})

await test('配置里的 deviceId 会生成并持久化', async () => {
  const dir = freshDir('device')
  const storePath = join(dir, 'notes.json')
  const storage = createStorage({ storePath })
  const id = storage.deviceId()
  assert.match(id, /^dev-[0-9a-f]{8}$/)
  const config = JSON.parse(readFileSync(storage.paths.config, 'utf8'))
  assert.equal(config.deviceId, id)
})

// ---------------------------------------------------------------------------
// HTTP 端点
// ---------------------------------------------------------------------------

console.log('http')

function makeContext() {
  const routes = []
  const tools = []
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    inject: (deps, callback) => {
      if (Array.isArray(deps) && deps.includes('tools')) callback({ tools: { register: (tool) => { tools.push(tool) } } })
    },
  }
  return { ctx, routes, tools }
}

function makeRequest(method, url, body, headers = {}) {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const stream = payload
  stream.method = method
  stream.url = url
  stream.headers = { 'content-type': 'application/json', host: '127.0.0.1:5354', 'sec-fetch-site': 'same-origin', ...headers }
  return stream
}

function makeResponse() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers || {} },
    end(body) { out.body = typeof body === 'string' ? body : String(body ?? '') },
  }
}

async function call(routes, method, path, body) {
  const res = makeResponse()
  await routes[0].handler(makeRequest(method, path, body), res)
  const json = res.out.body === '' ? null : JSON.parse(res.out.body)
  return { status: res.out.status, json }
}

/** 起一个独立插件实例（独立 storePath），返回路由和工具。 */
async function boot(label) {
  const dir = freshDir(label)
  const storePath = join(dir, 'sticky-wall.json')
  const { ctx, routes, tools } = makeContext()
  plugin.apply(ctx, { storePath })
  await new Promise((resolve) => setTimeout(resolve, 60))
  return { dir, storePath, routes, tools }
}

await test('初始化会写出 v2 信封 + 配置文件 + 欢迎便签', async () => {
  const { storePath, routes } = await boot('init')
  const raw = readJson(storePath)
  assert.equal(raw.format, 'dsh-sticky-wall')
  assert.equal(raw.version, 2)
  assert.equal(raw.notes.length, 2)
  const snapshot = await call(routes, 'GET', '/api/dsh-sticky-wall/snapshot')
  assert.equal(snapshot.status, 200)
  assert.equal(snapshot.json.store.mode, 'plain')
  assert.equal(snapshot.json.store.locked, false)
})

await test('upsert 能落盘，并带上 checksum', async () => {
  const { storePath, routes } = await boot('upsert')
  const created = await call(routes, 'POST', '/api/dsh-sticky-wall/upsert', { notes: [{ text: '记一条' }] })
  assert.equal(created.status, 200)
  const raw = readJson(storePath)
  assert.ok(raw.notes.some((note) => note.text === '记一条'))
  assert.match(raw.checksum, /^sha256:[0-9a-f]{64}$/)
})

await test('import replace 没有 confirm 时拒绝，有 confirm 才换墙', async () => {
  const { routes } = await boot('import')
  const notes = [{ text: '导入的一条' }]
  const denied = await call(routes, 'POST', '/api/dsh-sticky-wall/import', { mode: 'replace', notes })
  assert.equal(denied.status, 400)
  assert.equal(denied.json.ok, false)

  const accepted = await call(routes, 'POST', '/api/dsh-sticky-wall/import', { mode: 'replace', notes, confirm: true })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.json.replaced, true)
})

await test('import replace 会先留一份 pre-import-replace 快照', async () => {
  const { routes, storePath } = await boot('import-snapshot')
  const dir = dirname(storePath)
  await call(routes, 'POST', '/api/dsh-sticky-wall/import', { mode: 'replace', notes: [{ text: '新的' }], confirm: true })
  const backupsDir = join(dir, 'sticky-wall-backups')
  const files = existsSync(backupsDir) ? readdirSync(backupsDir) : []
  assert.ok(files.some((name) => name.includes('pre-import-replace')), `实际 ${files.join(',')}`)
})

await test('遇到加密文件：快照报 locked，写入 423，工具拒绝，文件不被覆盖', async () => {
  const dir = freshDir('locked')
  const storePath = join(dir, 'sticky-wall.json')
  // 放一个「1.10 的密文信封」
  const vault = {
    format: 'dsh-sticky-wall',
    version: 2,
    encrypted: true,
    savedAt: new Date().toISOString(),
    crypto: { alg: 'aes-256-gcm', kdf: 'scrypt', kdfParams: { salt: 'x' }, iv: 'y', tag: 'z' },
    payload: 'AAAA',
  }
  writeFileSync(storePath, JSON.stringify(vault), 'utf8')
  const before = readFileSync(storePath, 'utf8')

  const { ctx, routes, tools } = makeContext()
  plugin.apply(ctx, { storePath })
  await new Promise((resolve) => setTimeout(resolve, 60))

  const snapshot = await call(routes, 'GET', '/api/dsh-sticky-wall/snapshot')
  assert.equal(snapshot.status, 200)
  assert.equal(snapshot.json.store.locked, true)
  assert.equal(snapshot.json.notes.length, 0)

  const write = await call(routes, 'POST', '/api/dsh-sticky-wall/upsert', { notes: [{ text: '不该写进去' }] })
  assert.equal(write.status, 423)

  await assert.rejects(() => tools[0].execute({}), /解锁/)
  assert.equal(readFileSync(storePath, 'utf8'), before, '密文文件必须原样保留')
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const item of failures) console.error(`- ${item.name}: ${item.error?.message || item.error}`)
  process.exitCode = 1
}
