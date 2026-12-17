import fs from 'node:fs'
import { CheckpointManager } from './core.js'
import { GuardRuleChain, mutation } from './rules.js'

export const name = 'dsh-checkpoint-guard'
export const inject = ['tools', 'commands', 'workingDirectory']

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  const chain = new GuardRuleChain(config.guards)
  const managers = new Map()
  const turns = new WeakMap()
  const tickets = new Map()
  const active = new Map()
  const pending = new Map()
  const finishing = new Map()

  ctx.provide('checkpointGuard', {
    registerRule: (rule) => chain.register(rule),
  })
  async function manager(agent, signal) {
    if (!agent?.id) throw new Error('缺少本地会话')
    const root = fs.realpathSync(await ctx.workingDirectory.ensure(agent, signal))
    const key = JSON.stringify([agent.id, root])
    if (!managers.has(key)) managers.set(key, new CheckpointManager(root, agent.id, config, chain))
    return managers.get(key)
  }
  ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
    turns.set(agent, turn)
    return next()
  })
  ctx.on('agent/disposed', ({ agent }) => {
    for (const key of managers.keys()) if (JSON.parse(key)[0] === agent.id) managers.delete(key)
  })

  ctx.commands.register({
    name: 'cp',
    description: '管理工作区检查点，查看差异或导出协作记录',
    recordInput: false,
    input: { hint: 'list | save [label] | diff <id> | restore <id> | export [file.md]' },
    async handler({ agent, rawInput, signal }) {
      try {
        const m = await manager(agent, signal)
        await finishing.get(m.root)
        if (active.has(m.root) || pending.has(m.root))
          throw new Error('工作区有工具正在执行，请稍后重试')
        return { kind: 'success', text: m.command(rawInput) }
      } catch (e) {
        return { kind: 'error', text: e.message }
      }
    },
  })

  for (const [tool, description, run] of [
    [
      'inspect_guard_rules',
      '查看当前受保护路径、命令规则与单轮变更阈值',
      () => JSON.stringify(chain.config),
    ],
    [
      'list_checkpoints',
      '只读查询当前会话的检查点',
      async (exec) => {
        const m = await manager(exec.agent, exec.signal)
        await finishing.get(m.root)
        return m.list()
      },
    ],
  ]) {
    ctx.tools.register({
      name: tool,
      description,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute(_, exec) {
        return run(exec)
      },
    })
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const change = mutation(exec.name, exec.arguments ?? {})
    if (!change) return next()
    if (exec.host) return { kind: 'deny', reason: '远程执行目标不支持本地快照' }
    try {
      const m = await manager(exec.agent, exec.signal)
      const turn = turns.get(exec.agent) ?? exec.rootCallId ?? exec.callId
      const approve = (decision) =>
        ctx.get('approval')?.request({
          agent: exec.agent,
          toolName: exec.name,
          callId: exec.callId,
          signal: exec.signal,
          reason: [decision.reason, ...decision.paths].join(' '),
        })
      // Serialize reservations, not dispatch: DSH may prepare a whole batch first.
      const previous = pending.get(m.root) ?? finishing.get(m.root) ?? Promise.resolve()
      const job = previous
        .catch(() => {})
        .then(async () => {
          exec.signal.throwIfAborted()
          await finishing.get(m.root)
          const running = active.get(m.root)
          if (running && (running.manager !== m || running.turn !== turn))
            throw new Error('工作区正被另一轮修改')
          const decision = await m.authorize(
            turn,
            change,
            approve,
            '轮次 ' + turn + ' · ' + exec.name,
          )
          if (decision.kind === 'allow') {
            tickets.set(exec.token, m)
            active.set(m.root, { manager: m, turn, count: (active.get(m.root)?.count ?? 0) + 1 })
          }
          return decision
        })
      pending.set(m.root, job)
      let decision
      try {
        decision = await job
      } finally {
        if (pending.get(m.root) === job) pending.delete(m.root)
      }
      if (decision.kind === 'block')
        return { kind: 'deny', reason: decision.rule + '：' + decision.reason }
    } catch (e) {
      return { kind: 'deny', reason: 'CheckpointGuard：' + e.message }
    }
    return next()
  })

  // A higher-priority waterfall listener cannot silently skip this policy.
  ctx.tools.guard((exec) => {
    if (!tickets.has(exec.token) && mutation(exec.name, exec.arguments ?? {}))
      return '缺少工作区门禁授权'
  })
  ctx.on('tools/result', (exec) => {
    const m = tickets.get(exec.token)
    if (!m) return
    tickets.delete(exec.token)
    const running = active.get(m.root)
    if (--running.count === 0) {
      active.delete(m.root)
      const job = m
        .finish()
        .catch((error) => ctx.logger.warn('检查点变更清单更新失败：' + error.message))
      finishing.set(m.root, job)
      job.finally(() => {
        if (finishing.get(m.root) === job) finishing.delete(m.root)
      })
    }
  })
}
