import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const BASE_DIR = process.env.EASYREMOTE_HOME || path.join(os.homedir(), '.easyremote')
const RESUME_DIR = path.join(BASE_DIR, 'resume')

/**
 * Mirrors UURemote FileTransferDirectoryReader + FileTransferReceiveOperation + FileTransferResumeStore:
 * supports chunked resumable transfers (SHA-256 verified) plus fast directory listing.
 */
export class FileTransferEngine {
  constructor() {
    this.activeTransfers = new Map()
  }

  resolveSafePath(relPath = '') {
    const home = os.homedir()
    if (!relPath || relPath === '/' || relPath === '~') return home
    if (relPath.startsWith('~/')) return path.join(home, relPath.slice(2))
    if (path.isAbsolute(relPath)) return path.normalize(relPath)
    return path.normalize(path.join(home, relPath))
  }

  async listDirectory(dirPath = '') {
    const target = this.resolveSafePath(dirPath)
    const entries = await fsp.readdir(target, { withFileTypes: true })
    const items = []
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const full = path.join(target, ent.name)
      try {
        const st = await fsp.stat(full)
        items.push({
          id: full,
          name: ent.name,
          isDir: ent.isDirectory(),
          sizeBytes: ent.isDirectory() ? 0 : st.size,
          modifiedAt: st.mtime.toISOString().slice(0, 16).replace('T', ' '),
        })
      } catch {
        // skip unreadable entries
      }
    }
    items.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
    return { path: target, home: os.homedir(), items: items.slice(0, 200), truncated: items.length > 200, total: items.length }
  }

  assertNotProtectedRoot(targetPath) {
    const resolved = path.resolve(targetPath)
    const homeResolved = path.resolve(os.homedir())
    const rootParsed = path.parse(resolved).root
    const protectedSet = new Set([
      rootParsed,
      homeResolved,
      '/System',
      '/usr',
      '/bin',
      '/sbin',
      '/etc',
      '/Library',
      '/Applications',
      'C:\\Windows',
      'C:\\Program Files',
    ])
    if (protectedSet.has(resolved)) {
      throw new Error(`禁止修改或删除受保护的系统/根目录: ${resolved}`)
    }
    return resolved
  }

  sanitizeRelSubdir(relSubdir = '') {
    const parts = String(relSubdir || '')
      .split(/[\\/]+/)
      .map((s) => s.trim())
      .filter((s) => s && s !== '.' && s !== '..')
    return parts
  }

  async listRecursive(dirPath, maxEntries = 2000) {
    const root = this.resolveSafePath(dirPath)
    const st = await fsp.stat(root)
    if (!st.isDirectory()) {
      return {
        ok: true,
        root,
        rootName: path.basename(root),
        files: [{ relPath: '', fullPath: root, name: path.basename(root), sizeBytes: st.size }],
        emptyDirs: [],
        truncated: false,
      }
    }

    const files = []
    const emptyDirs = []
    let truncated = false

    const walk = async (absDir, relPrefix) => {
      if (files.length + emptyDirs.length >= maxEntries) {
        truncated = true
        return
      }
      const entries = await fsp.readdir(absDir, { withFileTypes: true })
      const visible = entries.filter((e) => !e.name.startsWith('.'))
      if (visible.length === 0 && relPrefix) {
        emptyDirs.push(relPrefix)
        return
      }
      for (const ent of visible) {
        if (files.length + emptyDirs.length >= maxEntries) {
          truncated = true
          return
        }
        const full = path.join(absDir, ent.name)
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
        try {
          const itemStat = await fsp.stat(full)
          if (itemStat.isDirectory()) {
            await walk(full, rel)
          } else if (itemStat.isFile()) {
            files.push({
              relPath: rel,
              relSubdir: relPrefix,
              name: ent.name,
              fullPath: full,
              sizeBytes: itemStat.size,
            })
          }
        } catch {
          // skip unreadable item
        }
      }
    }

    await walk(root, '')
    return {
      ok: true,
      root,
      rootName: path.basename(root),
      files,
      emptyDirs,
      truncated,
    }
  }

  async removePath(targetPath) {
    const target = this.assertNotProtectedRoot(this.resolveSafePath(targetPath))
    await fsp.stat(target)
    await fsp.rm(target, { recursive: true, force: false })
    return { ok: true, path: target }
  }

  async renamePath(targetPath, newName) {
    const target = this.assertNotProtectedRoot(this.resolveSafePath(targetPath))
    const cleanName = String(newName || '').trim()
    if (!cleanName || cleanName === '.' || cleanName === '..' || /[\\/]/.test(cleanName)) {
      throw new Error('无效的目标名称，不能包含路径分隔符或特殊目录名')
    }
    const dest = path.join(path.dirname(target), cleanName)
    if (dest === target) {
      return { ok: true, oldPath: target, newPath: dest, name: cleanName }
    }
    if (fs.existsSync(dest)) {
      throw new Error(`目标名称已存在: ${cleanName}`)
    }
    await fsp.rename(target, dest)
    return { ok: true, oldPath: target, newPath: dest, name: cleanName }
  }

  async makeDirectory(parentDir, name) {
    const base = this.resolveSafePath(parentDir)
    const dest = path.join(base, path.basename(name))
    await fsp.mkdir(dest, { recursive: true })
    return { ok: true, path: dest }
  }

  async readFileBase64(filePath, offset = 0, length = 30 * 1024 * 1024) {
    const target = this.resolveSafePath(filePath)
    const st = await fsp.stat(target)
    if (offset === 0 && length >= st.size && st.size > 30 * 1024 * 1024) {
      throw new Error('单次读取上限 30 MB，请使用分块断点续传模式')
    }
    const fh = await fsp.open(target, 'r')
    try {
      const readLen = Math.min(length, Math.max(0, st.size - offset))
      const buf = Buffer.alloc(readLen)
      await fh.read(buf, 0, readLen, offset)
      return {
        ok: true,
        name: path.basename(target),
        sizeBytes: st.size,
        offset,
        eof: offset + readLen >= st.size,
        base64: buf.toString('base64'),
      }
    } finally {
      await fh.close()
    }
  }

  async writeFileBase64(targetDir, fileName, base64) {
    const base = this.resolveSafePath(targetDir || '~/Downloads/EasyRemote')
    await fsp.mkdir(base, { recursive: true })
    const dest = path.join(base, path.basename(fileName))
    const buf = Buffer.from(base64, 'base64')
    await fsp.writeFile(dest, buf)
    return { ok: true, path: dest, sizeBytes: buf.length }
  }

  resolveConflictDest(destPath, conflict = 'rename') {
    if (!fs.existsSync(destPath) || conflict === 'overwrite') return { destPath, skip: false }
    if (conflict === 'skip') return { destPath, skip: true }
    const dir = path.dirname(destPath)
    const ext = path.extname(destPath)
    const stem = path.basename(destPath, ext)
    for (let i = 1; i <= 999; i++) {
      const candidate = path.join(dir, `${stem} (${i})${ext}`)
      if (!fs.existsSync(candidate)) return { destPath: candidate, skip: false }
    }
    return { destPath: path.join(dir, `${stem}_${Date.now()}${ext}`), skip: false }
  }

  async initTransfer({
    transferId,
    targetDir = '~/Downloads/EasyRemote',
    relSubdir = '',
    fileName,
    totalBytes = 0,
    sha256 = '',
    conflict = 'overwrite',
  }) {
    const id = transferId || `tx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const base = this.resolveSafePath(targetDir)
    const subdirParts = this.sanitizeRelSubdir(relSubdir)
    const effectiveBase = subdirParts.length > 0 ? path.join(base, ...subdirParts) : base
    await fsp.mkdir(effectiveBase, { recursive: true })
    await fsp.mkdir(RESUME_DIR, { recursive: true })

    const rawDest = path.join(effectiveBase, path.basename(fileName))
    const { destPath, skip } = this.resolveConflictDest(rawDest, conflict)
    if (skip) {
      return { ok: true, transferId: id, skipped: true, destPath, offset: totalBytes }
    }

    const partPath = `${destPath}.erpart`
    let existingOffset = 0
    if (fs.existsSync(partPath)) {
      const st = await fsp.stat(partPath)
      existingOffset = st.size
    } else {
      await fsp.writeFile(partPath, Buffer.alloc(0))
    }

    const record = {
      transferId: id,
      fileName: path.basename(fileName),
      relSubdir: subdirParts.join('/'),
      destPath,
      partPath,
      totalBytes: Number(totalBytes) || 0,
      receivedBytes: existingOffset,
      expectedSha256: sha256 || '',
      updatedAt: Date.now(),
    }
    this.activeTransfers.set(id, record)
    await fsp.writeFile(path.join(RESUME_DIR, `${id}.json`), JSON.stringify(record, null, 2))
    return { ok: true, transferId: id, destPath, partPath, offset: existingOffset, skipped: false }
  }

  async writeChunk({ transferId, offset = 0, base64 }) {
    let record = this.activeTransfers.get(transferId)
    if (!record) {
      const metaPath = path.join(RESUME_DIR, `${transferId}.json`)
      if (fs.existsSync(metaPath)) {
        record = JSON.parse(await fsp.readFile(metaPath, 'utf8'))
        this.activeTransfers.set(transferId, record)
      }
    }
    if (!record) {
      throw new Error(`未找到传输任务: ${transferId}`)
    }
    const buf = Buffer.from(base64, 'base64')
    const fh = await fsp.open(record.partPath, 'r+')
    try {
      await fh.write(buf, 0, buf.length, Number(offset))
    } finally {
      await fh.close()
    }
    record.receivedBytes = Math.max(record.receivedBytes, Number(offset) + buf.length)
    record.updatedAt = Date.now()
    return { ok: true, transferId, receivedBytes: record.receivedBytes }
  }

  async completeTransfer({ transferId, expectedSha256 = '' }) {
    const record = this.activeTransfers.get(transferId)
    if (!record) {
      throw new Error(`未找到传输任务: ${transferId}`)
    }
    const shaTarget = expectedSha256 || record.expectedSha256
    const data = await fsp.readFile(record.partPath)
    const actualSha256 = crypto.createHash('sha256').update(data).digest('hex')
    if (shaTarget && actualSha256.toLowerCase() !== shaTarget.toLowerCase()) {
      throw new Error(`SHA-256 校验失败: expected=${shaTarget}, actual=${actualSha256}`)
    }
    await fsp.rename(record.partPath, record.destPath)
    this.activeTransfers.delete(transferId)
    const metaPath = path.join(RESUME_DIR, `${transferId}.json`)
    if (fs.existsSync(metaPath)) {
      await fsp.unlink(metaPath).catch(() => {})
    }
    return {
      ok: true,
      transferId,
      path: record.destPath,
      sizeBytes: data.length,
      sha256: actualSha256,
    }
  }
}
