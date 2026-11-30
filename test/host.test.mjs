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

const { createStorage, derivePaths } = await import('../lib/storage.js')
const { encryptVault, decryptVault, newSalt } = await import('../lib/crypto.js')
const { mergeNotes } = await import('../lib/merge.js')
const { authUrl } = await import('../lib/git.js')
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

await test('active 指向的文件不存在时回退到另一份，并把 active 改回来', async () => {
  const dir = freshDir('fallback')
  const storePath = join(dir, 'notes.json')
  const storage = createStorage({ storePath })
  await storage.save([{ id: 'n-1', text: '明文' }])
  storage.patchConfig({ active: 'vault' })
  const loaded = storage.load()
  assert.equal(loaded.mode, 'plain')
  assert.equal(loaded.fallbackFrom, 'vault')
  assert.equal(storage.getConfig().active, 'plain')
})

// ---------------------------------------------------------------------------
// HTTP 端点
// ---------------------------------------------------------------------------

console.log('http')

function makeContext(credentials) {
  const routes = []
  const tools = []
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    inject: (deps, callback) => {
      if (Array.isArray(deps) && deps.includes('tools')) callback({ tools: { register: (tool) => { tools.push(tool) } } })
    },
    get: (key) => (key === 'credentials' && credentials !== undefined ? credentials : undefined),
  }
  return { ctx, routes, tools }
}

function makeCredentials() {
  const map = new Map()
  return {
    map,
    async set(key, value) { map.set(key, value) },
    async unset(key) { map.delete(key) },
    async resolve(key) { return map.has(key) ? { value: map.get(key) } : undefined },
  }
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
async function boot(label, credentials) {
  const dir = freshDir(label)
  const storePath = join(dir, 'sticky-wall.json')
  const { ctx, routes, tools } = makeContext(credentials)
  plugin.apply(ctx, { storePath })
  await new Promise((resolve) => setTimeout(resolve, 80))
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
// crypto
// ---------------------------------------------------------------------------

console.log('crypto')

await test('AES-GCM 信封往返；密文里不出现明文', () => {
  const passphrase = 'a sufficiently long pass'
  const envelope = encryptVault({
    notes: [{ id: 'n-1', text: '绝密内容' }],
    deviceId: 'dev-1234abcd',
    passphrase,
    salt: newSalt(),
  })
  assert.equal(envelope.encrypted, true)
  assert.equal(envelope.crypto.alg, 'aes-256-gcm')
  assert.ok(!JSON.stringify(envelope).includes('绝密'), '信封里不能有明文')
  const decoded = decryptVault(envelope, passphrase)
  assert.equal(decoded.notes[0].text, '绝密内容')
  assert.equal(decoded.deviceId, 'dev-1234abcd')
})

await test('错误口令 / 篡改 payload 都抛 E_BAD_PASSPHRASE，不会解出半截', () => {
  const envelope = encryptVault({ notes: [{ id: 'n-1', text: 'x' }], deviceId: 'dev-1234abcd', passphrase: 'right-pass-123', salt: newSalt() })
  assert.throws(() => decryptVault(envelope, 'wrong-pass-123'), (error) => error.code === 'E_BAD_PASSPHRASE')
  const tampered = JSON.parse(JSON.stringify(envelope))
  tampered.payload = Buffer.from('tampered').toString('base64')
  assert.throws(() => decryptVault(tampered, 'right-pass-123'), (error) => error.code === 'E_BAD_PASSPHRASE')
})

// ---------------------------------------------------------------------------
// 加密端点
// ---------------------------------------------------------------------------

console.log('encryption')

const PASS = 'correct horse battery'

await test('启用加密：写 vault、删明文、切 active，vault 里没有明文', async () => {
  const { storePath, routes } = await boot('encrypt-enable')
  const before = await call(routes, 'GET', '/api/dsh-sticky-wall/snapshot')
  const count = before.json.notes.length

  const enabled = await call(routes, 'POST', '/api/dsh-sticky-wall/security/enable', {
    passphrase: PASS,
    keepPlain: false,
    remember: false,
  })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.json))
  const paths = derivePaths(storePath)
  assert.equal(existsSync(paths.plain), false, '默认应删除明文')
  assert.equal(existsSync(paths.vault), true)
  const raw = readFileSync(paths.vault, 'utf8')
  const envelope = JSON.parse(raw)
  assert.equal(envelope.encrypted, true)
  assert.ok(!raw.includes('欢迎'), '密文里不能出现便签正文')
  const snapshot = await call(routes, 'GET', '/api/dsh-sticky-wall/snapshot')
  assert.equal(snapshot.json.store.encrypted, true)
  assert.equal(snapshot.json.store.mode, 'vault')
  assert.equal(snapshot.json.notes.length, count)
})

