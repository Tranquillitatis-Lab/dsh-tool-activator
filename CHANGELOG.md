# Changelog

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
