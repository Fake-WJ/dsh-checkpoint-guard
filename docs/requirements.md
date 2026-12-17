# 第三部分：DSH 插件需求说明（`dsh-checkpoint-guard`）

> **插件名称**：`dsh-checkpoint-guard`（面向人机协作的检查点回滚与架构门禁插件）  
> **目标平台**：DeepSeek Harness（`dsh`，基于 Cordis 微内核架构）  
> **关联项目**：Lab 2 第一部分 [vscode-svg-helper](https://github.com/nianyucatfish/vscode-svg-helper) / 第二部分 [wxz667/SVG](https://github.com/wxz667/SVG)  
> **整理日期**：2026 年 12 月 17 日

---

## 1. 背景与问题定义

### 1.1 人机协作中的真实痛点
在完成 Lab 2 的 VS Code 插件开发与 SVG CLI 插件式重构过程中，小组深度使用编码智能体协助架构设计与代码生成，并暴露出三类高频痛点：

1. **变更回滚粒度粗糙**：智能体单轮可能同时修改多个模块文件；当生成方向偏离预期或破坏既有测试时，用户缺少与“对话轮次”精确绑定的工作区检查点，只能手工回退或借助零散的 Git 操作恢复。
2. **架构边界缺乏硬约束**：在插件式重构中，我们要求新增插件（如 `box`、`stats`、`dir`）时不得修改稳定内核目录（如 `src/model/**`、`src/application/**`）。仅靠提示词或记忆约束智能体时，模型在修复编译或测试错误时仍常“顺手”修改内核，且往往在执行完成后才被人工发现。
3. **协作审查记录难以沉淀**：实验要求记录“对 AI 建议的检查与修正”及架构决策过程，但事后从长对话中人工整理被拦截的越界改动与回滚记录成本较高。

### 1.2 与现有 DSH 插件生态的互补关系

| 现有 DSH 插件 | 核心定位 | `dsh-checkpoint-guard` 的差异与协同 |
|---|---|---|
| `dsh-TUI` | 终端交互、会话回退与对话分叉 | `dsh-TUI` 侧重**对话上下文**分叉，不管理工作区文件快照与架构规则；本插件将**对话轮次与文件系统快照绑定**。 |
| `dsh-mnemon` | 跨会话记忆、项目约定注入 | `dsh-mnemon` 属于上下文中的“软提示”，模型仍可能违背；本插件通过工具生命周期 Hook 提供**确定性硬门禁（Hard Guard）**。 |
| `DSH-better-sidebar` | 类 VS Code 侧边栏，开放标签注册 API | 本插件**可选对接**其标签页扩展 API 展示检查点时间线与 Diff；未安装时自动降级为命令行与对话输出。 |

---

## 2. 目标用户与典型场景

- **目标用户**：使用 `dsh` 进行中大型代码库重构、插件化开发及多轮人机协作的开发者。
- **场景 1（架构红线拦截与模型自纠正）**：在 `wxz667/SVG` 这类插件式项目中，将 `src/model/**` 与 `src/application/**` 配置为受保护路径。智能体在实现新插件时若试图修改内核文件，门禁 Hook 立即拦截并将规则原因反馈给模型，促使模型改用既有扩展点完成实现。
- **场景 2（高风险重构前的自动建点与原子回滚）**：每轮写入型工具调用前自动创建检查点；若智能体多文件改动导致测试回归，用户通过 `/cp restore <id>` 一键恢复工作区至该轮次前状态。
- **场景 3（人机协作审计导出）**：迭代结束后执行 `/cp export`，自动生成包含检查点列表、门禁拦截记录与人工放行记录的 Markdown 报告，用于代码评审或实验文档归档。

---

## 3. 功能需求（Functional Requirements）

### FR-1：检查点（Checkpoint）管理与原子回滚
- **FR-1.1 自动建点**：在每轮可能修改工作区的 Agent 回合首次触发写文件或执行命令工具前，自动创建检查点，记录 `checkpointId`、时间戳、对话轮次摘要及变更文件清单。
- **FR-1.2 手动建点**：支持通过命令 `/cp save [label]` 显式创建命名检查点。
- **FR-1.3 列表与差异摘要**：支持查看会话内检查点列表（`/cp list`）及指定检查点与当前工作区的差异摘要（`/cp diff <id>`）。
- **FR-1.4 原子回滚与防误操作**：支持 `/cp restore <id>` 将工作区恢复至目标检查点；回滚前自动创建一次“回滚前安全点”，防止误回滚导致进度丢失。

### FR-2：工具调用变更门禁（Change Guard）
- **FR-2.1 路径保护规则**：支持通过 glob 规则配置受保护路径（如 `protectedPaths: ["src/model/**", "src/application/**"]`），拦截针对受保护路径的写、删、重命名工具调用。
- **FR-2.2 变更规模阈值**：支持配置单轮最大修改文件数或修改行数阈值，超出时暂停工具执行并请求人工确认。
- **FR-2.3 危险命令拦截**：支持对 Shell 类工具命令进行规则匹配（如 `rm -rf`、`git reset --hard`、`git push --force`），按配置执行**直接拒绝（block）**或**人工确认（ask）**。
- **FR-2.4 结构化模型反馈**：拦截后向模型返回可读的拒绝原因、命中规则及建议方向，而非静默失败，帮助模型自主修正方案。

### FR-3：人机协作审计日志导出
- **FR-3.1 关键事件采集**：记录检查点创建、门禁命中（拦截/人工放行/人工拒绝）、回滚操作，自动脱敏凭据与环境变量。
- **FR-3.2 Markdown 报告导出**：支持 `/cp export [path]` 输出结构化协作日志，便于团队复盘与评审。

### FR-4：可选 UI 集成与优雅降级
- **FR-4.1 无头优先**：所有核心能力在 Web、TUI 与 headless 模式下均可通过命令与对话完成。
- **FR-4.2 侧边栏可选挂载**：检测到 `DSH-better-sidebar` 服务可用时，注册「Checkpoints」标签页展示时间线与 Diff；未安装时无报错且不影响核心功能。

---

## 4. 非功能需求与边界约束

1. **零侵入与可插拔**：完全遵循 `dsh`（Cordis）插件生命周期，不修改内核代码；禁用或卸载插件后，注册的 Hook、命令、Tool 与 UI 标签自动清理，原有功能不受影响。
2. **不污染 Git 历史**：快照存储不得向用户当前分支产生多余的 `git commit`；优先使用隔离的 Git 对象/索引或插件私有快照目录。
3. **原子性与失败隔离**：快照创建或恢复异常时，保持当前工作区状态完整并输出明确错误信息，不留存半恢复文件。
4. **性能约束**：常规项目（< 1,000 文件）下，单次自动建点耗时 ≤ 300ms，门禁规则检查耗时 ≤ 50ms。
5. **独立可测试性**：文件系统与 Git 操作通过抽象接口隔离，门禁规则链与检查点状态机可通过测试替身（Fake/Mock）独立运行单元测试。

---

## 5. 架构设计与设计模式分析

### 5.1 与 DSH（Cordis 微内核）的集成边界
- **依赖宿主服务（`inject`）**：注入工作区上下文服务、工具调用生命周期 Hook、命令注册表；以可选依赖方式声明 `better-sidebar` UI 服务。
- **对外提供服务**：暴露 `checkpointGuard` Service，支持其他插件动态注册自定义 `GuardRule`（例如安全扫描规则、代码规范规则）。
- **暴露只读 Tool 给模型**：注册 `inspect_guard_rules` 与 `list_checkpoints`，允许智能体在动手修改代码前主动读取项目保护边界。

### 5.2 模块划分与依赖关系

```plantuml
@startuml
package "DSH 微内核 (Cordis Runtime)" {
  interface ToolLifecycleHook
  interface CommandRegistry
  interface OptionalSidebarAPI
}

package "dsh-checkpoint-guard 插件" {
  class CheckpointGuardPlugin
  class ToolHookAdapter
  class GuardRuleChain
  interface GuardRule
  class ProtectedPathRule
  class CommandSafetyRule
  class ChangeBudgetRule
  class CheckpointManager
  interface SnapshotStore
  class GitSnapshotAdapter
  class LocalFsSnapshotAdapter
  class AuditLogger
  class SidebarPanelBridge
}

CheckpointGuardPlugin --> ToolHookAdapter
CheckpointGuardPlugin --> CheckpointManager
CheckpointGuardPlugin --> AuditLogger
CheckpointGuardPlugin ..> SidebarPanelBridge : 可选装配

ToolHookAdapter ..|> ToolLifecycleHook
ToolHookAdapter --> GuardRuleChain
ToolHookAdapter --> CheckpointManager
ToolHookAdapter --> AuditLogger

GuardRuleChain --> GuardRule
ProtectedPathRule ..|> GuardRule
CommandSafetyRule ..|> GuardRule
ChangeBudgetRule ..|> GuardRule

CheckpointManager --> SnapshotStore
GitSnapshotAdapter ..|> SnapshotStore
LocalFsSnapshotAdapter ..|> SnapshotStore

SidebarPanelBridge ..> OptionalSidebarAPI
SidebarPanelBridge --> CheckpointManager
CheckpointGuardPlugin --> CommandRegistry
@enduml
```

### 5.3 核心设计模式与设计决策

| 设计模式 | 应用模块 | 设计意图与效果 |
|---|---|---|
| **责任链模式（Chain of Responsibility）** | `GuardRuleChain` 与各 `GuardRule` 实现 | 每类约束（路径保护、危险命令、变更规模、第三方扩展规则）解耦为独立规则节点，统一返回 `allow / ask / block`，新增规则不改拦截器主流程（符合 OCP）。 |
| **备忘录模式（Memento）** | `CheckpointManager` 与快照元数据 | 将工作区快照的底层细节封装在不可变快照中，命令层与 UI 层仅操作检查点句柄，保证状态封装与回滚一致性。 |
| **适配器模式（Adapter）** | `SnapshotStore`（`GitSnapshotAdapter` / `LocalFsSnapshotAdapter`） | 统一屏蔽 Git 仓库与非 Git 目录的底层快照机制，同时让核心逻辑能够注入内存替身进行独立测试。 |
| **观察者 / 钩子模式（Observer / Hook）** | `ToolHookAdapter` 监听 `beforeToolCall` / `afterToolCall` | 非侵入式接入智能体工具调用链路，与具体的文件编辑工具或终端工具解耦。 |

---

## 6. 配置规范与命令接口

### 6.1 配置示例（以 `wxz667/SVG` 仓库架构保护为例）

```json
{
  "plugins": {
    "dsh-checkpoint-guard": {
      "enabled": true,
      "autoCheckpoint": true,
      "maxCheckpoints": 30,
      "storage": "auto",
      "guards": {
        "protectedPaths": [
          "src/model/**",
          "src/application/**",
          "src/commands/**"
        ],
        "maxFilesPerTurn": 8,
        "confirmCommands": [
          "rm -rf",
          "git reset --hard",
          "git push --force"
        ]
      }
    }
  }
}
```

### 6.2 命令与工具清单

| 类型 | 名称 | 功能说明 |
|---|---|---|
| 用户命令 | `/cp list` | 列出当前会话检查点（ID、时间、标签、变更文件数） |
| 用户命令 | `/cp save [label]` | 手动创建命名检查点 |
| 用户命令 | `/cp diff <id>` | 查看目标检查点与当前工作区的变更摘要 |
| 用户命令 | `/cp restore <id>` | 原子回滚工作区至目标检查点（自动保存回滚前安全点） |
| 用户命令 | `/cp export [file]` | 导出 Markdown 格式的人机协作检查点与门禁审计报告 |
| Agent Tool | `inspect_guard_rules` | 供智能体查询当前生效的路径保护与门禁规则 |

---

## 7. 验收标准与课堂演示脚本

### 7.1 验收标准
1. **可插拔性**：禁用插件后 `dsh` 启动与所有工具调用行为不变；启用后零内核修改即可生效。
2. **门禁生效与可恢复**：智能体尝试修改 `protectedPaths` 时被阻断并返回明确原因；模型收到原因后可调整实现并继续完成任务。
3. **回滚一致性**：多文件修改后执行 `/cp restore <id>`，工作区与建点前逐字节一致，且 `git log` 无新增提交。
4. **环境降级**：无 Git 目录自动切换至 `LocalFsSnapshotAdapter`；未安装 `DSH-better-sidebar` 时命令行与对话功能完整可用。

### 7.2 课堂演示流程（3~5 分钟）
1. **配置与架构说明（30s）**：展示 `protectedPaths` 配置（保护 SVG 项目的 `src/model/**`、`src/application/**`），说明插件通过 Cordis Hook 接入，未改动 `dsh` 内核。
2. **演示 1 — 门禁拦截与模型自纠正（1.5min）**：向智能体发出一个容易诱导修改内核的需求；现场展示门禁拦截对 `src/model/` 的写操作并将规则反馈给模型，模型自动改用 `src/plugins/` 扩展点实现。
3. **演示 2 — 自动建点与一键回滚（1min）**：让智能体执行一次多文件修改，使用 `/cp list`、`/cp diff` 检查变更，随后执行 `/cp restore` 一键恢复工作区。
4. **演示 3 — 协作日志导出（30s）**：执行 `/cp export` 生成 Markdown 审计日志，展示完整的人机协作与约束执行记录。
