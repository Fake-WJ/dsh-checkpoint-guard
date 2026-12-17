import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import {
  atomicWrite,
  diff,
  hash,
  isGit,
  GitSnapshotAdapter,
  LocalFsSnapshotAdapter,
  pack,
  unpack,
  restoreFiles,
  safePath,
  scan,
  scanAsync,
} from './snapshots.js'
import { GuardRuleChain } from './rules.js'

function clean(value) {
  return String(value ?? '')
    .replace(/[\x00-\x1f|<>]/g, ' ')
    .replace(/(?:\$\{?[a-z_][a-z0-9_]*\}?|%[a-z_][a-z0-9_]*%)/gi, '[变量]')
    .replace(/(https?:\/\/)[^/\s]*@/gi, '$1[已脱敏]@')
    .replace(
      /\b(?:[A-Z_][A-Z0-9_]*\s*=|(?:token|password|secret|api[_-]?key)\s*[:=]\s*|Bearer\s+).*/gi,
      '[已脱敏]',
    )
    .replace(/(?:gh[pousr]_|github_pat_|sk-)[\w-]+/gi, '[已脱敏]')
    .slice(0, 240)
}
const timestamp = () => new Date().toISOString()
const usage = '/cp list | save [label] | diff <id> | restore <id> | export [file.md]'
const show = (d) => d.map(([op, file]) => op + '  ' + clean(file)).join('\n') || '无差异'

