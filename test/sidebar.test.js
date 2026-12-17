import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { renderToStaticMarkup } from 'react-dom/server'
import * as client from '../client/index.js'

test('Checkpoints panel mounts only with sidebar, renders and unregisters', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  let tab
  ctx.provide('remote', { commands: {} })
  const fiber = ctx.plugin(client)
  await fiber
  assert.equal(tab, undefined)
  ctx.provide('betterSidebar', {
    registerTab(value) {
      tab = value
      return () => {
        tab = undefined
      }
    },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(tab.title(), 'Checkpoints')
  const html = renderToStaticMarkup(tab.component({ scope: { sessionId: 'demo' } }))
  assert.match(html, /刷新检查点/)
  await fiber.dispose()
  assert.equal(tab, undefined)
})
