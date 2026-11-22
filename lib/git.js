/**
 * 便签墙 · git 同步执行层（1.11.0）
 *
 * 只做「调用本机 git」这件事：探测、clone/fetch/reset、读写 devices/、commit、push。
 * 合并语义在 index.js（LWW + 冲突副本）；密钥/解密也在 index.js。
 *
 * 约束：
 *   - 不经 shell（spawn 参数数组），路径/分支名不会变成命令注入；
 *   - 每次调用都带隔离配置（autocrlf=false、固定的 user.name/email、不签名、不弹凭据提示）；
 *   - 令牌只拼进「这一次」的 URL，不写进 .git/config；
 *   - 任何错误都把令牌从文本里抹掉再抛给 UI。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULT_TIMEOUT = 30000
const CLONE_TIMEOUT = 120000
const MAX_OUTPUT = 4 * 1024 * 1024

const CONFIG_FLAGS = [
  '-c', 'core.autocrlf=false',
  '-c', 'user.name=dsh-sticky-wall',
  '-c', 'user.email=sticky-wall@dsh.local',
  '-c', 'commit.gpgsign=false',
  '-c', 'credential.helper=',
]

const fail = (code, message) => Object.assign(new Error(message), { code })

/** 令牌只用于拼 URL；错误文本里出现就抹掉。 */
function scrub(text, token) {
  let out = String(text ?? '')
  if (typeof token === 'string' && token !== '') out = out.split(token).join('***')
  return out
}

/**
 * 把 https 远端拼上用户名/令牌；file:// 路径、SSH 地址原样返回（靠用户自己的凭据）。
 * CNB 的用户名固定是 `cnb`，密码填访问令牌。
 */