await test('锁定后写入 423；错误口令 401；正确口令恢复数据', async () => {
  const { routes } = await boot('encrypt-lock')
  const before = await call(routes, 'GET', '/api/dsh-sticky-wall/snapshot')
  await call(routes, 'POST', '/api/dsh-sticky-wall/security/enable', { passphrase: PASS })
  const locked = await call(routes, 'POST', '/api/dsh-sticky-wall/lock', {})
  assert.equal(locked.status, 200)
  assert.equal(locked.json.store.locked, true)
  assert.equal(locked.json.notes.length, 0)

  const denied = await call(routes, 'POST', '/api/dsh-sticky-wall/upsert', { notes: [{ text: '不该写' }] })
  assert.equal(denied.status, 423)

  const wrong = await call(routes, 'POST', '/api/dsh-sticky-wall/unlock', { passphrase: 'nope-nope-nope' })
  assert.equal(wrong.status, 401)

  const unlocked = await call(routes, 'POST', '/api/dsh-sticky-wall/unlock', { passphrase: PASS })
  assert.equal(unlocked.status, 200)
  assert.equal(unlocked.json.store.locked, false)
  assert.equal(unlocked.json.notes.length, before.json.notes.length)
})

await test('关闭加密：写回明文、保留 vault，然后可单独删 vault', async () => {
  const { storePath, routes } = await boot('encrypt-disable')
  await call(routes, 'POST', '/api/dsh-sticky-wall/security/enable', { passphrase: PASS, keepPlain: false })
  const disabled = await call(routes, 'POST', '/api/dsh-sticky-wall/security/disable', {})
  assert.equal(disabled.status, 200, JSON.stringify(disabled.json))
  const paths = derivePaths(storePath)
  assert.equal(existsSync(paths.plain), true)
  assert.equal(existsSync(paths.vault), true)
  assert.equal(disabled.json.store.mode, 'plain')

  const removed = await call(routes, 'POST', '/api/dsh-sticky-wall/security/remove-vault', { confirm: true })
  assert.equal(removed.status, 200)
  assert.equal(existsSync(paths.vault), false)
})

await test('启用加密时选择保留明文：明文还在，之后可单独删；当前生效的那份不能删', async () => {
  const { storePath, routes } = await boot('encrypt-keep-plain')
  const enabled = await call(routes, 'POST', '/api/dsh-sticky-wall/security/enable', {
    passphrase: PASS,
    keepPlain: true,
  })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.json))
  const paths = derivePaths(storePath)
  assert.equal(existsSync(paths.plain), true)
  assert.equal(existsSync(paths.vault), true)
  assert.equal(enabled.json.store.files.plain.exists, true)

  const refuse = await call(routes, 'POST', '/api/dsh-sticky-wall/security/remove-vault', { confirm: true })
  assert.equal(refuse.status, 400, '当前生效的密文不能删')

  const removed = await call(routes, 'POST', '/api/dsh-sticky-wall/security/remove-plain', { confirm: true })
  assert.equal(removed.status, 200)
  assert.equal(existsSync(paths.plain), false)
})

