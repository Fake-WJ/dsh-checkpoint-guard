import { project } from './runtime.js'
import { CheckpointManager } from '../src/core.js'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

const p = project()
try {
  for (let i = 0; i < 900; i++) fs.writeFileSync(path.join(p.root, String(i)), randomBytes(1024))
  const m = new CheckpointManager(p.root, 'bench', p)
  for (let i = 0; i < 3; i++) {
    fs.writeFileSync(path.join(p.root, '0'), randomBytes(1024))
    const start = performance.now()
    await m.authorize(i, { paths: ['0'], lines: 1 })
    const saved = performance.now()
    const result = m.chain.evaluate(
      p.root,
      { files: new Set(), lines: 0 },
      { paths: ['src/plugins/new.js'], lines: 1 },
    )
    const checked = performance.now()
    console.log(
      '900 × 1 KiB | snapshot %s ms | guard %s ms | %s',
      (saved - start).toFixed(1),
      (checked - saved).toFixed(2),
      result.kind,
    )
  }
} finally {
  p.cleanup()
}
