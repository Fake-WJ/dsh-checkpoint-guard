import { Context } from '@deepseek-ai/cordis'
import Tools from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import Commands from '@deepseek-ai/dsh-commands'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import * as plugin from '../src/index.js'

export function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cp-test-'))
  const root = path.join(dir, 'svg')
  fs.mkdirSync(root)
  return {
    root,
    dataDir: path.join(dir, 'store'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}

// Real Cordis, DSH registry, dispatch pipeline and command service.
// The agent, project location, tool bodies and decisions are deterministic fixtures.
export async function runtime(config = {}, request) {
  const projectDir = project()
  const { root, dataDir } = projectDir
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools() {} })
  ctx.provide('workingDirectory', { ensure: async () => root })
  if (request) ctx.provide('approval', { request })
  await ctx.plugin(Tools)
  ctx.tools.setRoot(new NativeToolRegistry())
  await ctx.plugin(Commands)
  const agent = { id: 'svg-demo', session: { append: () => ({}) } }
  const signal = new AbortController().signal
  let seq = 0
  for (const name of ['write', 'bash'])
    ctx.tools.register({
      name,
      description: 'fixture',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute(args) {
        if (name === 'write') {
          const dest = path.join(root, args.file_path)
          fs.mkdirSync(path.dirname(dest), { recursive: true })
          fs.writeFileSync(dest, args.content)
        }
        return 'ok'
      },
    })
  const mount = ctx.plugin(plugin, { dataDir, ...config })
  await mount
  return {
    ...projectDir,
    agent,
    ctx,
    mount,
    turn: (turn) =>
      ctx.waterfall('agent/pre-step', { agent, turn }, async () => ({ kind: 'allow' })),
    async call(name, args = {}) {
      const calls = [
        { type: 'tool-call', id: 'call-' + ++seq, name, arguments: JSON.stringify(args) },
      ]
      const batch = await ctx.tools.execute({ calls, agent, signal })
      return batch.results[0].result
    },
    async command(line) {
      const reply = await ctx.commands.execute(agent, line, [], signal)
      if (reply?.result.kind !== 'success') throw new Error(reply?.result.text ?? '命令不可用')
      return reply.result.text
    },
    async close() {
      await ctx.fiber.dispose()
      projectDir.cleanup()
    },
  }
}
