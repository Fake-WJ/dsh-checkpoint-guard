import path from 'node:path'
import { safePath } from './snapshots.js'

const shell =
  /^(bash|pwsh|powershell|shell|terminal|bash_persistent|pwsh_persistent|execute_command|run_command|exec_command)$/
const editor =
  /^(write|edit|create|remove|delete|unlink|rename|move|copy|append|replace|multi_edit|str_replace_editor)(?:_file)?$/
const count = (text) => (text ? String(text).split(/\r?\n/).length : 0)

export function mutation(name, args = {}) {
  if (shell.test(name))
    return { paths: [], command: String(args.command ?? args.cmd ?? args.input ?? ''), lines: 0 }
  if (name === 'apply_patch') {
    const patch = String(args.input ?? args.patch ?? '')
    const paths = [
      ...patch.matchAll(/^\s*\*\*\* (?:Add File|Delete File|Update File|Move to):[ \t]*(.+)$/gm),
    ].map((m) => m[1].trim())
    return { paths, lines: patch.split('\n').filter((l) => /^[+-]/.test(l)).length }
  }
  if (!editor.test(name) || (name === 'str_replace_editor' && args.command === 'view')) return
  const keys = [
    'file_path',
    'filePath',
    'path',
    'source',
    'destination',
    'from',
    'to',
    'src',
    'dest',
    'old_path',
    'new_path',
    'oldPath',
    'newPath',
    'target',
    'source_path',
    'destination_path',
    'sourcePath',
    'destinationPath',
  ]
  const paths = keys.map((k) => args[k]).filter((v) => typeof v === 'string')
  let lines = [
    'content',
    'file_text',
    'new_string',
    'old_string',
    'old_str',
    'new_str',
    'insert_text',
    'text',
  ].reduce((n, k) => n + count(args[k]), 0)
  if (Array.isArray(args.edits))
    for (const edit of args.edits) {
      lines += count(edit.old_string) + count(edit.new_string)
      if (typeof edit.file_path === 'string') paths.push(edit.file_path)
    }
  return { paths, lines }
}

const match = (file, pattern) => {
  const [name, glob] = [file, pattern].map((s) =>
    s.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase(),
  )
  return path.matchesGlob(name, glob) || glob.startsWith(name + '/') || glob === name
}
const block = (rule, reason) => ({ kind: 'block', rule, reason })
const ask = (rule, reason) => ({ kind: 'ask', rule, reason })

export class GuardRuleChain {
  constructor(options = {}) {
    this.config = {
      protectedPaths: ['src/model/**', 'src/application/**', 'src/commands/**'],
      maxFilesPerTurn: 8,
      maxLinesPerTurn: null,
      confirmCommands: ['rm -rf', 'git reset --hard', 'git push --force'],
      blockCommands: [],
      ...options,
    }
    for (const key of ['protectedPaths', 'confirmCommands', 'blockCommands']) {
      if (
        !Array.isArray(this.config[key]) ||
        this.config[key].some((s) => typeof s !== 'string' || !s.trim())
      )
        throw new Error('配置错误 ' + key)
    }
    for (const n of [this.config.maxFilesPerTurn, this.config.maxLinesPerTurn]) {
      if (n != null && (!Number.isSafeInteger(n) || n < 0)) throw new Error('变更阈值无效')
    }
    this.rules = new Set()
  }
  register(rule) {
    if (typeof rule !== 'function') throw new TypeError('规则必须为同步函数')
    this.rules.add(rule)
    return () => this.rules.delete(rule)
  }
  evaluate(root, state, change) {
    const cfg = this.config
    let paths
    try {
      paths = [...new Set(change.paths.map((f) => safePath(root, f)))]
    } catch (e) {
      return block('ProtectedPathRule', e.message)
    }
    if (change.command == null && !paths.length)
      return block('ProtectedPathRule', '未识别写入目标，请使用明确路径')
    for (const file of paths) {
      const glob = cfg.protectedPaths.find((g) => match(file, g))
      if (glob)
        return block(
          'ProtectedPathRule',
          file + ' 命中 ' + glob + '，请改用 src/plugins/ 下的扩展点',
        )
    }
    const command = change.command?.toLowerCase().replace(/\s+/g, ' ') ?? ''
    const hit = (patterns) => patterns.find((p) => command.includes(p.toLowerCase()))
    const denied = hit(cfg.blockCommands)
    if (denied) return block('CommandSafetyRule', '禁止执行 ' + denied)
    const confirm = hit(cfg.confirmCommands)
    const files = new Set([...state.files, ...paths])
    const lines = state.lines + change.lines
    const requests = []
    if (confirm) requests.push(ask('CommandSafetyRule', '命令命中 ' + confirm))
    if (
      cfg.maxFilesPerTurn != null &&
      files.size > cfg.maxFilesPerTurn &&
      files.size > state.files.size
    )
      requests.push(
        ask('ChangeBudgetRule', '本轮文件数 ' + files.size + ' 超过 ' + cfg.maxFilesPerTurn),
      )
    if (cfg.maxLinesPerTurn != null && lines > cfg.maxLinesPerTurn && change.lines)
      requests.push(
        ask('ChangeBudgetRule', '本轮预计变更行数 ' + lines + ' 超过 ' + cfg.maxLinesPerTurn),
      )
    for (const rule of this.rules) {
      const result = rule({ paths: [...paths], command, lines, fileCount: files.size })
      if (result == null || result.kind === 'allow') continue
      if (result.kind === 'block') return result
      if (result.kind !== 'ask') throw new Error('扩展规则未返回有效的门禁决定')
      requests.push(result)
    }
    return {
      paths,
      files,
      lines,
      kind: requests.length ? 'ask' : 'allow',
      rule: requests.map((r) => r.rule).join(', '),
      reason: requests.map((r) => r.reason).join('；'),
    }
  }
}
