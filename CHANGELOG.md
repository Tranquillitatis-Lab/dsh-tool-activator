# Changelog

## Unreleased

### 新增

- **支持 PTC root 下的按需激活。** 当 profile 禁用 `tool-registry-native` 并启用 `tool-registry-ptc` 时，插件从宿主生成的 `tools:sdk` 段发现程序绑定（DSH 0.4.1+ 用公开的 `ctx.tools.getRegistration()` 取完整定义；0.4.0 基线用 SDK 文本解析并过滤），继续通过 agent 作用域的 `ctx.tools.restrict()` 隐藏未激活绑定，并在激活提交后于下一步 SDK 中提供新工具。`activate_tools` 作为 PTC binding 执行时，执行、审批、回执提交与 guard 校验均按同一路径生效；未激活 binding 的调用仍被 guard 拒绝。
- 兼容 DSH 0.4.0-rc.1/rc.2 的逐工具 SDK 文本格式与 DSH 0.4.1-alpha.1 的 `ToolArgsMap` 接口格式；native root 路径保持不变。

### 验证

- 新增 `src/ptc.test.ts`（SDK 解析/过滤两种格式 + PTC 宿主集成，含 `getRegistration` 与 SDK 文本回退两条路径）；`pnpm run lint --fix`、`pnpm run typecheck`、`pnpm run test -- --run`、`pnpm run build` 全部通过。
- 真实 DSH 0.4.1-alpha.1 与 0.4.0-rc.1 的隔离 profile + headless + mock LLM：首轮 SDK 仅基础工具与 `activate_tools`，程序内激活 `pwsh` 后下一步 SDK 出现 `tools.pwsh`，未激活调用返回 guard 拒绝；native root 回归通过。细节见 [docs/verification.md](docs/verification.md)。

## 0.10.0

适配 dsh `0.4.0-rc.1` 与 Cordis `4.3`（破坏性依赖基线升级，不再支持 dsh 0.3.x）。

### 适配

- 开发依赖升级到 dsh `0.4.0-rc.1`、Cordis `4.3.0`、cosmokit `1.11.0`、schemastery `3.21.0`；新增 `engines.dsh: ^0.4.0-rc.1` 并把 `engines.node` 对齐为 `^24.22.3 || >=26.13.1`，peer `@deepseek-ai/dsh` 提升为 `^0.4.0-rc.1`。
- LLM 消息来源扩展改在 `@deepseek-ai/dsh-llm/types` 的 `MessageSourceMap` 上声明。
- PTC SDK 渲染器改为从 `@deepseek-ai/dsh-tool-registry-ptc` 探测（保留旧宿主回退），Python SDK 渲染器改为可选；DSH 0.4 只提供 TypeScript 渲染器，缺失时给出明确错误。
- 移除已停止发布的 `@deepseek-ai/dsh-workflow-ptc` 开发依赖，补上 `@deepseek-ai/dsh-typert-protocol`；移除 DSH 0.4 已删除的 workflow / ralph / structured_output 内置节映射。

### 验证

- 新增 SDK 渲染器发现用例；lint、typecheck、test（16 个文件、270 个用例）、build 通过。
- 真实 DSH `0.4.0-rc.1` / `0.4.0-rc.2`：打包产物可安装进隔离 profile；headless + 脚本化 mock LLM 完成 `activate_tools` 激活，下一轮请求声明新增 `pwsh` 并收到宿主 `tool_addition`；Web profile 下客户端 bundle 正常下发、`toolActivator/catalog` RPC 返回正常；PTC root 组合可加载并完成请求。
- 细节见 [docs/verification.md](docs/verification.md)。

## 0.9.0

适配 dsh `0.3.0-alpha.1`。

dsh `0.3.0` 把工具声明的所有权交给工具注册表：模型步开始时宿主捕获 `ctx.tools.getAll(agent)`，注册表把这些条目投影进提示词，插件不再能在一处 waterfall 里过滤声明表，也不再能对别的插件注册的工具写 `deferLoading`。因此本版本的按需加载改由宿主的 per-agent 工具作用域实现。

### 变更

- **未激活工具从 session 的作用域中移除。** 插件改为在 agent 自己的上下文上调用 `ctx.tools.restrict({ deny })`：未激活的工具不再出现在该 session 下一步捕获的声明、调度和 guidance 里，其他 session 不受影响。激活提交时立即重算该掩码，下一步就能调用新工具。
- **移除 `defer` 模式。** 0.7.0 依赖 `tools.resolve()` admission 与 `deferLoading` 保持请求头不变；`0.3.0` 删除了该 admission，且 `deferLoading` 只能由工具拥有者声明，插件无法再替别人的工具声明它。声明在激活后会变化，会话中途的工具更新由宿主的 `toolHistory` / `tool-addition` 投影处理，插件不再写自己的 `tool_addition` 开发者消息。
- **适配新宿主 API**：`ctx.tools.schemas()` → `ctx.tools.getAll()`；`ctx.tools.execute()` 改为批量输入（`ToolBatchInput`）；`ctx.tools.guard()` 的拒绝值类型；`ctx.sessionProjections.register()` 变为异步并返回 handle，状态从 `handle.stateOf(session)` 读取；`system-prompt/assemble` 只接收 `PromptPresentation`；`apply()` 改为异步。
- **工具目录改读两个视图的并集**：未限定作用域 `getAll()` 与 agent 视图 `getAll(agent)`。agent 视图已被本插件掩码，只有并集才仍然列出「已安装但未激活」的工具。
- **移除 PTC 子调用日志适配。** `tools/ptc-dispatch-log` 事件与 `tool/ptc-dispatch` 会话事件在 `0.3.0` 已不存在；激活回执仍由工具自身的 `finalizeContent` 产出，程序内子调用同样经过该钩子。激活投影状态里的 `pendingActivations` 随之移除。
- peer 依赖提升为 `@deepseek-ai/dsh >= 0.3.0-alpha.1`，`MINIMUM_CORE_VERSION` 同步更新；新增测试期依赖 `@deepseek-ai/dsh-error`（`dsh-typert-protocol` 只在 peer 中声明它）。
- 客户端测试的模块加载器补齐了 0.3.0 的 `@deepseek-ai/dsh-client-ui-slots/client` 浏览器 bundle。