export class CheckpointManager {
  constructor(root, session, config = {}, chain = new GuardRuleChain(config.guards)) {
    this.root = fs.realpathSync(root)
    this.chain = chain
    this.limit = config.maxCheckpoints ?? 30
    this.maxBytes = config.maxBytes ?? 128 * 1024 * 1024
    if (![this.limit, this.maxBytes].every((n) => Number.isSafeInteger(n) && n > 0))
      throw new Error('快照上限无效')
    this.auto = config.autoCheckpoint !== false
    if (!['auto', 'local', 'git'].includes(config.storage ?? 'auto'))
      throw new Error('未知存储类型')
    const requested = path.resolve(
      config.dataDir ?? path.join(os.homedir(), '.dsh-checkpoint-guard'),
    )
    if (this.root === path.parse(this.root).root || this.root === os.homedir())
      throw new Error('请指定项目目录')
    const outside = (folder) =>
      /^(\.\.)([\\/]|$)/.test(path.relative(this.root, folder)) ||
      path.isAbsolute(path.relative(this.root, folder))
    if (!outside(requested)) throw new Error('快照目录必须位于项目外')
    fs.mkdirSync(requested, { recursive: true, mode: 0o700 })
    const base = fs.realpathSync(requested)
    if (!outside(base)) throw new Error('快照目录必须位于项目外')
    this.dir = path.join(base, hash(JSON.stringify([this.root, session])))
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.file = path.join(this.dir, 'index.json')
    this.stores = {
      git: new GitSnapshotAdapter(this.dir),
      local: new LocalFsSnapshotAdapter(this.dir),
    }
    this.store = this.stores[config.storage !== 'local' && isGit(this.root) ? 'git' : 'local']
    this.turn = null
    this.read()
  }
  read() {
    this.db = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : { points: [], events: [] }
  }
  flush() {
    try {
      atomicWrite(this.file, Buffer.from(JSON.stringify(this.db)))
    } catch (error) {
      this.read()
      throw error
    }
  }
  record(type, detail) {
    this.db.events.push([timestamp(), type, clean(detail)])
    this.flush()
  }
  capture() {
    return scan(this.root, this.maxBytes)
  }
  save(label = '手动检查点', type = '手动建点', files = this.capture()) {
    const data = pack(files)
    const key = this.store.store(data)
    const point = {
      id: 'cp-' + randomUUID().slice(0, 12),
      label: clean(label),
      at: timestamp(),
      type,
      key,
      digest: hash(data),
      storage: this.store.kind,
      changed: [],
    }
    this.db.points.unshift(point)
    const dropped = this.db.points.splice(this.limit)
    this.record(type, point.id + ' ' + point.label)
    for (const old of dropped) {
      if (this.db.points.some((p) => p.key === old.key)) continue
      const file =
        old.storage === 'git' && /^[a-f0-9]{40}$/.test(old.key)
          ? path.join(this.dir, old.key.slice(0, 2), old.key.slice(2))
          : /^[a-f0-9]{64}$/.test(old.key) && path.join(this.dir, old.key)
      if (file) {
        try {
          fs.unlinkSync(file)
        } catch {}
      }
    }
    return point.id
  }
  load(id) {
    const point = this.db.points.find((p) => p.id === id)
    if (!point) throw new Error('找不到检查点，请先执行 /cp list')
    const data = this.stores[point.storage].load(point.key)
    if (hash(data) !== point.digest) throw new Error('快照内容损坏')
    return unpack(data)
  }
  list() {
    return (
      this.db.points
        .map(({ id, label, at, type, changed }) =>
          [id, at, type, label, changed.length + ' 个变更文件'].join('  '),
        )
        .join('\n') || '暂无检查点'
    )
  }
  diff(id) {
    return show(diff(this.load(id), this.capture()))
  }
  restore(id, writer) {
    const target = this.load(id)
    const before = this.capture()
    const safety = this.save('恢复 ' + id + ' 前', '回滚前安全点', before)
    try {
      restoreFiles(this.root, before, target, writer)
    } catch (e) {
      this.record('回滚失败', id + ' 安全点 ' + safety)
      throw new Error(e.message + '，安全点 ' + safety)
    }
    this.turn = null
    this.record('回滚完成', id + ' 安全点 ' + safety)
    return '已恢复至 ' + id + '，回滚前安全点 ' + safety
  }
  export(file = 'checkpoint-review.md') {
    const rel = safePath(this.root, file)
    if (!/\.md$/i.test(rel)) throw new Error('仅允许导出 .md 文件')
    const decision = this.chain.evaluate(
      this.root,
      { files: new Set(), lines: 0 },
      { paths: [rel], lines: 0 },
    )
    if (decision.kind !== 'allow') throw new Error('请选择允许写入的报告路径')
    const report = [
      '# DSH 人机协作审计报告',
      '',
      '## 当前检查点',
      '',
      ...this.db.points.map(
        (p) =>
          '- ' + p.id + ' · ' + p.at + ' · ' + p.label + ' · ' + p.changed.length + ' 个变更文件',
      ),
      '',
      '## 操作记录',
      '',
      '| 时间（UTC） | 事件 | 详情 |',
      '| --- | --- | --- |',
      ...this.db.events.map((row) => '| ' + row.map(clean).join(' | ') + ' |'),
      '',
    ].join('\n')
    fs.writeFileSync(path.join(this.root, rel), report, { flag: 'wx', mode: 0o600 })
    return '已导出 ' + rel
  }
  command(input) {
    const [op, ...args] = input.trim().split(/\s+/)
    const arg = args.join(' ') || undefined
    switch (op) {
      case 'list':
        return this.list()
      case 'save':
        return '已保存 ' + this.save(arg)
      case 'diff':
        return this.diff(arg)
      case 'restore':
        return this.restore(arg)
      case 'export':
        return this.export(arg)
      case '':
      case 'help':
        return usage
      default:
        throw new Error(usage)
    }
  }
  async authorize(turn, change, approve, label) {
    if (this.turn?.id !== turn) {
      const baseline = this.auto ? await scanAsync(this.root, this.maxBytes) : null
      const checkpoint = this.auto ? this.save(label || '轮次 ' + turn, '自动建点', baseline) : null
      this.turn = { id: turn, checkpoint, files: new Set(), lines: 0, baseline }
    }
    const decision = this.chain.evaluate(this.root, this.turn, change)
    if (decision.kind === 'block') {
      this.record('门禁拦截', decision.rule + ' ' + decision.reason)
      return decision
    }
    if (decision.kind === 'ask') {
      // Do not persist the raw shell command, content, environment or model prompt.
      const detail = decision.rule + ' ' + (decision.paths.join(', ') || 'Shell')
      this.record('等待确认', detail)
      const choice = await approve?.(decision)
      const granted = choice === 'allowed-once'
      this.record(granted ? '人工放行' : choice === 'rejected' ? '人工拒绝' : '未获批准', detail)
      if (!granted) return { ...decision, kind: 'block', reason: '未获人工批准' }
    }
    this.turn.files = decision.files
    this.turn.lines = decision.lines
    return { ...decision, kind: 'allow' }
  }
  async finish() {
    const id = this.turn?.checkpoint
    const point = this.db.points.find((p) => p.id === id)
    if (!point) return
    const baseline = this.turn.baseline
    const current = await scanAsync(this.root, this.maxBytes, baseline)
    point.changed = diff(baseline, current)
    this.flush()
  }
}
