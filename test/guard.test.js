import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { runtime, project } from '../examples/runtime.js'
import { CheckpointManager } from '../src/core.js'
import { GuardRuleChain, mutation } from '../src/rules.js'
import { atomicWrite } from '../src/snapshots.js'

function temp(t) {
  const p = project()
  t.after(p.cleanup)
  const file = (name) => path.join(p.root, name)
  return { ...p, file, m: new CheckpointManager(p.root, 'test', p) }
}
async function setup(t, ...args) {
  const app = await runtime(...args)
  t.after(() => app.close())
  await app.turn(1)
  return {
    ...app,
    write: (file_path, content = 'new') => app.call('write', { file_path, content }),
  }
}

test('DSH: protected write denied, retry permitted, one checkpoint per turn, restore and undo', async (t) => {
  const a = await setup(t)
  assert.match((await a.call('inspect_guard_rules')).value, /protectedPaths/)
  assert.match((await a.call('list_checkpoints')).value, /暂无/)
  const result = await a.write('src/model/a')
  assert.match(result.error.message, /ProtectedPathRule.*src\/plugins/)
  assert.ok(!fs.existsSync(path.join(a.root, 'src/model/a')))
  for (const name of ['a', 'b']) assert.ok(!(await a.write(name, 'old')).isError)
  assert.equal((await a.command('/cp list')).split('\n').length, 1)
  await a.turn(2)
  for (const name of ['a', 'b']) await a.write(name)
  const list = await a.command('/cp list')
  assert.equal(list.split('\n').length, 2)
  const id = list.split(' ')[0]
  assert.match(await a.command('/cp diff ' + id), /修改  a\n修改  b/)
  const safety = (await a.command('/cp restore ' + id)).split(' ').at(-1)
  assert.equal(await a.command('/cp diff ' + id), '无差异')
  assert.equal(fs.readFileSync(path.join(a.root, 'b'), 'utf8'), 'old')
  await a.command('/cp restore ' + safety)
  assert.equal(fs.readFileSync(path.join(a.root, 'a'), 'utf8'), 'new')
})

test('DSH: file budget asks once per extra path; reject, approve and export', async (t) => {
  const replies = ['rejected', 'allowed-once']
  const a = await setup(t, { guards: { maxFilesPerTurn: 1 } }, async () => replies.shift())
  await a.write('first')
  await a.write('first')
  assert.ok((await a.write('second')).isError)
  assert.ok(!fs.existsSync(path.join(a.root, 'second')))
  assert.ok(!(await a.write('second')).isError)
  assert.equal(replies.length, 0)
  await a.command('/cp save stable')
  await a.command('/cp export review.md')
  const report = fs.readFileSync(path.join(a.root, 'review.md'), 'utf8')
  for (const part of ['人工拒绝', '人工放行', 'ChangeBudgetRule', 'stable'])
    assert.ok(report.includes(part))
})

test('DSH: no approval channel fails closed; audit omits command payload and credentials', async (t) => {
  const a = await setup(t)
  assert.ok((await a.call('bash', { command: 'git reset --hard SECRET=private-marker' })).isError)
  await a.command('/cp save API_KEY=private-marker')
  await a.command('/cp export')
  const report = fs.readFileSync(path.join(a.root, 'checkpoint-review.md'), 'utf8')
  assert.doesNotMatch(report, /private-marker/)
  assert.match(report, /未获批准/)
})

test('DSH: custom guard registration, disposal and plugin unload', async (t) => {
  const a = await setup(t)
  const off = a.ctx.checkpointGuard.registerRule(() => ({
    kind: 'block',
    rule: 'extra',
    reason: 'review',
  }))
  assert.match((await a.write('a')).error.message, /extra/)
  off()
  assert.ok(!(await a.write('a')).isError)
  await a.mount.dispose()
  assert.equal(a.ctx.commands.list(a.agent).length, 0)
  assert.equal(a.ctx.tools.get('list_checkpoints'), undefined)
  assert.ok(!(await a.write('src/model/a')).isError)
})

test('DSH: disabled plugin makes no registrations', async (t) => {
  const a = await setup(t, { enabled: false })
  assert.equal(a.ctx.commands.list(a.agent).length, 0)
  assert.equal(a.ctx.tools.get('inspect_guard_rules'), undefined)
  assert.ok(!(await a.write('src/model/a')).isError)
})

test('rename, deletion, patch moves, path escapes, glob and line budgets', (t) => {
  const { root } = temp(t)
  const rules = new GuardRuleChain({ maxLinesPerTurn: 1, blockCommands: ['rm -rf'] })
  const evaluate = (name, args) =>
    rules.evaluate(root, { files: new Set(), lines: 0 }, mutation(name, args))
  for (const [name, args] of [
    ['rename', { from: 'safe', to: 'src/model/b' }],
    ['delete', { path: 'src/application/test' }],
    ['edit', { file_path: 'src\\plugins\\..\\commands\\x' }],
    ['write', { file_path: '../out' }],
    ['delete', { path: 'src' }],
    ['write', { file_path: '.git/config' }],
    ['apply_patch', { input: '*** Update File: safe\n*** Move to: src/model/private\n' }],
    ['str_replace_editor', { path: 'src/model/x', command: 'insert' }],
    ['pwsh', { command: 'rm -rf temp' }],
  ])
    assert.equal(evaluate(name, args).kind, 'block', name)
  assert.equal(mutation('str_replace_editor', { command: 'view' }), undefined)
  assert.equal(evaluate('bash', { command: 'git push --force' }).kind, 'ask')
  assert.equal(evaluate('write', { file_path: 'safe', content: 'a\nb' }).kind, 'ask')
  assert.equal(evaluate('apply_patch', { input: '*** Add File: a\n+1\n+2' }).kind, 'ask')
})

