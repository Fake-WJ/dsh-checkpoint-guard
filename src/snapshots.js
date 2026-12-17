import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { deflateSync, inflateSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'

export const hash = (data) => createHash('sha256').update(data).digest('hex')
export const ignored = new Set(['.git', 'node_modules', '.dsh-checkpoint-guard'])
const check = (ok, message) => {
  if (!ok) throw new Error(message)
}

export function safePath(root, filename) {
  check(typeof filename === 'string' && filename.trim(), '缺少文件路径')
  const full = path.resolve(root, filename.replaceAll('\\', '/'))
  const rel = path.relative(root, full).split(path.sep).join('/')
  check(
    rel && !path.isAbsolute(rel) && !/^\.\.(\/|$)|[:\r\n\0\\]/.test(rel),
    '路径超出工作区或非法',
  )
  let current = root
  for (const part of rel.split('/')) {
    check(!ignored.has(part.toLowerCase()) && !/[ .]$/.test(part), '不支持此路径')
    current = path.join(current, part)
    const stat = fs.lstatSync(current, { throwIfNoEntry: false })
    check(!stat?.isSymbolicLink(), '不跟随符号链接或目录联接')
    check(!stat?.isFile() || stat.nlink === 1, '不支持硬链接文件')
  }
  return rel
}

export function atomicWrite(file, bytes, mode = 0o600) {
  const tmp = path.join(path.dirname(file), '.cp-' + randomUUID())
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode })
    if (process.platform !== 'win32') fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

function manifest(root, limit) {
  const files = []
  let size = 0
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ignored.has(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(file)
        continue
      }
      if (!entry.isFile()) continue
      const key = path.relative(root, file).split(path.sep).join('/')
      const stat = fs.lstatSync(file)
      check(
        stat.isFile() && stat.nlink === 1 && !/[:\r\n\\]|[ .]($|\/)/.test(key),
        '无法安全保存文件 ' + key,
      )
      size += stat.size
      check(size <= limit, '快照超出 maxBytes 限制，操作已停止')
      files.push({
        file,
        key,
        mode: stat.mode & 0o777,
        size: stat.size,
        stamp: [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/'),
      })
    }
  }
  visit(root)
  return files
}

export function scan(root, limit = 128 * 1024 * 1024) {
  return new Map(
    manifest(root, limit).map(({ file, key, mode }) => {
      const bytes = fs.readFileSync(file)
      return [key, { bytes, mode, digest: hash(bytes) }]
    }),
  )
}

// Bound concurrent opens and reuse unchanged buffers only while recording a turn.
export async function scanAsync(root, limit, cache = new Map()) {
  const entries = manifest(root, limit)
  const output = new Array(entries.length)
  let index = 0
  async function worker() {
    while (index < entries.length) {
      const i = index++
      const { file, key, mode, stamp, size } = entries[i]
      const old = cache.get(key)
      if (old?.stamp === stamp) {
        output[i] = [key, old]
        continue
      }
      const bytes = await new Promise((resolve, reject) =>
        fs.readFile(file, (error, data) => (error ? reject(error) : resolve(data))),
      )
      check(bytes.length === size, '建点过程中文件发生变化，请重试')
      output[i] = [key, { bytes, mode, stamp, digest: hash(bytes) }]
    }
  }
  await Promise.all(Array.from({ length: Math.min(96, entries.length) }, worker))
  return new Map(output)
}

export function diff(before, after) {
  const result = []
  for (const [file, old] of before) {
    const now = after.get(file)
    if (!now) result.push(['删除', file])
    else if (old.digest !== now.digest || now.mode !== old.mode) result.push(['修改', file])
  }
  for (const file of after.keys()) if (!before.has(file)) result.push(['新增', file])
  return result
}

// Preflight both manifests. Restore the original files on any failed step.
export function restoreFiles(root, before, target, write = atomicWrite) {
  const changes = diff(before, target)
  for (const [, file] of changes) {
    check(safePath(root, file) === file, '快照路径无效')
    const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })
    check(!stat || stat.isFile(), '目标不是普通文件，已停止恢复')
  }
  const undo = []
  const created = []
  try {
    for (const [, file] of changes) {
      const dest = path.join(root, file)
      const entry = target.get(file)
      const old = before.get(file)
      if (entry) {
        const missing = []
        for (let dir = path.dirname(dest); !fs.existsSync(dir); dir = path.dirname(dir))
          missing.push(dir)
        for (const dir of missing.reverse()) {
          fs.mkdirSync(dir)
          created.push(dir)
        }
        write(dest, entry.bytes, entry.mode)
      } else fs.unlinkSync(dest)
      undo.push(() => (old ? atomicWrite(dest, old.bytes, old.mode) : fs.unlinkSync(dest)))
    }
    if (diff(target, scan(root, Infinity)).length) throw new Error('恢复后文件校验失败')
  } catch (error) {
    const failures = []
    for (const revert of undo.reverse()) {
      try {
        revert()
      } catch (e) {
        failures.push(e.message)
      }
    }
    for (const dir of created.reverse()) {
      try {
        fs.rmdirSync(dir)
      } catch {}
    }
    if (failures.length)
      throw new Error('补偿恢复失败，请保留安全点并检查文件：' + failures.join(', '))
    throw new Error('恢复失败，已撤销本次写入：' + error.message)
  }
}

export function isGit(root) {
  try {
    return (
      execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() === 'true'
    )
  } catch {
    return false
  }
}

// Keep snapshots separate from the user's worktree, refs, index and Git object database.
export class LocalFsSnapshotAdapter {
  constructor(dir) {
    this.dir = dir
    this.kind = 'local'
  }
  store(bytes) {
    const id = hash(bytes)
    const dest = path.join(this.dir, id)
    if (!fs.existsSync(dest)) atomicWrite(dest, deflateSync(bytes, { level: 1 }))
    return id
  }
  load(id) {
    check(/^[a-f0-9]{64}$/.test(id), '快照 ID 无效')
    const bytes = inflateSync(fs.readFileSync(path.join(this.dir, id)))
    check(hash(bytes) === id, '快照校验失败')
    return bytes
  }
}

// Git loose blob format in a private object directory, no git add or commit.
export class GitSnapshotAdapter extends LocalFsSnapshotAdapter {
  constructor(dir) {
    super(dir)
    this.kind = 'git'
  }
  store(bytes) {
    const blob = Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes])
    const id = createHash('sha1').update(blob).digest('hex')
    const dir = path.join(this.dir, id.slice(0, 2))
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const dest = path.join(dir, id.slice(2))
    if (!fs.existsSync(dest)) atomicWrite(dest, deflateSync(blob, { level: 1 }))
    return id
  }
  load(id) {
    check(/^[a-f0-9]{40}$/.test(id), 'Git 对象编号无效')
    const blob = inflateSync(fs.readFileSync(path.join(this.dir, id.slice(0, 2), id.slice(2))))
    check(createHash('sha1').update(blob).digest('hex') === id, 'Git 快照校验失败')
    return blob.subarray(blob.indexOf(0) + 1)
  }
}

export function pack(files) {
  return Buffer.from(
    JSON.stringify(
      [...files].map(([name, item]) => [name, item.mode, item.bytes.toString('base64')]),
    ),
  )
}
export function unpack(bytes) {
  return new Map(
    JSON.parse(bytes.toString()).map(([name, mode, data]) => {
      const bytes = Buffer.from(data, 'base64')
      return [name, { bytes, mode, digest: hash(bytes) }]
    }),
  )
}
