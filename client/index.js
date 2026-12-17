import { createElement as h, useState } from 'react'

export const name = 'dsh-checkpoint-guard-client'
export function apply(ctx) {
  ctx.inject(['betterSidebar', 'remote'], (child) => {
    function Panel({ scope }) {
      const [list, setList] = useState('')
      const [detail, setDetail] = useState('')
      const [busy, setBusy] = useState(false)
      async function request(line) {
        setBusy(true)
        try {
          const reply = await child.remote.commands.execute(scope.sessionId, '/cp ' + line, [])
          if (!reply.ok) throw new Error(reply.error.message)
          const result = reply.value?.result
          if (result?.kind !== 'success') throw new Error(result?.text ?? '未启用 /cp')
          if (line === 'list') {
            setList(result.text)
            setDetail('')
          } else setDetail(line + '\n' + result.text)
        } catch (e) {
          setDetail(e.message)
        } finally {
          setBusy(false)
        }
      }
      return h(
        'section',
        { style: { padding: 14, overflow: 'auto', height: '100%' } },
        h('button', { disabled: busy, onClick: () => request('list') }, '刷新检查点'),
        ...list
          .split('\n')
          .filter(Boolean)
          .map((row) => {
            const id = row.split(' ')[0]
            return h(
              'p',
              { key: id },
              /^cp-[\da-f-]+$/.test(id)
                ? h('button', { disabled: busy, onClick: () => request('diff ' + id) }, row)
                : row,
            )
          }),
        h(
          'pre',
          { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
          detail || '刷新后选择检查点查看文件差异',
        ),
      )
    }
    child.effect(() =>
      child.betterSidebar.registerTab({
        id: 'dsh-checkpoint-guard:checkpoints',
        title: () => 'Checkpoints',
        order: 50,
        component: (props) => h(Panel, { ...props, key: props.scope.sessionId }),
      }),
    )
  })
}
