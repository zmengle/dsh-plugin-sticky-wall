/**
 * 便签墙 · 存储层（1.9.0）
 *
 * 只做文件这件事：路径推导、v1/v2 信封、校验和、原子写 + fsync、快照轮转、配置文件。
 * 「便签长什么样」仍归 index.js 的行模型管 —— 这一层不 import 任何 DSH 包，也不认识便签字段。
 *
 * 为什么单拆一层：
 *   - 1.10 的加密 vault 会复用同一套「读信封 / 写信封 / 快照」流程，只换 codec；
 *   - 存储的故障路径（坏文件、断电、磁盘满、外部删除）能用假 ctx 单独测，不必起宿主。
 */

import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'

/** 信封标识与版本：v2 起才有 format/checksum；v1 只有 `{version:1, notes}`。 */
export const ENVELOPE_FORMAT = 'dsh-sticky-wall'
export const ENVELOPE_VERSION = 2

/** 快照保留：每日 7 份，破坏性操作前 5 份。 */
const KEEP_DAILY = 7
const KEEP_EVENT = 5

const CONFIG_VERSION = 1

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

const asText = (value, fallback = '') => (typeof value === 'string' ? value : fallback)

const pad = (n) => String(n).padStart(2, '0')

/** 文件名里用的时间戳：20261122-171230（不用冒号，Windows 不接受）。 */
function stampOf(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

const dayOf = (date = new Date()) => `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`

/**
 * 把插件配置里的 `storePath` 解析成绝对路径。
 * 支持：绝对路径 / `~/...` / 相对 `$DSH_HOME` 的路径；空值回落到默认的 `sticky-wall.json`。
 */
export function resolveStorePath(raw, home, fallback) {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback
  let value = raw.trim()
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    value = join(homedir(), value.slice(1).replace(/^[\\/]+/, ''))
  }
  if (!isAbsolute(value)) value = join(home, value)
  return value
}

/**
 * 从一个存储路径推导全部旁挂文件。不搬家：明文仍用用户给的路径，vault/config/备份都在旁边。
 * `notes.json` → `notes.vault.json` / `notes.config.json` / `notes-backups/`
 */
export function derivePaths(storePath) {
  const lower = storePath.toLowerCase().endsWith('.json') ? storePath.slice(0, -5) : storePath
  return {
    plain: storePath,
    vault: `${lower}.vault.json`,
    config: `${lower}.config.json`,
    backupDir: `${lower}-backups`,
    stem: basename(lower),
  }
}

/** 配置默认值：只放非敏感信息；密钥永远不进这里。 */
export function defaultConfig() {
  return {
    version: CONFIG_VERSION,
    active: 'plain',
    deviceId: '',
    lastDailyAt: 0,
    /** 是否把口令记进 DSH 凭据（默认关；凭据文件本身是明文，要提示用户）。 */
    rememberPassphrase: false,
    sync: {
      enabled: false,
      backend: 'git',
      remote: '',
      userName: 'cnb',
      branch: 'main',
      intervalMinutes: 0,
      syncOnStart: false,
      lastSyncAt: 0,
      lastError: '',
      lastCommit: '',
    },
  }
}

/** 只保留知道的字段，坏值回落到默认，避免手改配置把插件带崩。 */
function normalizeConfig(raw) {
  const base = defaultConfig()
  if (raw === null || typeof raw !== 'object') return base
  const sync = raw.sync !== null && typeof raw.sync === 'object' ? raw.sync : {}
  return {
    version: CONFIG_VERSION,
    active: raw.active === 'vault' ? 'vault' : 'plain',
    deviceId: /^dev-[0-9a-f]{8}$/.test(asText(raw.deviceId)) ? raw.deviceId : '',
    lastDailyAt: typeof raw.lastDailyAt === 'number' && Number.isFinite(raw.lastDailyAt) ? raw.lastDailyAt : 0,
    rememberPassphrase: raw.rememberPassphrase === true,
    sync: {
      enabled: sync.enabled === true,
      backend: asText(sync.backend, 'git') === 'git' ? 'git' : 'git',
      remote: asText(sync.remote).slice(0, 500),
      userName: /^[A-Za-z0-9._-]{1,60}$/.test(asText(sync.userName)) ? sync.userName : 'cnb',
      branch: /^[A-Za-z0-9._\/-]{1,100}$/.test(asText(sync.branch)) ? sync.branch : 'main',
      intervalMinutes: typeof sync.intervalMinutes === 'number' && [0, 5, 15, 30, 60].includes(sync.intervalMinutes)
        ? sync.intervalMinutes
        : 0,
      syncOnStart: sync.syncOnStart === true,
      lastSyncAt: typeof sync.lastSyncAt === 'number' ? sync.lastSyncAt : 0,
      lastError: asText(sync.lastError).slice(0, 300),
      lastCommit: asText(sync.lastCommit).slice(0, 64),
    },
  }
}