test('non-Git binary roundtrip, added/deleted files, persistent and separate sessions', (t) => {
  const { root, file, m, dataDir } = temp(t)
  assert.equal(m.store.kind, 'local')
  const bytes = Buffer.from([0, 255, 13, 10])
  fs.writeFileSync(file('binary'), bytes)
  const id = m.save('original')
  fs.unlinkSync(file('binary'))
  fs.writeFileSync(file('extra'), 'later')
  const reopened = new CheckpointManager(root, 'test', { dataDir })
  reopened.restore(id)
  assert.deepEqual(fs.readFileSync(file('binary')), bytes)
  assert.ok(!fs.existsSync(file('extra')))
  assert.throws(() => new CheckpointManager(root, 'other', { dataDir }).restore(id), /找不到/)
})

test('failure on second write compensates first and preserves recovery point', (t) => {
  const { file, m } = temp(t)
  for (const name of ['a', 'b']) fs.writeFileSync(file(name), 'old')
  const id = m.save()
  for (const name of ['a', 'b']) fs.writeFileSync(file(name), 'new')
  let n = 0
  assert.throws(
    () =>
      m.restore(id, (...args) => {
        if (++n === 2) throw new Error('injected failure')
        atomicWrite(...args)
      }),
    /injected failure/,
  )
  assert.equal(n, 2)
  for (const name of ['a', 'b']) assert.equal(fs.readFileSync(file(name), 'utf8'), 'new')
  assert.equal(m.diff(m.db.points[0].id), '无差异')
})

test('Git adapter keeps branch, status and staged content unchanged', (t) => {
  const { root, dataDir, file } = temp(t)
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true })
  git('init', '-q')
  fs.writeFileSync(file('tracked'), 'base')
  git('add', 'tracked')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'base',
  )
  fs.writeFileSync(file('tracked'), 'staged')
  git('add', 'tracked')
  fs.writeFileSync(file('tracked'), 'working')
  const state = () => [
    git('rev-parse', 'HEAD'),
    git('status', '--porcelain'),
    git('show', ':tracked'),
  ]
  const baseline = state()
  const m = new CheckpointManager(root, 'test', { dataDir })
  assert.equal(m.store.kind, 'git')
  const id = m.save()
  fs.writeFileSync(file('tracked'), 'changed')
  m.restore(id)
  assert.deepEqual(state(), baseline)
  assert.equal(fs.readFileSync(file('tracked'), 'utf8'), 'working')
})

test('unsafe report paths, overwrites and linked directories are refused', (t) => {
  const { file, m, dataDir } = temp(t)
  fs.writeFileSync(file('review.md'), 'existing')
  for (const name of ['review.md', '../report.md', 'src/model/log.md', 'index.js'])
    assert.throws(() => m.export(name))
  fs.symlinkSync(dataDir, file('external'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => m.export('external/report.md'))
  assert.equal(fs.readFileSync(file('review.md'), 'utf8'), 'existing')
})

test('snapshot retention, invalid target and corrupt archive fail without changing data', (t) => {
  const { file, m } = temp(t)
  m.limit = 2
  const id = m.save()
  m.save()
  m.save()
  assert.equal(m.db.points.length, 2)
  fs.writeFileSync(file('a'), 'survives')
  assert.throws(() => m.restore(id), /找不到/)
  fs.writeFileSync(path.join(m.dir, m.db.points[0].key), 'corrupt')
  assert.throws(() => m.restore(m.db.points[0].id))
  assert.equal(fs.readFileSync(file('a'), 'utf8'), 'survives')
})

test('DSH: concurrent requests share one checkpoint and reserve a single file budget', async (t) => {
  const a = await setup(t, { guards: { maxFilesPerTurn: 1 } })
  const results = await Promise.all([a.write('first'), a.write('second')])
  assert.equal(results.filter((r) => r.isError).length, 1)
  assert.equal((await a.command('/cp list')).split('\n').length, 1)
  assert.equal(fs.readdirSync(a.root).length, 1)
})

test('DSH: snapshot size limit denies tool before dispatch', async (t) => {
  const a = await setup(t, { maxBytes: 1 })
  fs.writeFileSync(path.join(a.root, 'base'), 'ab')
  assert.match((await a.write('other')).error.message, /maxBytes/)
  assert.deepEqual(fs.readdirSync(a.root), ['base'])
  assert.equal(await a.command('/cp list'), '暂无检查点')
})

test('DSH: manual checkpoint and no automatic snapshots when explicitly disabled', async (t) => {
  const a = await setup(t, { autoCheckpoint: false })
  await a.write('first')
  assert.equal(await a.command('/cp list'), '暂无检查点')
  const id = (await a.command('/cp save manual')).split(' ')[1]
  await a.write('second')
  assert.match(await a.command('/cp diff ' + id), /新增  second/)
})
