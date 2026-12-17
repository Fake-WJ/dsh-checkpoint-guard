# dsh-checkpoint-guard

DeepSeek Harness（DSH）插件。它在智能体每轮首次写入前保存工作区快照，检查受保护路径、变更规模和命令规则，并把拦截、人工确认和回滚记录导出为 Markdown。

[需求说明](docs/requirements.md) · [操作演示](docs/demo.md) · [插件配置](cordis.patch.yml) · [测试用例](test/guard.test.js)

## 运行 SVG 演示

使用 Node.js 24、npm 和 Git。在有仓库访问权限的账号下执行以下命令。

```shell
git clone https://github.com/Fake-WJ/dsh-checkpoint-guard.git
cd dsh-checkpoint-guard
npm ci
npm run demo
```

演示在临时目录创建一份 SVG 输入，加载真实的 Cordis、DSH 命令注册表和工具执行管线。智能体调用顺序、工作目录服务及写入工具由本地测试程序提供，不需要模型密钥。统计代码只处理本例的简单 SVG 标签。

1. 尝试写入 `src/model/Document.ts`，预期收到 `ProtectedPathRule` 拒绝原因。
2. 改在 `src/plugins/stats/` 创建两个模块，执行后输出 `rect: 2` 和 `circle: 1`。
3. 第二轮将两份文件改成 JSON 输出，运行 `/cp list` 和 `/cp diff`。
4. 恢复第二轮之前的检查点，确认文件差异为空且原始文本输出完全一致。
5. 导出并打印 `svg-review.md`。演示结束后自动清理临时目录，包括示例报告和快照。

## 安装到 DSH

开发和测试所用的 DSH 接口版本为 `0.3.0-rc.3`。安装了对应 DSH CLI 的用户，可在克隆目录的**上一级**执行以下命令。按实际需要选择配置环境。

```shell
dsh plugin --profile web add ./dsh-checkpoint-guard
```

重新启动对应配置环境，在一个小型项目副本的会话中输入 `/cp list`。首次使用应显示“暂无检查点”。要改用终端配置，将 `web` 替换成实际的 profile 名称。插件依赖宿主的 `tools`、`commands` 和 `workingDirectory` 服务。通过 `dsh.bundle.patch` 加载 [Cordis 配置](cordis.patch.yml)，无需修改 DSH 内核。

在 Web 端启用兼容版 DSH-better-sidebar 后，可打开 **Checkpoints** 标签页，点击“刷新检查点”并选择一条记录查看文件差异。没有侧边栏时使用以下命令。需要人工确认的动作若无法取得批准，会停止执行。

## 命令

| 命令 | 用途 |
| --- | --- |
| `/cp save stats-text-ok` | 保存当前工作区并添加标签 |
| `/cp list` | 列出当前会话的编号、时间、类型、标签和本轮变更文件数 |
| `/cp diff <id>` | 比较检查点与当前工作区，列出新增、删除和修改的文件 |
| `/cp restore <id>` | 先保存当前状态作为安全点，再恢复目标快照 |
| `/cp export review.md` | 写入工作区内新建的 Markdown 文件，默认文件名为 `checkpoint-review.md` |

将 `<id>` 换成列表中的真实编号。恢复作用于整个快照范围，建点后新增的文件也可能被移除，包括手动编辑的文件。**恢复前先执行 diff**。要撤销误回滚，选择恢复命令返回的安全点编号。

模型只能通过 `inspect_guard_rules` 和 `list_checkpoints` 查询插件信息。回滚和报告导出由用户执行。

## 配置与扩展

仓库中的默认配置对应 SVG 项目。宿主使用 YAML 插件行的 `config` 字段，需求文档的 JSON 仅说明配置结构。其他项目应根据目录调整 `protectedPaths`。

