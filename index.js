/**
 * dsh-plugin-sticky-wall — 便签墙 · Host 半侧
 *
 * 职责只有三件事：
 *   1. 存：便签数组持久化到 `$DSH_HOME/sticky-wall.json`（默认 `~/.dsh/sticky-wall.json`，
 *      可用插件配置 `storePath` 改成别的路径），原子写（tmp + rename），进程内只有一份内存状态。
 *   2. 通道：在 webServer 上挂 `/api/dsh-sticky-wall/*` 同源 JSON 端点，给 Client 半侧读写。
 *   3. 工具：注册 5 个模型工具 `sticky_wall_*`，让「把这条记到便签墙」直接落到墙上。
 *
 * 说明：这里刻意不 import `@deepseek-ai/*`，只用 Node 内置模块 —— 插件装在 profile 里时
 * 宿主解析第三方包的 ESM 钩子不保证可用，零依赖最稳。
 */

import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createStorage, resolveStorePath } from './lib/storage.js'
import { KDF_DEFAULTS, decryptVault, deriveKey, encryptVault, isEncryptedEnvelope, newSalt } from './lib/crypto.js'
import { createGit } from './lib/git.js'
import { mergeNotes } from './lib/merge.js'

/** 版本号：跟着 package.json 走，展示在面板的「设置」里（手工同步，改版本时别忘了这里）。 */
const PACKAGE_VERSION = '1.12.1'

/** Cordis 插件名 —— 与 package.json 的 name、cordis.patch.yml 的行 name 保持一致。 */
export const name = 'dsh-plugin-sticky-wall'

/** Host 硬依赖：HTTP 通道（webServer 由 web 载体提供）。 */
export const inject = ['webServer']

/** 端点前缀（Client 半侧同一常量）。 */
const API_PREFIX = '/api/dsh-sticky-wall'

/** 单文件上限：超过就拒绝（防误传大文件）。导入备份单独放宽到 8MB（500 张的墙可能上 MB）。 */
const MAX_BODY_BYTES = 256 * 1024
const MAX_IMPORT_BYTES = 8 * 1024 * 1024

/** 便签条数 / 正文长度上限。 */
const MAX_NOTES = 500
const MAX_TEXT = 4000

/** 回收站：与墙面同量级（500），只在删除时按条数挤出最旧的，读盘时绝不再裁。超过 30 天自动清掉。 */
const MAX_TRASH = 500
const TRASH_DAYS = 30
const TRASH_TTL_MS = TRASH_DAYS * 24 * 60 * 60 * 1000

const nowMs = () => Date.now()

/** 便签尺寸：宽度（px）与「最少几行高」，两端都要夹。 */
const DEFAULT_W = 252
const MIN_W = 196
const MAX_W = 560
const DEFAULT_MIN_LINES = 3
const MIN_LINES = 1
const MAX_LINES_H = 30