/** 写一个文件：先写临时文件、fsync、再 rename；POSIX 上顺手把权限收到 0600。 */
function atomicWrite(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeFileSync(fd, content, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600) } catch { /* 权限收不紧不该影响保存 */ }
  }
  fsyncDir(dirname(file))
}

/** 目录 fsync：断电后 rename 才算真的落盘；Windows 不支持对目录 fsync，跳过。 */
function fsyncDir(dir) {
  if (process.platform === 'win32') return
  let fd = -1
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch {
    /* 有些文件系统不支持目录 fsync，算了 */
  } finally {
    if (fd !== -1) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/**
 * 存储实例。
 * @param {{ storePath: string, log?: Console, now?: () => number }} options
 */
export function createStorage({ storePath, log = console, now = () => Date.now() }) {
  const paths = derivePaths(storePath)
  let config = loadConfig()
  /** 上一次写盘的内容（带模式，避免明文/密文互相骗过「没变就跳过」）。 */
  let lastWritten = { mode: '', payload: '' }
  let writeChain = Promise.resolve()

  // -------------------------------------------------------------------------
  // 配置
  // -------------------------------------------------------------------------

  function loadConfig() {
    try {
      return normalizeConfig(JSON.parse(readFileSync(paths.config, 'utf8')))
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        log.error?.('[dsh-plugin-sticky-wall] 配置文件读取失败，使用默认值：', error?.message || String(error))
      }
      return defaultConfig()
    }
  }

  function saveConfig() {
    try {
      atomicWrite(paths.config, `${JSON.stringify(config, null, 2)}\n`)
    } catch (error) {
      log.error?.('[dsh-plugin-sticky-wall] 配置写入失败：', error?.message || String(error))
    }
  }

  /** 设备 id：同步时一台设备一个文件；第一次用到时生成并落盘。 */
  function deviceId() {
    if (config.deviceId === '') {
      config.deviceId = `dev-${randomBytes(4).toString('hex')}`
      saveConfig()
    }
    return config.deviceId
  }

  function getConfig() {
    return normalizeConfig(config)
  }

  function patchConfig(patch) {
    if (patch === null || typeof patch !== 'object') return getConfig()
    config = normalizeConfig({ ...config, ...patch, sync: { ...config.sync, ...(patch.sync ?? {}) } })
    saveConfig()
    return getConfig()
  }

  // -------------------------------------------------------------------------
  // 读
  // -------------------------------------------------------------------------

  /** 当前生效路径（1.10 起可能是 vault）。 */
  function activePath() {
    return config.active === 'vault' ? paths.vault : paths.plain
  }

  /**
   * 读一个信封。返回 `{ notes, version, savedAt, encrypted? }`。
   * 坏文件由调用方决定是否备份：这里只抛带 code 的错误。
   */
  function readEnvelope(file) {
    const raw = readFileSync(file, 'utf8')
    let data
    try {
      data = JSON.parse(raw)
    } catch (error) {
      throw Object.assign(new Error(`JSON 解析失败：${error?.message || String(error)}`), { code: 'EBADJSON' })
    }
    if (data !== null && typeof data === 'object' && data.encrypted === true) {
      // 加密文件交给 1.10 的 vault codec；这一层不尝试解密
      return { encrypted: true, envelope: data, notes: [], version: ENVELOPE_VERSION }
    }
    const notes = Array.isArray(data?.notes) ? data.notes : (Array.isArray(data) ? data : null)
    if (notes === null) {
      throw Object.assign(new Error('文件里找不到 notes 数组'), { code: 'EBADSHAPE' })
    }
    const version = Number(data?.version) >= 2 ? 2 : 1
    if (version >= 2 && typeof data.checksum === 'string' && data.checksum !== '') {
      const actual = `sha256:${sha256(JSON.stringify(notes))}`
      if (actual !== data.checksum) {
        throw Object.assign(new Error('校验和不匹配（文件可能被改过或写了一半）'), { code: 'ECHECKSUM' })
      }
    }
    return {
      notes,
      version,
      savedAt: typeof data?.savedAt === 'string' ? data.savedAt : 0,
      envelope: data,
    }
  }

  /**
   * 加载当前生效的数据。
   * @returns {{ mode: string, notes: Array, missing?: boolean, needsUpgrade?: boolean,
   *            encrypted?: boolean, corruptBackup?: string, fallbackFrom?: string }}
   */
  function load() {
    const mode = config.active === 'vault' ? 'vault' : 'plain'
    const file = mode === 'vault' ? paths.vault : paths.plain

    if (!existsSync(file)) {
      const otherMode = mode === 'vault' ? 'plain' : 'vault'
      const otherFile = otherMode === 'vault' ? paths.vault : paths.plain
      if (existsSync(otherFile)) {
        // 选中的文件没了、另一个还在：回退并记住，别让用户以为数据丢了
        config.active = otherMode
        saveConfig()
        const result = readWithQuarantine(otherFile, otherMode)
        return { ...result, fallbackFrom: mode }
      }
      return { mode, notes: [], missing: true }
    }

    return readWithQuarantine(file, mode)
  }

  /** 读失败时把原文件改名备份（不删、不覆盖），然后按空数据返回。 */
  function readWithQuarantine(file, mode) {
    try {
      const result = readEnvelope(file)
      return { mode, ...result, needsUpgrade: result.version < ENVELOPE_VERSION }
    } catch (error) {
      const backup = `${file}.corrupt-${now()}`
      try {
        renameSync(file, backup)
        log.error?.(`[dsh-plugin-sticky-wall] ${file} 读取失败，已备份为 ${backup}：`, error?.message || String(error))
      } catch (renameError) {
        log.error?.('[dsh-plugin-sticky-wall] 读取失败且备份失败：', error?.message || String(error), '|', renameError?.message || String(renameError))
      }
      return { mode, notes: [], corruptBackup: backup }
    }
  }

  // -------------------------------------------------------------------------
  // 写
  // -------------------------------------------------------------------------

  function serialize(notes) {
    const body = JSON.stringify(notes)
    return `${JSON.stringify({
      format: ENVELOPE_FORMAT,
      version: ENVELOPE_VERSION,
      savedAt: new Date(now()).toISOString(),
      checksum: `sha256:${sha256(body)}`,
      notes,
    }, null, 2)}\n`
  }

  /**
   * 保存明文数据（只在 active=plain 或显式 mode=plain 时用；绝不把明文写进 vault）。
   * @param {Array} notes 已收敛的便签数组
   * @param {{ mode?: 'plain' }} [options]
   * @returns {Promise<void>}
   */
  function save(notes, options = {}) {
    const targetMode = options.mode === 'plain' ? 'plain' : (config.active === 'vault' ? 'vault' : 'plain')
    if (targetMode === 'vault') {
      // 加密模式下必须走 saveEnvelope：这一层没有密钥，也不能把明文写进 vault 路径
      log.error?.('[dsh-plugin-sticky-wall] 拒绝把明文写进加密文件（请用 saveEnvelope）')
      return writeChain
    }
    return writePayload('plain', serialize(notes), false)
  }

  /**
   * 保存一个已经构造好的信封（加密模式用）。写完可顺手把 active 切过去。
   * @param {object} envelope
   * @param {{ mode?: 'plain'|'vault', activate?: boolean }} [options]
   */
  function saveEnvelope(envelope, options = {}) {
    const mode = options.mode === 'plain' ? 'plain' : 'vault'
    const payload = `${JSON.stringify(envelope, null, 2)}\n`
    return writePayload(mode, payload, options.activate === true)
  }

  /** 所有写盘的唯一入口：跳过相同内容（文件存在时）、每日快照、原子写、失败记账。 */
  function writePayload(mode, payload, activate) {
    const target = mode === 'vault' ? paths.vault : paths.plain
    if (lastWritten.mode === mode && lastWritten.payload === payload && existsSync(target)) {
      if (activate) setActive(mode)
      return writeChain
    }
    lastWritten = { mode, payload }

    writeChain = writeChain
      .then(() => {
        mkdirSync(dirname(target), { recursive: true })
        maybeDailySnapshot(target)
        atomicWrite(target, payload)
        if (activate) setActive(mode)
      })
      .catch((error) => {
        lastWritten = { mode: '', payload: '' }
        log.error?.('[dsh-plugin-sticky-wall] 持久化失败：', error?.message || String(error))
      })
    return writeChain
  }

  /** 切换当前生效文件（只改配置，不动数据）。 */
  function setActive(mode) {
    const next = mode === 'vault' ? 'vault' : 'plain'
    if (config.active === next) return
    config.active = next
    saveConfig()
  }

  /** 文件信息（大小/时间/是否存在），给设置面板展示「保留哪个」。 */
  function fileInfo(mode) {
    const file = mode === 'vault' ? paths.vault : paths.plain
    try {
      const st = statSync(file)
      return { path: file, exists: true, bytes: st.size, mtime: st.mtimeMs }
    } catch {
      return { path: file, exists: false, bytes: 0, mtime: 0 }
    }
  }

  /** 删除某一侧文件（用户明确选择后调用；不存在就当成功）。 */
  function deleteFile(mode) {
    const file = mode === 'vault' ? paths.vault : paths.plain
    try {
      unlinkSync(file)
      return true
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
  }

  /** 每天第一次写之前，把当时那份存成 daily 快照。 */
  function maybeDailySnapshot(target) {
    if (!existsSync(target)) return
    if (dayOf(new Date(config.lastDailyAt || 0)) === dayOf(new Date(now()))) return
    try {
      snapshotFile(target, 'daily')
    } catch (error) {
      log.error?.('[dsh-plugin-sticky-wall] 每日快照失败：', error?.message || String(error))
    }
    config.lastDailyAt = now()
    saveConfig()
  }

  /**
   * 手动快照：切换模式、导入覆盖、清空回收站前调用。
   * @param {string} reason 文件名里的短标签（只留 [a-z0-9-]）
   * @returns {string} 快照路径（没文件时为空串）
   */
  function snapshot(reason = 'manual') {
    const target = activePath()
    if (!existsSync(target)) return ''
    try {
      return snapshotFile(target, reason)
    } catch (error) {
      log.error?.('[dsh-plugin-sticky-wall] 快照失败：', error?.message || String(error))
      return ''
    }
  }

  function snapshotFile(file, reason) {
    mkdirSync(paths.backupDir, { recursive: true })
    const safeReason = String(reason).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24) || 'snap'
    const dest = join(paths.backupDir, `${paths.stem}-${stampOf(new Date(now()))}.${safeReason}.json`)
    copyFileSync(file, dest)
    pruneBackups()
    return dest
  }

  /**
   * 只删自己命名模式的文件：每日快照留 7 份，其余（事件快照）留 5 份。
   * 不碰目录里的其它东西 —— 用户可能把备份目录指到共享位置。
   */
  function pruneBackups() {
    let entries = []
    try {
      entries = readdirSync(paths.backupDir)
        .filter((name) => name.startsWith(`${paths.stem}-`) && name.endsWith('.json'))
        .map((name) => {
          const file = join(paths.backupDir, name)
          let mtime = 0
          try { mtime = statSync(file).mtimeMs } catch { /* 刚被别人删了 */ }
          return { file, name, mtime, daily: name.includes('.daily.') }
        })
        .sort((a, b) => b.mtime - a.mtime)
    } catch {
      return
    }
    const daily = entries.filter((item) => item.daily)
    const events = entries.filter((item) => !item.daily)
    for (const item of [...daily.slice(KEEP_DAILY), ...events.slice(KEEP_EVENT)]) {
      try { unlinkSync(item.file) } catch { /* 删不掉就留着，下次再说 */ }
    }
  }

  /** 直接读某一侧文件的信封（不切 active、不做回退）；给加密启用后的「读回校验」用。 */
  function readEnvelopeFile(mode) {
    const file = mode === 'vault' ? paths.vault : paths.plain
    return readEnvelope(file)
  }

  /** 给 HTTP 快照用的元信息。 */
  function stats() {
    let bytes = 0
    try { bytes = statSync(activePath()).size } catch { /* 还没落盘 */ }
    return {
      path: activePath(),
      plainPath: paths.plain,
      vaultPath: paths.vault,
      configPath: paths.config,
      backupDir: paths.backupDir,
      mode: config.active,
      bytes,
      deviceId: deviceId(),
      rememberPassphrase: config.rememberPassphrase === true,
      files: { plain: fileInfo('plain'), vault: fileInfo('vault') },
    }
  }

  return {
    paths,
    deviceId,
    getConfig,
    patchConfig,
    load,
    save,
    saveEnvelope,
    setActive,
    readEnvelopeFile,
    fileInfo,
    deleteFile,
    snapshot,
    stats,
    /** 最近一次写盘的 promise（HTTP 回包前 await 它）。 */
    flush: () => writeChain,
  }
}