| 配置项 | 默认值或说明 |
| --- | --- |
| `enabled`、`autoCheckpoint` | 均为 `true`。关闭自动建点仍可手动保存 |
| `maxCheckpoints` | 每个工作区和会话保留最近 30 个检查点，包含回滚安全点 |
| `maxBytes` | 默认 128 MiB，超限时建点失败并拒绝当前写入 |
| `dataDir` | 默认 `~/.dsh-checkpoint-guard`，须在工作区外 |
| `storage` | `auto` 在 Git 工作树中采用隔离的 Git 松散对象格式，其他目录采用压缩文件。可指定 `local` 或 `git`，无 Git 时回退到本地文件 |
| `guards.protectedPaths` | 默认保护 `src/model/**`、`src/application/**` 和 `src/commands/**` |
| `guards.maxFilesPerTurn` | 同一轮最多 8 个不同路径，超出时询问 |
| `guards.maxLinesPerTurn` | 可选，按编辑参数和补丁增删行估算 |
| `guards.confirmCommands` | 命中配置中的命令片段时要求人工确认 |
| `guards.blockCommands` | 命中后直接拒绝，优先于人工确认 |

其他 Cordis 插件可注入 `checkpointGuard` 并注册同步规则。例如，以下代码要求人工审核生成目录的变更。

```js
export const inject = ['checkpointGuard']
export function apply(ctx) {
  ctx.effect(() => ctx.checkpointGuard.registerRule(({ paths }) => {
    if (paths.some(file => file.startsWith('generated/'))) {
      return { kind: 'ask', rule: 'GeneratedFiles', reason: '请确认需要手动修改生成文件' }
    }
  }))
}
```

## 存储与使用边界

- **快照范围**为本地会话工作目录下的普通文件，包含未跟踪文件。跳过 `.git`、`node_modules`、`.dsh-checkpoint-guard`、符号链接和联接。硬链接文件会阻止建点。空目录、文件时间和 ACL 不在恢复范围内。恢复不会回退 Git 索引、分支或远端历史。
- **数据保管**。快照保存原始文件内容，可能包含本地配置，压缩存储未加密。应将存储目录设为仅本人可访问。审计日志不保存原始命令正文、文件内容或对话全文，对常见凭据和环境变量格式做脱敏。不要把真实密钥放进标签或文件名。
- **恢复一致性**。实现先保存安全点，预检目标路径，逐文件替换，再校验工作区。处理中途报错时尝试撤销已完成的写入。进程强制退出、断电、磁盘持续不可写或外部进程同时修改时，不能保证跨文件事务原子性。请勿在多个 DSH 进程中同时操作同一工作区。
- **门禁覆盖范围**。识别 `write`、`edit`、`apply_patch`、`str_replace_editor` 和常见删除、重命名工具。Shell 仅做命令片段匹配，无法预测脚本运行时的所有写入和行数。未知第三方工具不自动获得路径保护。需要严格隔离时应配合宿主沙箱。远程执行目标不支持本地恢复。

## 验证

```shell
npm test
npm run bench
```

自动化测试覆盖 Cordis 插件注册和撤销、真实 DSH 管线下的拒绝与重试、人工放行和拒绝、并发请求、非 Git 目录、Git 原有暂存内容、二进制文件恢复、错误补偿与审计脱敏。侧边栏测试使用模拟服务和 React 静态渲染。尚未在完整 Web、TUI 客户端和真实模型会话中联调。

基准脚本生成 900 个各 1 KiB 的随机文件，分别记录自动建点和单次路径检查耗时。结果随文件大小、磁盘和运行环境变化，不代表所有项目都达到需求指标。

## 接口依据

- [DSH 插件打包与安装](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15/docs/user/develop/basic/publish.md)
- [DSH 工具执行策略与事件](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15/docs/cookbook/adding-a-tool.md#execution-policy-and-observation)
- [DSH-better-sidebar 外部插件接入指南](https://github.com/omdsh-dev/DSH-better-sidebar/blob/HEAD/docs/external-plugin-guide.md)