/** 纸色枚举（顺序即 Client 调色板顺序）。 */
const COLORS = ['yellow', 'mint', 'sky', 'lilac', 'peach', 'rose', 'sand', 'slate']
const DEFAULT_COLOR = 'yellow'
const COLOR_LABEL = {
  yellow: '黄', mint: '薄荷', sky: '天蓝', lilac: '淡紫',
  peach: '蜜桃', rose: '樱粉', sand: '沙', slate: '石板',
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const clampNumber = (value, lo, hi, fallback) => (
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(hi, Math.max(lo, value))
    : fallback
)

const oneLine = (text, max = 60) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

const stamp = (ms) => {
  const d = new Date(typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const newId = (prefix = 'n') => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

// ---------------------------------------------------------------------------
// 行模型：一张便签 = 若干行，每行是 正文 / 待办 / 无序 / 有序 之一
// ---------------------------------------------------------------------------

/** 行种类。text = 普通段落，todo = 复选框，ul = 无序，ol = 有序。 */
const KINDS = ['text', 'todo', 'ul', 'ol']

/** 单行上限 / 单张便签最多行数。 */
const MAX_LINE_CHARS = 1000
const MAX_LINES = 200

/** Markdown 风格的写法认成对应行种类 —— 模型贴过来的文本也能直接是清单。 */
const LINE_PREFIXES = [
  { kind: 'todo', re: /^[-*+]\s*\[([ xX])\]\s?(.*)$/ },
  { kind: 'todo', re: /^\[([ xX])\]\s?(.*)$/ },
  { kind: 'ul', re: /^[-*+]\s+(.*)$/ },
  { kind: 'ol', re: /^\d+[.)]\s+(.*)$/ },
]

/** 一行纯文本 → 行对象。 */
function lineFromText(raw, id) {
  const text = String(raw ?? '')
  for (const rule of LINE_PREFIXES) {
    const match = rule.re.exec(text)
    if (match === null) continue
    if (rule.kind === 'todo') {
      return { id: id ?? newId('l'), kind: 'todo', text: match[2].slice(0, MAX_LINE_CHARS), done: match[1].toLowerCase() === 'x' }
    }
    return { id: id ?? newId('l'), kind: rule.kind, text: match[1].slice(0, MAX_LINE_CHARS), done: false }
  }
  return { id: id ?? newId('l'), kind: 'text', text: text.slice(0, MAX_LINE_CHARS), done: false }
}

/** 正文（多行文本）→ 行数组。 */
function linesFromText(text) {
  const source = typeof text === 'string' ? text : ''
  return source.split('\n').slice(0, MAX_LINES).map((line) => lineFromText(line))
}

/** 行数组 → 正文（给工具输出 / 搜索用的可读文本）。 */
function textFromLines(lines) {
  let order = 0
  return (Array.isArray(lines) ? lines : []).map((line) => {
    if (line.kind === 'ol') {
      order += 1
      return `${order}. ${line.text}`
    }
    order = 0
    if (line.kind === 'todo') return `- [${line.done ? 'x' : ' '}] ${line.text}`
    if (line.kind === 'ul') return `- ${line.text}`
    return line.text
  }).join('\n')
}

/** 收敛一行：只留下知道的字段，长度与种类都夹住。 */
function normalizeLine(raw) {
  if (typeof raw === 'string') return lineFromText(raw)
  const src = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    id: typeof src.id === 'string' && src.id !== '' ? src.id.slice(0, 40) : newId('l'),
    kind: KINDS.includes(src.kind) ? src.kind : 'text',
    text: typeof src.text === 'string' ? src.text.slice(0, MAX_LINE_CHARS) : '',
    done: src.done === true,
  }
}

// ---------------------------------------------------------------------------
// 便签状态
// ---------------------------------------------------------------------------

/**
 * 便签已知字段：其余字段原样保留（向前兼容 —— 以后客户端只加字段就不用改宿主）。
 * 危险键（原型链）必须挡掉，否则 HTTP 里塞个 __proto__ 就能污染对象。
 */
const NOTE_FIELDS = new Set([
  'id', 'lines', 'text', 'ruled', 'w', 'minLines', 'color', 'x', 'y', 'pinned', 'z',
  'collapsed', 'trashed', 'deletedAt', 'createdAt', 'updatedAt',
])

/** 取走未知字段（跳过原型链危险键）。 */
function extraFields(src) {
  const extra = {}
  for (const key of Object.keys(src)) {
    if (NOTE_FIELDS.has(key)) continue
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    extra[key] = src[key]
  }
  return extra
}

/**
 * 把外部（HTTP / 工具）传来的字段收敛成一条合法便签。
 * 行是权威数据；只给了 text 就按 Markdown 前缀拆成行，保证老数据与工具写入都能用。
 * @param {unknown} raw 原始输入
 * @param {object|undefined} prev 已存在的同 id 便签（更新时提供，保留 createdAt / 回收站状态）
 */
function normalizeNote(raw, prev) {
  const src = raw !== null && typeof raw === 'object' ? raw : {}
  const now = Date.now()
  const trashed = typeof src.trashed === 'boolean' ? src.trashed : (prev?.trashed ?? false)
  const sourceLines = Array.isArray(src.lines)
    ? src.lines.slice(0, MAX_LINES).map(normalizeLine)
    : (typeof src.text === 'string'
        ? linesFromText(src.text.slice(0, MAX_TEXT))
        : (prev?.lines ?? linesFromText(prev?.text ?? '')))
  return Object.assign(extraFields(src), {
    id: typeof src.id === 'string' && src.id !== '' ? src.id.slice(0, 60) : (prev?.id ?? newId()),
    lines: sourceLines,
    text: textFromLines(sourceLines).slice(0, MAX_TEXT),
    ruled: typeof src.ruled === 'boolean' ? src.ruled : (prev?.ruled ?? true),
    collapsed: typeof src.collapsed === 'boolean' ? src.collapsed : (prev?.collapsed ?? false),
    w: Math.round(clampNumber(src.w, MIN_W, MAX_W, prev?.w ?? DEFAULT_W)),
    minLines: Math.round(clampNumber(src.minLines, MIN_LINES, MAX_LINES_H, prev?.minLines ?? DEFAULT_MIN_LINES)),
    color: COLORS.includes(src.color) ? src.color : (prev?.color ?? DEFAULT_COLOR),
    x: clampNumber(src.x, 0, 92, prev?.x ?? 8),
    y: clampNumber(src.y, 0, 88, prev?.y ?? 8),
    pinned: typeof src.pinned === 'boolean' ? src.pinned : (prev?.pinned ?? false),
    z: clampNumber(src.z, 1, 1e9, prev?.z ?? now),
    // 回收站：删除只是打标记，restore 清掉；purge 才真的从数组里拿掉
    trashed,
    // 在回收站里却没有删除时间时必须补 now：load() 会按 now - deletedAt > 30 天清理，
    // deletedAt=null 会被算成「56 年前删的」，重启一次就把这条永久清掉了。
    deletedAt: typeof src.deletedAt === 'number' ? src.deletedAt : (prev?.deletedAt ?? (trashed ? now : null)),
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  })
}

/**
 * 这次写入有没有被截断（行数 / 单行字数 / 总字数）。
 * 截断是静默的，所以要把事实告诉调用方，让 UI 能提示一句「内容太长，已截断」。
 */
function wasTruncated(src, note) {
  const srcLines = Array.isArray(src.lines) ? src.lines : null
  const inChars = srcLines !== null
    ? srcLines.reduce((sum, line) => sum + (typeof line?.text === 'string' ? line.text.length : 0), 0)
    : (typeof src.text === 'string' ? src.text.length : 0)
  const outChars = note.lines.reduce((sum, line) => sum + line.text.length, 0)
  return inChars > outChars || (srcLines !== null && srcLines.length > note.lines.length)
}

/** 首次安装的欢迎便签（只在意文件不存在时写入，不覆盖用户数据）。 */
function seedNotes() {
  const t = Date.now()
  return [
    {
      id: newId(), color: 'yellow', pinned: true, x: 5, y: 6, z: 1, ruled: true,
      text: '欢迎来到便签墙 ✨\n\n- [ ] 点一下左边的方框，就是「做完了」\n- [ ] 敲「- 」「1. 」直接变成清单\n· 拖动纸条、双击空白都能用',
      createdAt: t, updatedAt: t,
    },
    {
      id: newId(), color: 'mint', pinned: false, x: 28, y: 14, z: 2, ruled: true,
      text: '也可以让我帮你记：\n\n说一句「把这条记到便签墙」，模型就会调用 sticky_wall_add 把内容贴到这里。\n\n- [ ] 把待办写成清单也能认',
      createdAt: t + 1, updatedAt: t + 1,
    },
  ]
}

/**
 * 把插件配置里的 `storePath` 解析成绝对路径（实现搬到 lib/storage.js，这里只 re-export 给老引用）。
 * 支持：绝对路径 / `~/...` / 相对 `$DSH_HOME` 的路径；空值回落到默认的 `sticky-wall.json`。
 */
export { resolveStorePath }

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------

export function apply(ctx, config) {
  // ---- 存储路径（插件配置 storePath 可覆盖；默认 $DSH_HOME/sticky-wall.json）----
  const cfg = config !== null && typeof config === 'object' ? config : {}
  const home = String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  const defaultStorePath = join(home, 'sticky-wall.json')
  const storePath = resolveStorePath(cfg.storePath, home, defaultStorePath)

  // 换过路径时，别让老数据凭空消失：新路径还没有文件、而默认文件在，就先搬一份过去
  if (storePath !== defaultStorePath && !existsSync(storePath) && existsSync(defaultStorePath)) {
    try {
      mkdirSync(dirname(storePath), { recursive: true })
      copyFileSync(defaultStorePath, storePath)
      console.log(`[dsh-plugin-sticky-wall] 已把默认数据迁移到 ${storePath}`)
    } catch (error) {
      console.error('[dsh-plugin-sticky-wall] 迁移旧数据失败：', error?.message || String(error))
    }
  }

  const storage = createStorage({ storePath })

  /** @type {Array<object>} */
  let notes = []
  /** 坏文件被备份到哪了（空串=没发生过）。会随快照带给 UI，让用户知道「便签去哪了」。 */
  let corruptBackup = ''
  /** 启动时从「选中的文件」回退到另一个的路径（空串=没回退）。 */
  let fallbackFrom = ''
  /** 加密文件在前向兼容里的锁定态：1.9 不认识密文，绝不覆盖它，等 1.10 的解锁。 */
  let locked = false
  let lockReason = ''
  /** 解锁后缓存的派生密钥 / 盐 / KDF 参数：保存时不用每次再 scrypt（56ms）。 */
  let vaultKey = null
  let vaultSalt = ''
  let vaultKdf = null
  /** 解锁后的口令（只在内存里）：同步时要解密「其它设备」的文件，它们的 salt 各不相同。 */
  let vaultPassphrase = ''
  /** 凭据服务里的引用名（口令模式；只有用户明确「记住」才写）。 */
  const PASSPHRASE_REF = 'DSH_STICKY_WALL_PASSPHRASE'
  const GIT_TOKEN_REF = 'DSH_STICKY_WALL_GIT_TOKEN'
  let writeChain = Promise.resolve()

  /** 取凭据服务（可选依赖；宿主没有就返回 undefined）。 */
  function credentialsService() {
    try {
      return typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
    } catch {
      return undefined
    }
  }

  async function rememberPassphrase(passphrase) {
    const service = credentialsService()
    if (service === undefined || service === null || typeof service.set !== 'function') {
      throw new Error('当前宿主没有凭据服务，无法记住口令')
    }
    await service.set(PASSPHRASE_REF, passphrase)
    storage.patchConfig({ rememberPassphrase: true })
  }

  async function forgetPassphrase() {
    const service = credentialsService()
    try {
      if (service !== undefined && service !== null && typeof service.unset === 'function') await service.unset(PASSPHRASE_REF)
    } catch { /* 清不掉的口令不影响其它操作 */ }
    storage.patchConfig({ rememberPassphrase: false })
  }

  /** 把读盘数组收敛成便签；保留文件里的 createdAt/updatedAt，避免每次重启顺序全变。 */
  function normalizeLoadedList(list) {
    return (Array.isArray(list) ? list : []).map((item) => {
      const n = normalizeNote(item, undefined)
      return {
        ...n,
        createdAt: clampNumber(item?.createdAt, 0, 8.64e15, n.createdAt),
        updatedAt: clampNumber(item?.updatedAt, 0, 8.64e15, n.updatedAt),
      }
    })
  }

  /** 回收站按保留期清（只清内存 + 立即落盘），返回是否清理过。 */
  function sweepTrash() {
    const expired = notes.filter((n) => n.trashed && nowMs() - (n.deletedAt || 0) > TRASH_TTL_MS)
    if (expired.length === 0) return false
    notes = notes.filter((n) => !expired.includes(n))
    console.log(`[dsh-plugin-sticky-wall] 清理 ${expired.length} 张超过 ${TRASH_DAYS} 天的回收站便签`)
    persist('trash-ttl')
    return true
  }

  /** 持久化：明文走 storage.save；密文用缓存的密钥现场加密。写失败只记日志不抛。 */
  function persist(reason = '') {
    if (locked) return writeChain
    const mode = storage.getConfig().active
    if (mode === 'vault') {
      if (vaultKey === null || vaultSalt === '') return writeChain
      const envelope = encryptVault({
        notes,
        deviceId: storage.deviceId(),
        key: vaultKey,
        salt: vaultSalt,
        kdfParams: vaultKdf,
      })
      writeChain = storage.saveEnvelope(envelope, { mode: 'vault' })
      return writeChain
    }
    writeChain = storage.save(notes)
    return writeChain
  }

  function load() {
    const result = storage.load()
    corruptBackup = result.corruptBackup || ''
    fallbackFrom = result.fallbackFrom || ''
    if (result.encrypted === true) {
      // 密文：先锁着；有「记住的口令」再异步自动解锁（见 boot 末尾）
      locked = true
      lockReason = '便签数据已加密：请输入口令解锁'
      notes = []
      return result
    }
    locked = false
    lockReason = ''
    const list = Array.isArray(result.notes) ? result.notes : []
    // 读盘不截断：截断 = 静默丢数据（写入侧已经限流，这里只做提示，绝不删东西）
    if (list.length > MAX_NOTES + MAX_TRASH) {
      console.warn(`[dsh-plugin-sticky-wall] ${storePath} 里有 ${list.length} 条（上限 ${MAX_NOTES} + 回收站 ${MAX_TRASH}），已全部载入；新增会被拒绝，建议清理回收站`)
    }
    notes = normalizeLoadedList(list)
    sweepTrash()
    return result
  }

  const loaded = load()
  if (loaded.missing === true) {
    notes = seedNotes()
    persist('init').then(() => {
      console.log(`[dsh-plugin-sticky-wall] 已初始化 ${storePath}（${notes.length} 条欢迎便签）`)
    })
  } else if (loaded.needsUpgrade === true && loaded.corruptBackup === undefined) {
    // 老 v1 文件升级成 v2 信封（有校验和、带 savedAt）
    persist('upgrade')
  }

  // -------------------------------------------------------------------------
  // 加密：解锁 / 锁定 / 启用 / 关闭
  // -------------------------------------------------------------------------

  /**
   * 用口令解锁当前 vault。成功后缓存派生密钥，后续保存不用每次 scrypt。
   * @param {string} passphrase
   * @returns {{ notes: Array }}
   */
  function unlockWith(passphrase) {
    const result = storage.load()
    if (result.encrypted !== true || !isEncryptedEnvelope(result.envelope)) {
      throw Object.assign(new Error('当前没有加密数据需要解锁'), { code: 'E_NOT_LOCKED' })
    }
    const decoded = decryptVault(result.envelope, passphrase)
    notes = normalizeLoadedList(decoded.notes)
    vaultKey = decoded.key
    vaultSalt = decoded.salt
    vaultPassphrase = passphrase
    const params = result.envelope?.crypto?.kdfParams ?? {}
    vaultKdf = {
      N: Number(params.N) || KDF_DEFAULTS.N,
      r: Number(params.r) || KDF_DEFAULTS.r,
      p: Number(params.p) || KDF_DEFAULTS.p,
      maxmem: Number(params.maxmem) || KDF_DEFAULTS.maxmem,
    }
    locked = false
    lockReason = ''
    autoUnlockError = ''
    cancelAutoUnlock()
    sweepTrash()
    return { notes }
  }

  /** 立即锁定：清掉内存里的密钥和便签（记住的口令保留在凭据里，下次启动还能自动解锁）。 */
  function lockNow() {
    if (storage.getConfig().active !== 'vault') return false
    vaultKey = null
    vaultSalt = ''
    vaultKdf = null
    vaultPassphrase = ''
    notes = []
    locked = true
    lockReason = '便签数据已加密：请输入口令解锁'
    autoUnlockError = ''
    cancelAutoUnlock()
    return true
  }

  /**
   * 启用加密：写 vault → 读回解密校验 → 切 active →（按用户选择）删明文。
   * @param {{ passphrase: string, keepPlain?: boolean, remember?: boolean }} input
   */
  async function enableEncryption(input) {
    const passphrase = typeof input.passphrase === 'string' ? input.passphrase : ''
    if (passphrase.length < 8) throw new Error('口令至少 8 位（丢了不可恢复，请用长一点的）')
    if (storage.getConfig().active === 'vault') throw new Error('已经处于加密模式')
    if (locked) throw new Error('当前是锁定态，先解锁再改加密设置')

    const salt = newSalt()
    const key = deriveKey(passphrase, Buffer.from(salt, 'base64'), KDF_DEFAULTS)
    const envelope = encryptVault({
      notes,
      deviceId: storage.deviceId(),
      key,
      salt,
      kdfParams: KDF_DEFAULTS,
    })
    // 先验证这份密文真的能解开，再切 active —— 写坏了绝不能把用户锁在外面
    const verify = decryptVault(envelope, passphrase)
    if (verify.notes.length !== notes.length) throw new Error('加密自检失败（条数不一致），已中止')

    await storage.saveEnvelope(envelope, { mode: 'vault' })
    await storage.flush()
    // 写盘失败时 storage 只记日志不抛：必须从磁盘读回来验证，验不过绝不动明文、不切 active
    const written = storage.readEnvelopeFile('vault')
    const onDisk = decryptVault(written.envelope, passphrase)
    if (onDisk.notes.length !== notes.length) throw new Error('加密自检失败（磁盘上的条数不一致），已中止')
    storage.setActive('vault')
    vaultKey = key
    vaultSalt = salt
    vaultKdf = { ...KDF_DEFAULTS }
    vaultPassphrase = passphrase
    locked = false
    lockReason = ''

    const warnings = []
    if (input.remember === true) {
      try {
        await rememberPassphrase(passphrase)
      } catch (error) {
        warnings.push('口令没能记进凭据服务：' + (error?.message || String(error)))
      }
    }
    if (input.keepPlain !== true) {
      try {
        storage.deleteFile('plain')
      } catch (error) {
        warnings.push('明文文件删除失败，请手动删除：' + (error?.message || String(error)))
      }
    }
    return { warnings }
  }

  /** 关闭加密：写一份明文 → 切 active → 保留 vault（可手动删）。 */
  async function disableEncryption() {
    if (storage.getConfig().active !== 'vault') throw new Error('当前没有启用加密')
    if (locked) throw new Error('请先解锁再关闭加密')
    storage.snapshot('pre-decrypt')
    await storage.save(notes, { mode: 'plain' })
    await storage.flush()
    if (storage.fileInfo('plain').exists !== true) throw new Error('写明文失败，已保留加密模式（可重试）')
    storage.setActive('plain')
    vaultKey = null
    vaultSalt = ''
    vaultKdf = null
    vaultPassphrase = ''
    if (storage.getConfig().sync.enabled === true) {
      // 同步只接受密文：关掉加密就顺手关同步，避免下一轮自动同步报错
      storage.patchConfig({ sync: { enabled: false } })
      scheduleSync()
    }
    if (storage.getConfig().rememberPassphrase === true) await forgetPassphrase()
    return {}
  }

  // -------------------------------------------------------------------------
  // 云同步：git（每设备一个文件；仓库里只放密文）
  // -------------------------------------------------------------------------

  const git = createGit()
  const repoDir = join(home, 'sticky-wall-repo')
  /** undefined/字符串/null 由 createGit 管；这里只缓存探测结果给 UI。 */
  let gitInfo = { checked: false, version: null }
  let gitTokenPresent = false
  let syncTimer = null
  let syncing = false
  let syncLast = { at: 0, devices: 0, added: 0, updated: 0, conflicts: 0, pushed: false, errors: [] }

  async function readGitToken() {
    const service = credentialsService()
    if (service === undefined || service === null || typeof service.resolve !== 'function') return ''
    try {
      const found = await service.resolve(GIT_TOKEN_REF)
      return typeof found?.value === 'string' ? found.value : ''
    } catch {
      return ''
    }
  }

  async function writeGitToken(value) {
    const service = credentialsService()
    if (service === undefined || service === null) throw new Error('当前宿主没有凭据服务，无法保存 git 令牌')
    if (value === '') {
      if (typeof service.unset === 'function') await service.unset(GIT_TOKEN_REF)
      gitTokenPresent = false
      return
    }
    if (typeof service.set !== 'function') throw new Error('当前宿主凭据服务不可写')
    await service.set(GIT_TOKEN_REF, value)
    gitTokenPresent = true
  }

  const gitReady = (async () => {
    const version = await git.version()
    gitInfo = { checked: true, version }
    if (version !== null) {
      gitTokenPresent = (await readGitToken()) !== ''
    }
    return gitInfo
  })()

  /** 给 UI 的同步状态（永远不含令牌/口令）。 */
  function syncStatus() {
    const conf = storage.getConfig().sync
    return {
      enabled: conf.enabled,
      remote: conf.remote,
      userName: conf.userName,
      branch: conf.branch,
      intervalMinutes: conf.intervalMinutes,
      syncOnStart: conf.syncOnStart,
      lastSyncAt: conf.lastSyncAt,
      lastError: conf.lastError,
      lastCommit: conf.lastCommit,
      available: gitInfo.version !== null,
      checking: gitInfo.checked !== true,
      gitVersion: gitInfo.version || '',
      tokenConfigured: gitTokenPresent,
      credentialsAvailable: credentialsService() !== undefined && credentialsService() !== null,
      syncing,
      last: syncLast,
      encrypted: storage.getConfig().active === 'vault',
      locked,
    }
  }

  function requireSyncReady() {
    const conf = storage.getConfig().sync
    if (gitInfo.checked !== true) throw new Error('正在检测本机 git，请稍后再试')
    if (gitInfo.version === null) throw new Error('未检测到 git：请先安装 Git，同步才可用')
    if (conf.remote === '') throw new Error('请先填写仓库地址')
    if (storage.getConfig().active !== 'vault') throw new Error('同步只支持加密数据：先在「数据保护」里启用加密')
    if (locked || vaultKey === null || vaultPassphrase === '') throw new Error('请先解锁再同步')
    return conf
  }

  /** 拉远端 → 解密各设备文件 → LWW 合并 → 写回本地。 */
  async function pullAndMerge(conf, token) {
    const empty = await git.fetchReset({
      repoDir,
      remote: conf.remote,
      userName: conf.userName,
      token,
      branch: conf.branch,
    })
    const files = empty.empty === true ? [] : git.readDevices(repoDir)
    const remoteSets = []
    const errors = []
    for (const file of files) {
      // 自己那条以本机为准：拉回来反而可能把本机「彻底删除」的东西复活
      if (file.deviceId === storage.deviceId()) continue
      try {
        const envelope = JSON.parse(file.text)
        if (!isEncryptedEnvelope(envelope)) {
          errors.push(`${file.name}: 不是加密信封`)
          continue
        }
        const decoded = decryptVault(envelope, vaultPassphrase)
        remoteSets.push({ deviceId: file.deviceId, notes: decoded.notes })
      } catch (error) {
        errors.push(`${file.name}: ${error?.message || String(error)}`)
      }
    }
    const merged = mergeNotes(notes, remoteSets, {
      lastSyncAt: conf.lastSyncAt,
      now: Date.now(),
      deviceId: storage.deviceId(),
    })
    notes = merged.notes
    await persist('sync')
    await writeChain
    return { merged, devices: remoteSets.length, errors }
  }

  /** 写自己的设备文件 → commit → push。 */
  async function writeAndPush(conf, token) {
    if (locked || vaultKey === null || vaultPassphrase === '') {
      throw new Error('同步过程中便签墙被锁定，已中止（没有推送任何东西）')
    }
    const envelope = encryptVault({
      notes,
      deviceId: storage.deviceId(),
      key: vaultKey,
      salt: vaultSalt,
      kdfParams: vaultKdf,
    })
    git.writeDevice(repoDir, storage.deviceId(), envelope)
    if (!(await git.hasChanges(repoDir))) return { pushed: false, commit: conf.lastCommit }
    await git.commit(repoDir, `sync: ${storage.deviceId()} ${new Date().toISOString()}`)
    await git.push({ repoDir, remote: conf.remote, userName: conf.userName, token, branch: conf.branch })
    return { pushed: true, commit: await git.head(repoDir) }
  }

  /**
   * 同步一次。并发时拒绝；push 被拒（远端有新提交）自动拉一次再重试一次。
   * @param {{ force?: boolean }} [options]
   */
  async function syncNow(options = {}) {
    if (syncing) throw new Error('同步正在进行中')
    const conf = requireSyncReady()
    if (conf.enabled !== true && options.force !== true) throw new Error('同步未启用')
    const token = await readGitToken()
    syncing = true
    try {
      await git.ensureRepo({ repoDir, remote: conf.remote, userName: conf.userName, token })
      let pulled = await pullAndMerge(conf, token)
      let pushed
      try {
        pushed = await writeAndPush(conf, token)
      } catch (error) {
        if (error?.code !== 'E_GIT_PUSH_REJECTED') throw error
        pulled = await pullAndMerge(conf, token)
        pushed = await writeAndPush(conf, token)
      }
      const at = Date.now()
      storage.patchConfig({ sync: { lastSyncAt: at, lastError: '', lastCommit: pushed.commit || '' } })
      syncLast = {
        at,
        devices: pulled.devices + 1,
        added: pulled.merged.added,
        updated: pulled.merged.updated,
        conflicts: pulled.merged.conflicts,
        pushed: pushed.pushed === true,
        errors: pulled.errors,
      }
      return syncLast
    } catch (error) {
      storage.patchConfig({ sync: { lastError: String(error?.message || error).slice(0, 300) } })
      throw error
    } finally {
      syncing = false
    }
  }

  function scheduleSync() {
    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    const conf = storage.getConfig().sync
    if (conf.enabled !== true || conf.intervalMinutes < 5) return
    syncTimer = setTimeout(async () => {
      syncTimer = null
      try {
        if (locked !== true && storage.getConfig().active === 'vault' && gitInfo.version !== null) await syncNow()
      } catch (error) {
        console.error('[dsh-plugin-sticky-wall] 自动同步失败：', error?.message || String(error))
      }
      scheduleSync()
    }, conf.intervalMinutes * 60_000)
    if (typeof syncTimer.unref === 'function') syncTimer.unref()
  }

  void gitReady.then(() => {
    scheduleSync()
    const conf = storage.getConfig().sync
    if (conf.enabled === true && conf.syncOnStart === true) {
      setTimeout(() => {
        if (locked !== true) syncNow().catch((error) => console.error('[dsh-plugin-sticky-wall] 启动同步失败：', error?.message || String(error)))
      }, 2500)
    }
  })

  async function testSync(overrides = {}) {
    const conf = storage.getConfig().sync
    const remote = typeof overrides.remote === 'string' && overrides.remote.trim() !== '' ? overrides.remote.trim() : conf.remote
    const userName = typeof overrides.userName === 'string' && overrides.userName.trim() !== '' ? overrides.userName.trim() : conf.userName
    const token = typeof overrides.token === 'string' && overrides.token !== '' ? overrides.token : await readGitToken()
    if (gitInfo.checked !== true) await gitReady
    if (gitInfo.version === null) throw new Error('未检测到 git：请先安装 Git')
    return git.test({ remote, userName, token })
  }

  // 启动时如果有「记住的口令」，异步自动解锁（不阻塞 apply）。
  // 注意：apply 执行时 credentials 服务可能还没挂好，ctx.get 会返回 undefined；
  // 所以这里不能只试一次，要等服务可用 + 短重试，否则用户每次重启都会看到解锁卡。
  let autoUnlockError = ''
  let autoUnlockTimer = null
  let autoUnlockAttempts = 0

  function scheduleAutoUnlock(delay) {
    if (autoUnlockTimer !== null) return
    autoUnlockTimer = setTimeout(() => {
      autoUnlockTimer = null
      void tryAutoUnlock()
    }, delay === undefined ? 0 : delay)
    if (typeof autoUnlockTimer.unref === 'function') autoUnlockTimer.unref()
  }

  function cancelAutoUnlock() {
    if (autoUnlockTimer !== null) {
      clearTimeout(autoUnlockTimer)
      autoUnlockTimer = null
    }
    autoUnlockAttempts = 0
  }

  /** 锁定期间客户端轮询时顺手再踢一次：凭据服务晚到也能尽快解锁。 */
  function maybeKickAutoUnlock() {
    if (locked !== true) return
    if (storage.getConfig().rememberPassphrase !== true) return
    if (autoUnlockError !== '') return
    if (autoUnlockTimer !== null) return
    scheduleAutoUnlock(0)
  }

  async function tryAutoUnlock() {
    if (locked !== true) return
    if (storage.getConfig().rememberPassphrase !== true) return
    const service = credentialsService()
    if (service === undefined || service === null || typeof service.resolve !== 'function') {
      // 服务可能在上电后几百毫秒才注册；最多等 10 秒，避免无限定时器
      if (autoUnlockAttempts < 20) {
        autoUnlockAttempts += 1
        scheduleAutoUnlock(500)
      } else {
        autoUnlockError = '宿主凭据服务没有就绪'
      }
      return
    }
    try {
      const found = await service.resolve(PASSPHRASE_REF)
      let pass = typeof found?.value === 'string' ? found.value : ''
      // 有些凭据实现会把 YAML 的引号一起带出来，兜底去掉一层
      if (pass.length >= 2 && ((pass.startsWith('"') && pass.endsWith('"')) || (pass.startsWith("'") && pass.endsWith("'")))) {
        pass = pass.slice(1, -1)
      }
      if (pass === '') {
        autoUnlockError = '凭据里没有口令'
        return
      }
      unlockWith(pass)
      autoUnlockError = ''
      console.log('[dsh-plugin-sticky-wall] 已用记住的口令自动解锁')
    } catch (error) {
      autoUnlockError = error?.message || String(error)
      console.error('[dsh-plugin-sticky-wall] 自动解锁失败：', autoUnlockError)
    }
  }

  if (locked) {
    scheduleAutoUnlock(0)
    // 可选依赖注入：credentials 服务晚到时再触发一次
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['credentials'], () => scheduleAutoUnlock(0))
      } catch { /* 宿主不支持可选注入就算了，setTimeout 重试兜底 */ }
    }
  }

  // ---- 变更入口（HTTP 与工具共用同一套语义） ----

  /**
   * 批量 upsert：同 id 更新，缺 id 新建。
   * 上限只数「墙上的」（回收站里的不该占墙面名额）。
   * @returns {{ saved: Array<object>, skipped: number, full: boolean, truncated: boolean }}
   */
  function upsertMany(inputs) {
    const saved = []
    let skipped = 0
    let full = false
    let truncated = false
    const wallCount = () => notes.filter((n) => !n.trashed).length
    for (const input of Array.isArray(inputs) ? inputs : []) {
      if (input === null || typeof input !== 'object') { skipped += 1; continue }
      const id = typeof input.id === 'string' ? input.id : ''
      const existing = id === '' ? undefined : notes.find((n) => n.id === id)
      const note = normalizeNote(input, existing)
      if (wasTruncated(input, note)) truncated = true
      if (existing === undefined) {
        const hasText = typeof input.text === 'string' && input.text.trim() !== ''
        // 既没有 id 也没有正文的空壳请求直接丢弃，别在墙上留空白纸
        if (id === '' && !hasText) { skipped += 1; continue }
        if (wallCount() >= MAX_NOTES) { skipped += 1; full = true; continue }
        notes.push(note)
      } else {
        Object.assign(existing, note)
      }
      saved.push(note)
    }
    if (saved.length > 0) persist()
    return { saved, skipped, full, truncated }
  }

  /** 回收站超量时挤掉最旧的几张（只在删除动作里调用，并打日志，让「丢」可追溯）。 */
  function trimTrash() {
    const trashed = notes.filter((n) => n.trashed).sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0))
    if (trashed.length <= MAX_TRASH) return 0
    const drop = new Set(trashed.slice(MAX_TRASH).map((n) => n.id))
    notes = notes.filter((n) => !drop.has(n.id))
    console.log(`[dsh-plugin-sticky-wall] 回收站已满 ${MAX_TRASH} 张，挤掉最旧的 ${drop.size} 张`)
    return drop.size
  }

  function removeNote(id) {
    // 删除 = 打进回收站（软删除），恢复或清空回收站才真的没了
    const note = notes.find((n) => n.id === id && !n.trashed)
    if (note === undefined) return null
    note.trashed = true
    note.deletedAt = nowMs()
    trimTrash()
    persist()
    return note
  }

  function restoreNote(id) {
    const note = notes.find((n) => n.id === id && n.trashed)
    if (note === undefined) return null
    note.trashed = false
    note.deletedAt = null
    // 回到墙面时放到最上层，免得被别的纸压住看不见
    note.z = notes.reduce((max, n) => Math.max(max, n.z || 0), 0) + 1
    persist()
    return note
  }

  function purgeNote(id) {
    const index = notes.findIndex((n) => n.id === id && n.trashed)
    if (index === -1) return false
    notes.splice(index, 1)
    persist()
    return true
  }

  function purgeAllTrash() {
    const count = notes.filter((n) => n.trashed).length
    if (count > 0) storage.snapshot('pre-purge-all')
    notes = notes.filter((n) => !n.trashed)
    persist('purge-all')
    return count
  }

  /** 清空墙面：也是打进回收站，不是直接烧掉。 */
  function clearWall() {
    const now = nowMs()
    let count = 0
    for (const note of notes) {
      if (note.trashed) continue
      note.trashed = true
      note.deletedAt = now
      count += 1
    }
    if (count > 0) {
      trimTrash()
      persist()
    }
    return count
  }

  const wallNotes = () => [...notes].filter((n) => !n.trashed)
  const trashNotes = () => [...notes].filter((n) => n.trashed).sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0))
  const sorted = () => wallNotes().sort((a, b) => (a.z - b.z) || (a.updatedAt - b.updatedAt))

  /**
   * 给 HTTP / 客户端的一致快照：墙上的 + 回收站的 + 存储位置。
   * `withTrash=false` 时只给条数（轮询用）——回收站可能有几百张，没必要每 6 秒全传一遍。
   */
  const snapshotBody = (withTrash = true) => {
    const trash = trashNotes()
    const info = storage.stats()
    return {
      notes: sorted(),
      trash: withTrash ? trash : [],
      trashCount: trash.length,
      colors: COLORS,
      store: {
        path: info.path,
        defaultPath: defaultStorePath,
        configured: storePath !== defaultStorePath,
        backup: corruptBackup,
        bytes: info.bytes,
        version: PACKAGE_VERSION,
        mode: info.mode,
        plainPath: info.plainPath,
        vaultPath: info.vaultPath,
        configPath: info.configPath,
        backupDir: info.backupDir,
        fallback: fallbackFrom,
        deviceId: info.deviceId,
        locked,
        lockReason,
        autoUnlockError,
        encrypted: info.mode === 'vault',
        rememberPassphrase: info.rememberPassphrase,
        credentialsAvailable: credentialsService() !== undefined && credentialsService() !== null,
        files: info.files,
        sync: syncStatus(),
      },
    }
  }

  /** 导出用的完整数据：墙上 + 回收站，原样（含未知字段），给用户自己备份。 */
  const exportBody = () => ({
    version: 1,
    app: 'dsh-plugin-sticky-wall',
    packageVersion: PACKAGE_VERSION,
    exportedAt: new Date(nowMs()).toISOString(),
    notes,
  })

  /**
   * 导入：`mode=replace` 整体替换（含回收站），`mode=merge` 只把文件里的便签加进来。
   * 合并时为避免覆盖现有内容，撞 id 的会换一个新 id。
   * @returns {{ added: number, replaced: boolean }}
   */
  function importNotes(rawNotes, mode) {
    const list = Array.isArray(rawNotes) ? rawNotes : []
    const parsed = list
      .filter((item) => item !== null && typeof item === 'object')
      .slice(0, MAX_NOTES + MAX_TRASH)
      .map((item) => normalizeNote(item, undefined))
    if (parsed.length === 0) throw new Error('文件里没有可导入的便签')
    if (mode === 'replace') {
      // 整体替换是不可逆的：先把当前文件存一份事件快照，再换
      storage.snapshot('pre-import-replace')
      notes = parsed
      persist('import-replace')
      return { added: parsed.length, replaced: true }
    }
    const taken = new Set(notes.map((n) => n.id))
    let added = 0
    for (const note of parsed) {
      if (!note.trashed && wallNotes().length >= MAX_NOTES) break
      if (taken.has(note.id)) note.id = newId()
      taken.add(note.id)
      // 合并进来的纸放最上层，免得被压住看不见
      note.z = notes.reduce((max, n) => Math.max(max, n.z || 0), 0) + 1
      notes.push(note)
      added += 1
    }
    if (added > 0) persist()
    return { added, replaced: false }
  }

  // ---- HTTP 端点（Client 半侧同源 fetch） ----

  async function readJson(req, limit = MAX_BODY_BYTES) {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > limit) throw new Error('请求体过大（上限 ' + Math.round(limit / 1024 / 1024 * 10) / 10 + 'MB）')
      chunks.push(buf)
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    if (raw === '') return {}
    return JSON.parse(raw)
  }

  function sendJson(res, status, body) {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(payload)
  }

  /**
   * 同源校验：挡住「本机其它页面」用简单请求（text/plain，不触发预检）偷偷改便签。
   * 浏览器发的请求会带 Sec-Fetch-Site / Origin；非浏览器（脚本、探针）两者都没有，放行。
   * @returns {string} 空串=放行，否则是拒绝原因
   */
  function rejectReason(req) {
    const site = String(req.headers['sec-fetch-site'] || '')
    if (site === 'cross-site' || site === 'same-site') return '拒绝跨站请求'
    const origin = String(req.headers.origin || '')
    if (origin !== '' && origin !== 'null') {
      let host = ''
      try { host = new URL(origin).host } catch { return '来源不合法' }
      if (host !== String(req.headers.host || '')) return '拒绝跨站请求'
    }
    return ''
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      const url = req.url || ''
      const route = url.split('?')[0]
      const action = route.startsWith(API_PREFIX) ? route.slice(API_PREFIX.length) : route
      // ?trash=0 表示「只给回收站条数，不要明细」（客户端轮询用）
      let withTrash = true
      const queryStart = url.indexOf('?')
      if (queryStart !== -1) {
        const params = new URLSearchParams(url.slice(queryStart + 1))
        if (params.get('trash') === '0') withTrash = false
      }
      try {
        const denied = rejectReason(req)
        if (denied !== '') {
          sendJson(res, 403, { ok: false, error: denied })
          return
        }
        if (req.method === 'GET' && (action === '/snapshot' || action === '/')) {
          maybeKickAutoUnlock()
          sendJson(res, 200, Object.assign({ ok: true }, snapshotBody(withTrash)))
          return
        }
        // 加密锁定：除快照和「解锁」外一律拒绝，绝不让低版本把密文当空墙覆盖掉
        if (locked && !(req.method === 'POST' && (action === '/unlock' || action === '/unlock/remembered'))) {
          sendJson(res, 423, { ok: false, locked: true, error: lockReason })
          return
        }
        // 导出：墙上 + 回收站原样吐出来，客户端自己存成文件
        if (req.method === 'GET' && action === '/export') {
          sendJson(res, 200, Object.assign({ ok: true }, exportBody()))
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'GET, POST' })
          res.end('method not allowed')
          return
        }
        // 只收 JSON：跨站的简单请求只能用 text/plain / 表单，这一条直接把它们挡在门外
        const contentType = String(req.headers['content-type'] || '').toLowerCase()
        if (!contentType.startsWith('application/json')) {
          sendJson(res, 415, { ok: false, error: '只接受 application/json' })
          return
        }

        const body = await readJson(req, action === '/import' ? MAX_IMPORT_BYTES : MAX_BODY_BYTES)
        // 所有改动都等落盘再回包：「已保存」才对得起用户，进程被强杀也不丢刚写的东西
        const durable = () => writeChain

        if (action === '/snapshot') {
          sendJson(res, 200, Object.assign({ ok: true }, snapshotBody(withTrash)))
          return
        }

        // ---- 加密：解锁 / 锁定 / 启用 / 关闭 / 删除副本 ----

        if (action === '/unlock') {
          const passphrase = typeof body?.passphrase === 'string' ? body.passphrase : ''
          if (passphrase === '') {
            sendJson(res, 400, { ok: false, error: '请输入口令' })
            return
          }
          try {
            unlockWith(passphrase)
            let remembered = false
            if (body?.remember === true) {
              try {
                await rememberPassphrase(passphrase)
                remembered = true
              } catch (error) {
                console.error('[dsh-plugin-sticky-wall] 记住口令失败：', error?.message || String(error))
              }
            }
            sendJson(res, 200, Object.assign({ ok: true, remembered }, snapshotBody()))
          } catch (error) {
            const wrong = error?.code === 'E_BAD_PASSPHRASE'
            sendJson(res, wrong ? 401 : 400, { ok: false, error: wrong ? '口令不对（或文件已损坏）' : (error?.message || String(error)) })
          }
          return
        }

        if (action === '/unlock/remembered') {
          if (storage.getConfig().rememberPassphrase !== true) {
            sendJson(res, 400, { ok: false, error: '没有记住的口令（先在加密设置里勾选记住）' })
            return
          }
          autoUnlockError = ''
          autoUnlockAttempts = 0
          scheduleAutoUnlock(0)
          sendJson(res, 200, { ok: true, pending: true })
          return
        }

        if (action === '/lock') {
          await durable()
          const ok = lockNow()
          sendJson(res, ok ? 200 : 400, ok
            ? Object.assign({ ok: true }, snapshotBody())
            : { ok: false, error: '当前没有启用加密' })
          return
        }

        if (action === '/security/enable') {
          try {
            const result = await enableEncryption({
              passphrase: typeof body?.passphrase === 'string' ? body.passphrase : '',
              keepPlain: body?.keepPlain === true,
              remember: body?.remember === true,
            })
            await durable()
            sendJson(res, 200, Object.assign({ ok: true, warnings: result.warnings }, snapshotBody()))
          } catch (error) {
            sendJson(res, 400, { ok: false, error: error?.message || String(error) })
          }
          return
        }

        if (action === '/security/disable') {
          try {
            await disableEncryption()
            await durable()
            sendJson(res, 200, Object.assign({ ok: true }, snapshotBody()))
          } catch (error) {
            sendJson(res, 400, { ok: false, error: error?.message || String(error) })
          }
          return
        }

        if (action === '/security/remove-plain' || action === '/security/remove-vault') {
          const which = action === '/security/remove-plain' ? 'plain' : 'vault'
          if (body?.confirm !== true) {
            sendJson(res, 400, { ok: false, error: '删除副本需要 confirm:true' })
            return
          }
          if (storage.getConfig().active === which) {
            sendJson(res, 400, { ok: false, error: '当前生效的文件不能删（先切到另一个模式）' })
            return
          }
          try {
            const removed = storage.deleteFile(which)
            sendJson(res, 200, Object.assign({ ok: true, removed }, snapshotBody()))
          } catch (error) {
            sendJson(res, 400, { ok: false, error: '删除失败：' + (error?.message || String(error)) })
          }
          return
        }

        if (action === '/security/forget') {
          await forgetPassphrase()
          sendJson(res, 200, Object.assign({ ok: true }, snapshotBody()))
          return
        }

        // ---- 云同步（git） ----

        if (action === '/sync/test') {
          try {
            const result = await testSync(body ?? {})
            sendJson(res, 200, Object.assign({ ok: true, git: { available: true, version: gitInfo.version } }, result))
          } catch (error) {
            sendJson(res, 400, { ok: false, error: error?.message || String(error) })
          }
          return
        }

        if (action === '/sync/config') {
          const current = storage.getConfig().sync
          const patch = {}
          if (typeof body?.remote === 'string') {
            const remote = body.remote.trim()
            if (remote !== '' && !/^(https?:\/\/|ssh:\/\/|git@|file:\/\/|[A-Za-z]:[\\/]|\/)/.test(remote)) {
              sendJson(res, 400, { ok: false, error: '仓库地址看起来不合法（支持 https:// / ssh:// / git@ / file:// 或绝对路径）' })
              return
            }
            patch.remote = remote
          }
          if (typeof body?.userName === 'string') {
            const userName = body.userName.trim()
            if (!/^[A-Za-z0-9._-]{1,60}$/.test(userName)) {
              sendJson(res, 400, { ok: false, error: '用户名不合法（CNB 固定填 cnb）' })
              return
            }
            patch.userName = userName
          }
          if (typeof body?.branch === 'string') {
            const branch = body.branch.trim()
            if (!/^[A-Za-z0-9._\/-]{1,100}$/.test(branch)) {
              sendJson(res, 400, { ok: false, error: '分支名不合法' })
              return
            }
            patch.branch = branch
          }
          if (typeof body?.intervalMinutes === 'number') {
            if (![0, 5, 15, 30, 60].includes(body.intervalMinutes)) {
              sendJson(res, 400, { ok: false, error: '同步频率只能是 0/5/15/30/60 分钟' })
              return
            }
            patch.intervalMinutes = body.intervalMinutes
          }
          if (typeof body?.syncOnStart === 'boolean') patch.syncOnStart = body.syncOnStart
          if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled

          const next = { ...current, ...patch }
          if (next.enabled === true) {
            if (next.remote === '') {
              sendJson(res, 400, { ok: false, error: '启用同步前请先填仓库地址' })
              return
            }
            if (storage.getConfig().active !== 'vault' || locked) {
              sendJson(res, 400, { ok: false, error: '同步只支持加密数据：先启用并解锁加密' })
              return
            }
            await gitReady
            if (gitInfo.version === null) {
              sendJson(res, 400, { ok: false, error: '未检测到 git：请先安装 Git' })
              return
            }
            const tokenForTest = typeof body?.token === 'string' && body.token !== '' ? body.token : await readGitToken()
            try {
              await git.test({ remote: next.remote, userName: next.userName, token: tokenForTest })
            } catch (error) {
              sendJson(res, 400, { ok: false, error: '连接测试失败：' + (error?.message || String(error)) })
              return
            }
          }

          // 令牌最后写：连接测试通过才落库
          if (typeof body?.token === 'string' && body.token !== '') {
            try {
              await writeGitToken(body.token)
            } catch (error) {
              sendJson(res, 400, { ok: false, error: error?.message || String(error) })
              return
            }
          }
          if (body?.clearToken === true) await writeGitToken('')

          storage.patchConfig({ sync: patch })
          scheduleSync()
          sendJson(res, 200, Object.assign({ ok: true }, snapshotBody()))
          return
        }

        if (action === '/sync/now') {
          try {
            const last = await syncNow({ force: body?.force === true })
            sendJson(res, 200, Object.assign({ ok: true, last }, snapshotBody()))
          } catch (error) {
            sendJson(res, 400, { ok: false, error: error?.message || String(error) })
          }
          return
        }

        if (action === '/sync/clear-token') {
          await writeGitToken('')
          sendJson(res, 200, Object.assign({ ok: true }, snapshotBody()))
          return
        }

        if (action === '/export/encrypted') {          const passphrase = typeof body?.passphrase === 'string' ? body.passphrase : ''
          if (passphrase.length < 8) {
            sendJson(res, 400, { ok: false, error: '导出用的口令至少 8 位' })
            return
          }
          const salt = newSalt()
          const envelope = encryptVault({ notes, deviceId: storage.deviceId(), passphrase, salt, kdfParams: KDF_DEFAULTS })
          sendJson(res, 200, {
            ok: true,
            app: 'dsh-plugin-sticky-wall',
            packageVersion: PACKAGE_VERSION,
            exportedAt: new Date(nowMs()).toISOString(),
            envelope,
          })
          return
        }

        if (action === '/import') {
          const mode = body?.mode === 'replace' ? 'replace' : 'merge'
          // 覆盖现有是不可逆的：客户端要点两次，服务端再要一次 confirm，挡住本机脚本一键换墙
          if (mode === 'replace' && body?.confirm !== true) {
            sendJson(res, 400, { ok: false, error: '覆盖现有需要 confirm:true（请先在面板里二次确认）' })
            return
          }
          const rawNotes = Array.isArray(body?.notes) ? body.notes : (Array.isArray(body?.data?.notes) ? body.data.notes : [])
          let incoming = rawNotes
          // 加密备份：先解密再走同一套 merge/replace 语义
          if (isEncryptedEnvelope(body?.envelope)) {
            try {
              const decoded = decryptVault(body.envelope, typeof body?.passphrase === 'string' ? body.passphrase : '')
              incoming = decoded.notes
            } catch (error) {
              const wrong = error?.code === 'E_BAD_PASSPHRASE'
              sendJson(res, wrong ? 401 : 400, { ok: false, error: wrong ? '口令不对，无法解密这个备份' : (error?.message || String(error)) })
              return
            }
          }
          const result = importNotes(incoming, mode)
          await durable()
          sendJson(res, 200, Object.assign({ ok: true, added: result.added, replaced: result.replaced }, snapshotBody()))
          return
        }

        if (action === '/upsert') {
          const inputs = Array.isArray(body?.notes) ? body.notes : (body?.note ? [body.note] : [])
          if (inputs.length === 0) {
            sendJson(res, 400, { ok: false, error: '缺少 notes' })
            return
          }
          const result = upsertMany(inputs)
          await durable()
          const head = { ok: true, saved: result.saved.map((n) => n.id), skipped: result.skipped, full: result.full, truncated: result.truncated }
          // light：保存回包不带整面墙（客户端每次都传它，500 张时这会多传约 1MB）
          if (body?.light === true) {
            sendJson(res, 200, Object.assign(head, { savedAt: Date.now() }))
            return
          }
          sendJson(res, 200, Object.assign(head, snapshotBody()))
          return
        }

        if (action === '/remove') {
          const note = removeNote(typeof body?.id === 'string' ? body.id : '')
          await durable()
          sendJson(res, note === null ? 404 : 200, note === null
            ? { ok: false, error: '未找到该便签' }
            : Object.assign({ ok: true, trashed: note.id }, snapshotBody()))
          return
        }

        if (action === '/restore') {
          const note = restoreNote(typeof body?.id === 'string' ? body.id : '')
          await durable()
          sendJson(res, note === null ? 404 : 200, note === null
            ? { ok: false, error: '回收站里没有这张便签' }
            : Object.assign({ ok: true, restored: note.id }, snapshotBody()))
          return
        }

        if (action === '/purge') {
          const ok = purgeNote(typeof body?.id === 'string' ? body.id : '')
          await durable()
          sendJson(res, ok ? 200 : 404, ok
            ? Object.assign({ ok: true }, snapshotBody())
            : { ok: false, error: '回收站里没有这张便签' })
          return
        }

        if (action === '/purge-all') {
          const removed = purgeAllTrash()
          await durable()
          sendJson(res, 200, Object.assign({ ok: true, removed }, snapshotBody()))
          return
        }

        if (action === '/clear') {
          const count = clearWall()
          await durable()
          sendJson(res, 200, Object.assign({ ok: true, removed: count }, snapshotBody()))
          return
        }

        sendJson(res, 404, { ok: false, error: `未知端点 ${action || '/'}` })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error?.message || String(error) })
      }
    },
  }), 'dsh-plugin-sticky-wall: http')

  // ---- 模型工具 ----

  /** 模型看到的一条便签（紧凑、可读）。 */
  function describeNote(note, index) {
    const pin = note.pinned ? '📌 ' : ''
    return `${index + 1}. ${pin}[${note.id}] ${COLOR_LABEL[note.color] || note.color} · ${stamp(note.updatedAt)}\n   ${oneLine(note.text, 200) || '（空白）'}`
  }

  function listNotesText(filter, query) {
    let list = sorted()
    if (filter === 'pinned') list = list.filter((n) => n.pinned)
    if (typeof query === 'string' && query.trim() !== '') {
      const needle = query.trim().toLowerCase()
      list = list.filter((n) => n.text.toLowerCase().includes(needle))
    }
    if (list.length === 0) return '便签墙是空的（没有匹配的便签）。'
    const shown = list.slice(0, 100)
    const head = `便签墙共 ${list.length} 条${list.length > shown.length ? `（只列前 ${shown.length} 条）` : ''}：`
    return [head, ...shown.map(describeNote)].join('\n')
  }

  const toolOutput = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { content: { type: 'string' } },
      required: ['content'],
    },
    render: (_args, value) => [{ type: 'text', text: String(value?.content ?? '') }],
  }

  /**
   * 手搓的 ToolDefinition（不 import @deepseek-ai/dsh-tools，理由见文件头）。
   * @param {object} spec
   */
  function defineTool(spec) {
    const properties = {}
    const required = []
    for (const [key, param] of Object.entries(spec.parameters || {})) {
      const node = { type: param.type }
      if (param.description) node.description = param.description
      if (Array.isArray(param.enum)) node.enum = param.enum
      if (param.items) node.items = param.items
      properties[key] = node
      if (param.required) required.push(key)
    }
    return {
      name: spec.name,
      description: spec.description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      output: toolOutput,
      presentCall: spec.presentCall,
      async execute(args) {
        const input = args !== null && typeof args === 'object' ? args : {}
        for (const [key, param] of Object.entries(spec.parameters || {})) {
          const value = input[key]
          if (value === undefined || value === null) {
            if (param.required) throw new Error(`缺少必填参数 "${key}"`)
            continue
          }
          if (param.type === 'string' && typeof value !== 'string') throw new Error(`参数 "${key}" 应为字符串`)
          if (param.type === 'boolean' && typeof value !== 'boolean') throw new Error(`参数 "${key}" 应为布尔值`)
          if (param.type === 'string' && Array.isArray(param.enum) && !param.enum.includes(value)) {
            throw new Error(`参数 "${key}" 只能是 ${param.enum.map((v) => JSON.stringify(v)).join(' / ')}`)
          }
        }
        for (const key of Object.keys(input)) {
          if (!(key in (spec.parameters || {}))) throw new Error(`未知参数 "${key}"（可用: ${Object.keys(spec.parameters || {}).join(', ')}）`)
        }
        if (locked) throw new Error(`${lockReason}（先在便签墙面板里解锁）`)
        return { content: String(await spec.run(input)) }
      },
    }
  }

  const tools = [
    defineTool({
      name: 'sticky_wall_list',
      description: '读取便签墙上的便签（含 id、颜色、时间、正文）。用户问「便签墙上有什么」时用它；返回的 id 可传给 sticky_wall_update / sticky_wall_remove。',
      presentCall: (args) => ({ card: 'generic', title: '查看便签墙', kind: 'read', rawInput: args }),
      parameters: {
        filter: { type: 'string', enum: ['all', 'pinned'], description: 'all=全部（默认）；pinned=只看置顶' },
        query: { type: 'string', description: '按正文子串过滤（不区分大小写）' },
      },
      run: ({ filter, query }) => listNotesText(filter || 'all', query),
    }),
    defineTool({
      name: 'sticky_wall_add',
      description: '在便签墙上新建一条便签。用户说「记一下 / 记到便签墙 / 帮我存个便签」时用它；写短一点，便签纸适合一两句话。',
      presentCall: (args) => ({
        card: 'generic',
        title: `贴便签：${oneLine(args?.text, 32)}`,
        kind: 'edit',
        rawInput: args,
      }),
      parameters: {
        text: { type: 'string', required: true, description: '便签正文（支持换行，最多 4000 字）' },
        color: { type: 'string', enum: COLORS, description: '纸色，默认 yellow' },
        pinned: { type: 'boolean', description: '是否置顶（贴在最上层）' },
      },
      run: ({ text, color, pinned }) => {
        const trimmed = String(text ?? '').trim()
        if (trimmed === '') throw new Error('便签正文不能为空')
        const maxZ = notes.reduce((max, n) => Math.max(max, n.z), 0) + 1
        const { saved, full, truncated } = upsertMany([{ text: trimmed, color, pinned, z: maxZ }])
        const note = saved[0]
        if (note === undefined) {
          throw new Error(full
            ? `便签墙已满（${MAX_NOTES} 张），先让用户删几张、或清空到回收站再加`
            : '便签没贴上（请求被丢弃），检查 text 是否为空')
        }
        const warning = truncated
          ? `\n（内容超出上限，已截断：每张 ${MAX_LINES} 行 / 每行 ${MAX_LINE_CHARS} 字 / 合计 ${MAX_TEXT} 字）`
          : ''
        return `已贴到便签墙：[${note.id}] ${COLOR_LABEL[note.color]}${note.pinned ? ' · 置顶' : ''}\n${oneLine(note.text, 120)}${warning}`
      },
    }),
    defineTool({
      name: 'sticky_wall_update',
      description: '修改便签墙上已有便签的正文 / 纸色 / 置顶状态。id 从 sticky_wall_list 的返回里取。',
      presentCall: (args) => ({
        card: 'generic',
        title: `改便签：${args?.id ?? ''}`,
        kind: 'edit',
        rawInput: args,
      }),
      parameters: {
        id: { type: 'string', required: true, description: '便签 id（形如 n-xxxxxx）' },
        text: { type: 'string', description: '新的正文（省略则不改）' },
        color: { type: 'string', enum: COLORS, description: '新的纸色（省略则不改）' },
        pinned: { type: 'boolean', description: '是否置顶（省略则不改）' },
      },
      run: ({ id, text, color, pinned }) => {
        const existing = notes.find((n) => n.id === id)
        if (existing === undefined) throw new Error(`未找到便签 ${id}（先用 sticky_wall_list 看看有哪些 id）`)
        if (existing.trashed === true) throw new Error(`便签 ${id} 在回收站里，先 sticky_wall_restore 再改`)
        const patch = { id }
        if (typeof text === 'string') patch.text = text
        if (typeof color === 'string') patch.color = color
        if (typeof pinned === 'boolean') patch.pinned = pinned
        if (Object.keys(patch).length === 1) throw new Error('没有要改的字段（text / color / pinned 至少给一个）')
        const { saved } = upsertMany([patch])
        return `已更新便签 [${saved[0].id}]：\n${oneLine(saved[0].text, 120)}`
      },
    }),
    defineTool({
      name: 'sticky_wall_remove',
      description: '把便签从墙上拿掉：会移动「回收站」而不是直接销毁，之后可以用 sticky_wall_restore 恢复。',
      presentCall: (args) => ({ card: 'generic', title: `收起便签：${args?.id ?? ''}`, kind: 'delete', rawInput: args }),
      parameters: {
        id: { type: 'string', required: true, description: '便签 id' },
      },
      run: ({ id }) => {
        const note = removeNote(id)
        if (note === null) throw new Error(`未找到便签 ${id}（它可能已经在回收站里）`)
        return `已移到回收站 [${id}]：${oneLine(note.text, 80)}\n（要恢复的话用 sticky_wall_restore，或让用户在右侧抽屉里点「恢复」）`
      },
    }),
    defineTool({
      name: 'sticky_wall_restore',
      description: '把回收站里的一张便签恢复回墙上（恢复后在最上层）。',
      presentCall: (args) => ({ card: 'generic', title: `恢复便签：${args?.id ?? ''}`, kind: 'edit', rawInput: args }),
      parameters: {
        id: { type: 'string', required: true, description: '便签 id' },
      },
      run: ({ id }) => {
        const note = restoreNote(id)
        if (note === null) throw new Error(`回收站里没有 ${id}（可能已经被彻底删掉了）`)
        return `已恢复便签 [${id}]：${oneLine(note.text, 80)}`
      },
    }),
  ]

  ctx.inject(['tools'], (toolCtx) => {
    for (const tool of tools) toolCtx.tools.register(tool)
  })

  console.log(`[dsh-plugin-sticky-wall] 就绪：${storePath}（${notes.length} 条便签）`)
}