await test('同步：明文模式下拒绝启用；状态里有 available/checking 字段', async () => {
  const { routes } = await boot('sync-plain')
  const snapshot = await call(routes, 'GET', '/api/dsh-sticky-wall/snapshot')
  const sync = snapshot.json.store.sync
  assert.ok(sync !== null && typeof sync === 'object')
  assert.equal(typeof sync.available, 'boolean')
  assert.equal(sync.enabled, false)

  const denied = await call(routes, 'POST', '/api/dsh-sticky-wall/sync/config', {
    enabled: true,
    remote: 'https://example.com/notes.git',
  })
  assert.equal(denied.status, 400)
  assert.match(denied.json.error, /加密/)
})

await test('加密导出 / 加密导入；错误口令 401', async () => {
  const source = await boot('encrypt-export-src')
  const count = (await call(source.routes, 'GET', '/api/dsh-sticky-wall/snapshot')).json.notes.length
  const exported = await call(source.routes, 'POST', '/api/dsh-sticky-wall/export/encrypted', { passphrase: 'export-pass-123' })
  assert.equal(exported.status, 200)
  assert.equal(exported.json.envelope.encrypted, true)

  const target = await boot('encrypt-import-dst')
  const wrong = await call(target.routes, 'POST', '/api/dsh-sticky-wall/import', {
    mode: 'merge',
    envelope: exported.json.envelope,
    passphrase: 'wrong-pass-123',
  })
  assert.equal(wrong.status, 401)

  const imported = await call(target.routes, 'POST', '/api/dsh-sticky-wall/import', {
    mode: 'merge',
    envelope: exported.json.envelope,
    passphrase: 'export-pass-123',
  })
  assert.equal(imported.status, 200)
  assert.equal(imported.json.added, count)
})

await test('记住口令：重启后自动解锁', async () => {
  const credentials = makeCredentials()
  const first = await boot('remember', credentials)
  const count = (await call(first.routes, 'GET', '/api/dsh-sticky-wall/snapshot')).json.notes.length
  const enabled = await call(first.routes, 'POST', '/api/dsh-sticky-wall/security/enable', {
    passphrase: PASS,
    keepPlain: false,
    remember: true,
  })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.json))
  assert.equal(credentials.map.get('DSH_STICKY_WALL_PASSPHRASE'), PASS)

  // 模拟重启：同一个 storePath + 同一个凭据服务，重新 apply
  const { ctx, routes } = makeContext(credentials)
  plugin.apply(ctx, { storePath: first.storePath })
  await new Promise((resolve) => setTimeout(resolve, 400))
  const snapshot = await call(routes, 'GET', '/api/dsh-sticky-wall/snapshot')
  assert.equal(snapshot.json.store.locked, false)
  assert.equal(snapshot.json.notes.length, count)
})

await test('记住口令：凭据服务晚到时也会重试自动解锁', async () => {
  const credentials = makeCredentials()
  const first = await boot('remember-retry', credentials)
  const count = (await call(first.routes, 'GET', '/api/dsh-sticky-wall/snapshot')).json.notes.length
  await call(first.routes, 'POST', '/api/dsh-sticky-wall/security/enable', {
    passphrase: PASS,
    keepPlain: false,
    remember: true,
  })

  // 模拟宿主启动时 credentials 还没挂上：前几次 get 返回 undefined，200ms 后才可用
  let ready = false
  const { ctx, routes } = makeContext(undefined)
  const fallbackGet = ctx.get
  ctx.get = (key) => (key === 'credentials' ? (ready ? credentials : undefined) : fallbackGet(key))
  plugin.apply(ctx, { storePath: first.storePath })
  setTimeout(() => { ready = true }, 200)
  await new Promise((resolve) => setTimeout(resolve, 1600))

  const snapshot = await call(routes, 'GET', '/api/dsh-sticky-wall/snapshot')
  assert.equal(snapshot.json.store.locked, false, '应通过重试自动解锁')
  assert.equal(snapshot.json.notes.length, count)
})

