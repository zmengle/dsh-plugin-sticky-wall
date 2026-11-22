/**
 * 便签墙 · 多设备合并（1.11.0）
 *
 * 纯函数：不碰文件、不碰网络，方便单测。规则（和方案 v2 一致）：
 *   - 按 id 对齐，`updatedAt` 大者胜；
 *   - 双方都在上次同步之后改过、内容又不同 → 保留胜者，败者另存一张 `[冲突副本]`（不静默丢）；
 *   - 时间戳相同但内容不同 → 也出冲突副本；
 *   - 回收站墓碑参与 LWW，超过 30 天的在合并后清掉；
 *   - 冲突副本的 id 是确定性的，重复同步不会越生越多。
 */

import { createHash } from 'node:crypto'

const TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000

const clone = (note) => ({
  ...note,
  lines: Array.isArray(note.lines) ? note.lines.map((line) => ({ ...line })) : note.lines,
})

/** 判断「内容是否真的不同」时要看哪些字段。 */
function contentKey(note) {
  return JSON.stringify({
    text: typeof note?.text === 'string' ? note.text : '',
    lines: Array.isArray(note?.lines) ? note.lines.map((line) => [line.kind, line.text, line.done === true]) : null,
    color: note?.color ?? '',
    pinned: note?.pinned === true,
    trashed: note?.trashed === true,
  })
}

function conflictId(sourceId, loser, fromDevice) {
  return 'n-conf-' + createHash('sha1')
    .update(`${sourceId}|${Number(loser.updatedAt) || 0}|${contentKey(loser)}|${fromDevice}`)
    .digest('hex')
    .slice(0, 8)
}

/**
 * @param {Array<object>} local 本机便签
 * @param {Array<{ deviceId: string, notes: Array<object> }>} remoteSets 远端各设备解出来的便签
 * @param {{ lastSyncAt?: number, now?: number, deviceId?: string }} [options]
 * @returns {{ notes: Array<object>, added: number, updated: number, conflicts: number }}
 */
export function mergeNotes(local, remoteSets, options = {}) {
  const now = Number(options.now) || Date.now()
  const lastSyncAt = Number(options.lastSyncAt) || 0
  const byId = new Map()
  for (const note of Array.isArray(local) ? local : []) {
    if (note !== null && typeof note === 'object' && typeof note.id === 'string') byId.set(note.id, clone(note))
  }
  let maxZ = 0
  for (const note of byId.values()) maxZ = Math.max(maxZ, Number(note.z) || 0)

  let added = 0
  let updated = 0
  let conflicts = 0

  for (const set of Array.isArray(remoteSets) ? remoteSets : []) {
    const fromDevice = typeof set?.deviceId === 'string' ? set.deviceId : ''
    for (const raw of Array.isArray(set?.notes) ? set.notes : []) {
      if (raw === null || typeof raw !== 'object' || typeof raw.id !== 'string') continue
      const incoming = clone(raw)
      const mine = byId.get(incoming.id)
      if (mine === undefined) {
        byId.set(incoming.id, incoming)
        maxZ = Math.max(maxZ, Number(incoming.z) || 0)
        added += 1
        continue
      }

      const a = Number(mine.updatedAt) || 0
      const b = Number(incoming.updatedAt) || 0
      const differing = contentKey(mine) !== contentKey(incoming)
      if (!differing) continue

      let winner
      let loser
      if (b > a) {
        winner = incoming
        loser = mine
      } else {
        winner = mine
        loser = incoming
      }

      // 双方都在上次同步之后动过 → 败者留副本；时间戳相同也算（快钟设备不能单方面赢）。
      // 首次同步（lastSyncAt=0）没有共同基线，按 LWW 处理，不给每张不同的纸都生副本。
      const bothChanged = (lastSyncAt > 0 && a > lastSyncAt && b > lastSyncAt) || a === b
      if (bothChanged && loser.conflictOf === undefined) {
        const id = conflictId(incoming.id, loser, fromDevice)
        if (!byId.has(id)) {
          const prefixLine = { id: `l-${id.slice(-8)}`, kind: 'text', text: '[冲突副本]', done: false }
          const lines = Array.isArray(loser.lines) && loser.lines.length > 0
            ? [prefixLine, ...loser.lines.map((line) => ({ ...line, id: `l-${id.slice(-6)}-${line.id}` }))]
            : [{ ...prefixLine, text: `[冲突副本] ${typeof loser.text === 'string' ? loser.text : ''}` }]
          byId.set(id, {
            ...loser,
            id,
            lines,
            text: lines.map((line) => line.text).join('\n').slice(0, 4000),
            color: 'rose',
            pinned: false,
            trashed: false,
            deletedAt: null,
            z: ++maxZ,
            conflictOf: incoming.id,
            conflictFrom: fromDevice,
            createdAt: now,
            updatedAt: now,
          })
          conflicts += 1
        }
      }

      byId.set(winner.id, winner)
      if (winner === incoming) updated += 1
    }
  }

  // 过期墓碑：合并后清掉（远端如果还留着旧的，下次合并会被 LWW 挡住，不会复活已删内容）
  const kept = []
  for (const note of byId.values()) {
    if (note.trashed === true && now - (Number(note.deletedAt) || 0) > TRASH_TTL_MS) continue
    kept.push(note)
  }
  return { notes: kept, added, updated, conflicts }
}