### 已知缺口

- `src/host.test.ts`（真实宿主集成用例）依赖 0.2.x 的 `ctx.sessions.create`、`ToolRuntime mode` 与 PTC 桥；0.3.0 需要 `sessionData` + `sessionStore` + `NativeToolRegistry` 重建夹具，本次先移除，待夹具重写后补回。其余单元与契约用例（254 条）已全部通过。

## 0.8.0

基线升级到 dsh `0.2.3-alpha.3`：开发依赖与最低 peer 范围同步为 `>=0.2.3-alpha.3`。

### 适配

- 工具声明改由宿主的 `tools.getAll(scope)` 提供。插件在每次解析时按当前配置与激活历史收窄该视图，不再 patch 已移除的 `tools.resolve()`；激活与配置变化都从下一次解析起生效。
- 提示装配按新的 `PromptPresentation` 契约只重写工具说明节与运行时上下文，工具声明归宿主所有。
- 会话投影通过 `sessionProjections.register()` 的异步句柄读取激活历史；PTC 子调用事件的类型由 `@deepseek-ai/dsh-tool-registry-ptc` 提供。
- 工具批量执行、`ToolExecutionResult`、SDK 渲染器与 PTC 运行结果按 0.2.3 API 更新；Python SDK 渲染随宿主移除。
- 未再发布的 `@deepseek-ai/dsh-invariants` 开发依赖移除；`cordis`、`cosmokit`、`schemastery`、`zod` 升到与 0.2.3-alpha.3 配套的版本。

### 其它

- 新增 `@deepseek-ai/dsh-tool-registry-native`、`@deepseek-ai/dsh-tool-registry-ptc`、`@deepseek-ai/dsh-workflow-ptc` 开发依赖，用于真实宿主契约测试。

## 0.7.1

修复「添加分组」必然失败：新分组以空标识符起步，而配置页又把整份 `groups` 随每次改动写回，Config schema 拒绝该文档后页面回滚，卡片随即消失并提示「宿主拒绝了本次修改。」（#11）。

### 修复

- **新增分组不再被宿主拒绝。** 草稿在标识符合法且唯一、并且至少选中一个工具之前只留在本地，不再作为一次配置写入发出；卡片上直接说明还缺什么（未填标识符、非法字符、标识符重复、未选工具、工具已被前一组占用）。这些条件与 Config schema 及运行时 `validatePolicy` 一致，因此「一组至少一个工具」这类运行时校验也不会再被绕过。
- 保存被拒回滚时，若回滚到的快照本身仍不可保存，配置订阅不再用宿主快照覆盖正在编辑的草稿。
- 配置页「工具分组」帮助文案补充保存条件。

## 0.7.0

在 dsh `0.2.2` 上真正恢复「激活不重写请求头」。

### 修复

- **请求头在激活时保持不变。** `0.2.2` 起工具声明由宿主派生自当步 `tools.resolve()` 的 admission 视图，插件无法再从装配瀑布写回声明。之前（含 0.6.0）的做法是把未激活工具从 admission 里**删掉**，声明集合随之变化，宿主每次激活都写一条 `reason: "change"` 的 `request/header`，提供方缓存前缀在该步整段失效。
  现在改成**不删、只标**：所有工具都留在 admission 里。除「始终可见」的那几个（`activate_tools` / `run_code` 与基础工具）之外，其余一律带 `deferLoading`，**激活后也不摘掉该标记**——标记取决于配置而非会话状态，声明集合与逐字节内容因此恒定，`headerEquals` 恒为真，宿主不再写 `request/header`。激活改由下一步 `step/start` 之后追加的一条 `tool_addition` 承载，提供方据此加载该工具，缓存前缀保持有效。
- 该路径只在路由声明支持对话中途变更工具（模型目录 `toolUpdate`）时启用；不支持的路由退回按激活状态过滤声明表，行为与之前一致。
- 新增执行期 guard：延迟展示的工具在激活提交前仍不可调用，避免「声明可见但未授权」。

### 移除

- （0.6.0 遗留）`group_tools`、`deactivate_tools`、被动释放、目录重发保持移除状态。

## 0.6.0

回退 #8 与 #10，只保留 dsh 0.2.2 的 admission 适配。

### 移除

- `group_tools` 工具与分组编辑器改版（#8）。
- `deactivate_tools` 主动释放、被动释放（空闲回收 / 激活上限）与「会话工具释放」配置（#10）。
- 目录重发机制：不再输出 `<removed_tools>` / `<released_tools>` 段（#10）。

### 保留

- dsh `0.2.2` 的 admission 适配：`tools.resolve()` 窄化、无声明装配的降级、warn-once 诊断。

## 0.5.0

- dsh 0.2.2 admission 适配、闸门链修复、工具分组与配置页优化（admission 适配部分保留至 0.6.0）。

## 0.4.3

- 早期版本变更以 git 历史为准。