// ---------------------------------------------------------------------------
// merge（纯函数；本机沙箱不让 spawn git，git 流程靠宿主实测）
// ---------------------------------------------------------------------------

console.log('merge')

const note = (id, text, updatedAt, extra = {}) => ({
  id,
  text,
  lines: [{ id: `l-${id}`, kind: 'text', text, done: false }],
  color: 'yellow',
  pinned: false,
  z: 1,
  trashed: false,
  deletedAt: null,
  createdAt: 1,
  updatedAt,
  ...extra,
})

await test('远端更新的便签在合并时胜出', () => {
  const local = [note('n-1', '本地旧', 100)]
  const remote = [{ deviceId: 'dev-b', notes: [note('n-1', '远端新', 200)] }]
  const merged = mergeNotes(local, remote, { lastSyncAt: 0 })
  assert.equal(merged.notes.length, 1)
  assert.equal(merged.notes[0].text, '远端新')
  assert.equal(merged.updated, 1)
})

await test('双方都在上次同步后改过 → 保留胜者 + 生成 [冲突副本]', () => {
  const local = [note('n-1', '本地改', 300)]
  const remote = [{ deviceId: 'dev-b', notes: [note('n-1', '远端改', 200)] }]
  const merged = mergeNotes(local, remote, { lastSyncAt: 150, deviceId: 'dev-a' })
  assert.equal(merged.conflicts, 1)
  const main = merged.notes.find((n) => n.id === 'n-1')
  const copy = merged.notes.find((n) => n.conflictOf === 'n-1')
  assert.equal(main.text, '本地改')
  assert.ok(copy !== undefined)
  assert.equal(copy.color, 'rose')
  assert.ok(copy.text.startsWith('[冲突副本]'))
  assert.ok(copy.text.includes('远端改'))
})

await test('冲突副本 id 确定：重复合并不会越生越多', () => {
  const local = [note('n-1', '本地改', 300)]
  const remote = [{ deviceId: 'dev-b', notes: [note('n-1', '远端改', 200)] }]
  const first = mergeNotes(local, remote, { lastSyncAt: 150 })
  const second = mergeNotes(first.notes, remote, { lastSyncAt: 150 })
  assert.equal(second.conflicts, 0)
  assert.equal(second.notes.filter((n) => n.conflictOf === 'n-1').length, 1)
})

await test('时间戳相同但内容不同：出冲突副本，不让任何一方单方面赢', () => {
  const local = [note('n-1', 'A', 300)]
  const remote = [{ deviceId: 'dev-b', notes: [note('n-1', 'B', 300)] }]
  const merged = mergeNotes(local, remote, { lastSyncAt: 0 })
  assert.equal(merged.conflicts, 1)
  assert.equal(merged.notes.find((n) => n.conflictOf === 'n-1').text.includes('B'), true)
})

await test('超过 30 天的墓碑在合并后清掉', () => {
  const old = Date.now() - 31 * 24 * 3600 * 1000
  const local = [note('n-1', '删掉的', 100, { trashed: true, deletedAt: old })]
  const merged = mergeNotes(local, [], {})
  assert.equal(merged.notes.length, 0)
})

await test('authUrl：https 拼令牌，本地路径/SSH 原样', () => {
  assert.equal(authUrl('https://cnb.cool/a/b.git', 'cnb', 'tok en'), 'https://cnb:tok%20en@cnb.cool/a/b.git')
  assert.equal(authUrl('D:/repos/remote.git', 'cnb', 'token'), 'D:/repos/remote.git')
  assert.equal(authUrl('git@github.com:a/b.git', 'cnb', 'token'), 'git@github.com:a/b.git')
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const item of failures) console.error(`- ${item.name}: ${item.error?.message || item.error}`)
  process.exitCode = 1
}
