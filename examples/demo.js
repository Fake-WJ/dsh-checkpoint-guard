import { runtime } from './runtime.js'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

const app = await runtime()
const src = 'src/plugins/stats/'
const write = (file_path, content) => app.call('write', { file_path, content })
const cp = async (action) => {
  const result = await app.command('/cp ' + action)
  console.log('\n/cp ' + action + '\n' + result)
  return result
}
const run = () =>
  execFileSync(process.execPath, [src + 'index.mjs'], { cwd: app.root, encoding: 'utf8' }).trim()
try {
  fs.writeFileSync(path.join(app.root, 'demo.svg'), '<svg><rect/><rect/><circle/></svg>')
  console.log('DSH 本地演示 · 固定工具输入，无需模型 API')
  console.log((await app.call('inspect_guard_rules')).value)
  await app.turn(1)
  const blocked = await write('src/model/Document.ts', 'forbidden')
  assert.match(blocked.error.message, /ProtectedPathRule/)
  console.log(blocked.error.message)
  const count =
    'export const count = xml => [xml.match(/<rect\\b/g)?.length ?? 0,xml.match(/<circle\\b/g)?.length ?? 0]'
  const header =
    'import fs from "node:fs"; import {count} from "./count.mjs";const data=count(fs.readFileSync("demo.svg","utf8"));'
  assert.ok(!(await write(src + 'count.mjs', count)).isError)
  assert.ok(
    !(
      await write(src + 'index.mjs', header + 'console.log("rect: "+data[0]+"\\ncircle: "+data[1])')
    ).isError,
  )
  const initial = run()
  console.log(initial)
  assert.match(initial, /rect: 2\r?\ncircle: 1/)
  await app.turn(2)
  assert.ok(
    !(
      await write(
        src + 'count.mjs',
        count.replace('=> [', '=> ({rect:').replace(',xml', ',circle:xml').replace('0]', '0})'),
      )
    ).isError,
  )
  assert.ok(!(await write(src + 'index.mjs', header + 'console.log(JSON.stringify(data))')).isError)
  const json = run()
  assert.deepEqual(JSON.parse(json), { rect: 2, circle: 1 })
  console.log('第二轮', json)
  const id = (await cp('list')).split(' ')[0]
  await cp('diff ' + id)
  await cp('restore ' + id)
  assert.equal(await cp('diff ' + id), '无差异')
  assert.equal(run(), initial)
  console.log(run())
  await cp('export svg-review.md')
  console.log(fs.readFileSync(path.join(app.root, 'svg-review.md'), 'utf8'))
} finally {
  await app.close()
}