export function authUrl(remote, userName, token) {
  if (typeof token !== 'string' || token === '') return remote
  let url
  try {
    url = new URL(remote)
  } catch {
    return remote
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return remote
  if (userName !== '') url.username = userName
  url.password = token
  return url.toString()
}

/** git 命令执行器。resolve 总是带 code/stdout/stderr；spawn 失败带 spawnError。 */
export function createGit({ log = console } = {}) {
  /** undefined=还没探测；null=不可用；字符串=版本号。 */
  let versionState
  let detecting = null

  function run(args, { cwd, timeout = DEFAULT_TIMEOUT } = {}) {
    return new Promise((resolve) => {
      let child
      try {
        child = spawn('git', [...CONFIG_FLAGS, ...args], {
          cwd,
          windowsHide: true,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            // 没有 askpass 时 git 会直接失败，而不是在后台等用户输入
            GIT_ASKPASS: 'echo',
            LC_ALL: 'C',
          },
        })
      } catch (error) {
        resolve({ code: -1, stdout: '', stderr: '', spawnError: error })
        return
      }
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        finish({ code: -1, stdout, stderr: stderr + `\ngit 超时（>${timeout}ms）`, timedOut: true })
      }, timeout)
      child.stdout?.on('data', (chunk) => {
        if (stdout.length < MAX_OUTPUT) stdout += String(chunk)
      })
      child.stderr?.on('data', (chunk) => {
        if (stderr.length < MAX_OUTPUT) stderr += String(chunk)
      })
      child.on('error', (error) => finish({ code: -1, stdout, stderr, spawnError: error }))
      child.on('close', (code) => finish({ code, stdout, stderr }))
    })
  }

  /** @returns {Promise<string|null>} 版本号；没装 git 返回 null。 */
  async function version() {
    if (versionState !== undefined) return versionState
    if (detecting === null) {
      detecting = run(['--version'], { timeout: 6000 }).then((result) => {
        if (result.spawnError || result.code !== 0) {
          versionState = null
          return null
        }
        versionState = result.stdout.trim()
        return versionState
      })
    }
    return detecting
  }

  function mapError(result, action, extra = {}) {
    const token = extra.token ?? ''
    const text = scrub((result.stderr || result.stdout || '').trim(), token)
    if (result.spawnError?.code === 'ENOENT') {
      return fail('E_GIT_MISSING', '未找到 git 命令：请先安装 Git（或在 PATH 里加上 git）')
    }
    if (result.timedOut) {
      return fail('E_GIT_TIMEOUT', `git ${action} 超时：检查网络/代理，或稍后重试`)
    }
    if (/could not read Username|Authentication failed|invalid username or password|HTTP 40[13]|terminal prompts disabled/i.test(text)) {
      return fail('E_GIT_AUTH', 'Git 鉴权失败：检查仓库地址、用户名、访问令牌；CNB 的用户名固定是 cnb，令牌要有 repo-code:rw 权限')
    }
    if (/non-fast-forward|\[rejected\]|fetch first|Updates were rejected/i.test(text)) {
      return fail('E_GIT_PUSH_REJECTED', '远端有新提交，push 被拒绝（会自动重试一次）')
    }
    if (/Repository not found|repository .* does not exist|not found/i.test(text)) {
      return fail('E_GIT_NOT_FOUND', '仓库不存在或当前令牌没有权限')
    }
    return fail('E_GIT_FAILED', `git ${action} 失败：${text.slice(-300) || '（无输出）'}`)
  }

  /** 连通性自检：`ls-remote --heads`；空仓库返回 empty:true。 */
  async function test({ remote, userName, token }) {
    if (typeof remote !== 'string' || remote.trim() === '') throw fail('E_GIT_REMOTE', '请先填写仓库地址')
    const url = authUrl(remote.trim(), userName, token)
    const result = await run(['ls-remote', '--heads', url], { timeout: 15000 })
    if (result.code !== 0) throw mapError(result, 'ls-remote', { token })
    const lines = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    return {
      ok: true,
      empty: lines.length === 0,
      branches: lines.map((line) => line.split('\t')[1]?.replace('refs/heads/', '')).filter(Boolean),
    }
  }

  async function setRemote(repoDir, remote) {
    let result = await run(['remote', 'set-url', 'origin', remote], { cwd: repoDir })
    if (result.code !== 0) result = await run(['remote', 'add', 'origin', remote], { cwd: repoDir })
    if (result.code !== 0) throw mapError(result, 'remote')
  }

  /** 没有仓库就 clone；已存在就只把 origin 拨到无令牌地址（令牌不落 .git/config）。 */
  async function ensureRepo({ repoDir, remote, userName, token }) {
    if (existsSync(join(repoDir, '.git'))) {
      await setRemote(repoDir, remote)
      return { cloned: false }
    }
    if (existsSync(repoDir)) {
      // clone 失败过一次可能留下空目录：空的就让 clone 继续用；有东西就报错，绝不递归删
      const empty = readdirSync(repoDir).length === 0
      if (!empty) {
        throw fail('E_GIT_DIR', `同步目录已存在但不是 git 仓库：${repoDir}（请手动移走）`)
      }
    }
    const url = authUrl(remote, userName, token)
    const result = await run(['clone', '--quiet', url, repoDir], { timeout: CLONE_TIMEOUT })
    if (result.code !== 0) throw mapError(result, 'clone', { token })
    await setRemote(repoDir, remote)
    return { cloned: true }
  }

  /** fetch 远端分支 + reset --hard；空仓库返回 empty:true。 */
  async function fetchReset({ repoDir, remote, userName, token, branch }) {
    const url = authUrl(remote, userName, token)
    const fetch = await run(['fetch', '--quiet', url, `refs/heads/${branch}`], { cwd: repoDir, timeout: 60000 })
    if (fetch.code !== 0) {
      const text = fetch.stderr || fetch.stdout || ''
      if (/couldn't find remote ref|could not find remote ref|no such remote ref|not our ref/i.test(text)) {
        return { empty: true }
      }
      throw mapError(fetch, 'fetch', { token })
    }
    const reset = await run(['reset', '--hard', 'FETCH_HEAD'], { cwd: repoDir })
    if (reset.code !== 0) throw mapError(reset, 'reset', { token })
    return { empty: false }
  }

  /** 读 devices/*.json；不存在就是空数组。 */
  function readDevices(repoDir) {
    const dir = join(repoDir, 'devices')
    if (!existsSync(dir)) return []
    const files = readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    const devices = []
    for (const name of files) {
      try {
        devices.push({ name, deviceId: name.replace(/\.json$/, ''), text: readFileSync(join(dir, name), 'utf8') })
      } catch (error) {
        log.error?.('[dsh-plugin-sticky-wall] 读取远端设备文件失败：', name, error?.message || String(error))
      }
    }
    return devices
  }

  function writeDevice(repoDir, deviceId, envelope) {
    const dir = join(repoDir, 'devices')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${deviceId}.json`), `${JSON.stringify(envelope, null, 2)}\n`, 'utf8')
    return join(dir, `${deviceId}.json`)
  }

  async function hasChanges(repoDir) {
    const result = await run(['status', '--porcelain', '--', 'devices'], { cwd: repoDir })
    if (result.code !== 0) throw mapError(result, 'status')
    return result.stdout.trim() !== ''
  }

  async function commit(repoDir, message) {
    const add = await run(['add', '--', 'devices'], { cwd: repoDir })
    if (add.code !== 0) throw mapError(add, 'add')
    const result = await run(['commit', '--no-verify', '-m', message], { cwd: repoDir })
    if (result.code !== 0) {
      if (/nothing to commit|no changes added/i.test(result.stdout + result.stderr)) return { committed: false }
      throw mapError(result, 'commit')
    }
    return { committed: true }
  }

  async function push({ repoDir, remote, userName, token, branch }) {
    const url = authUrl(remote, userName, token)
    const result = await run(['push', '--quiet', url, `HEAD:refs/heads/${branch}`], { cwd: repoDir, timeout: 60000 })
    if (result.code !== 0) throw mapError(result, 'push', { token })
  }

  async function head(repoDir) {
    const result = await run(['rev-parse', 'HEAD'], { cwd: repoDir })
    return result.code === 0 ? result.stdout.trim() : ''
  }

  return { version, test, ensureRepo, fetchReset, readDevices, writeDevice, hasChanges, commit, push, head, run }
}
