<div align="center"><a name="readme-top"></a>

<img src="./public/hero.png" alt="安装插件" />

# DSH Tool Activator

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![JSDocs][jsdocs-src]][jsdocs-href]
[![License][license-src]][license-href]

为 DeepSeek Harness (DSH) 减少初始工具上下文：默认仅展示基础工具，其余工具通过 `activate_tools` 按需加载。

同时支持 native root 与 PTC root（`tool-registry-ptc`）：PTC 模式下未激活绑定同样从程序 SDK 中隐藏，激活后的下一步 SDK 会包含新工具。
</div>

* **系统要求**：DSH `^0.4.0-rc.1`；Node.js `^24.22.3 || >=26.13.1`。

---

## 核心行为

默认基础工具为 `read`、`glob`、`grep`、`write`、`edit`、`skill`、`ask_user_question`、`todo_write`，均可取消默认加载；只有 `activate_tools` 始终加载且不可关闭。

模型每次都看到：配置为默认加载的工具、已激活工具、`activate_tools`，以及其余工具的 `<available_tools>` 简述目录。

### 默认启用的工具

`read`、`glob`、`grep`、`write`、`edit`、`skill`、`ask_user_question`、`todo_write`

### 可通过 `activate_tools` 加载的工具

其余已安装且在当前 agent 作用域可见的工具默认隐藏，由模型按标识激活。常见内置工具：

| 分类 | 工具标识 |
| --- | --- |
| 文件写入 | `write`、`edit` |
| 命令执行 | `bash`、`pwsh` |
| 联网 | `web_search`、`web_fetch` |
| 后台任务 | `job_output`、`job_list`、`job_kill` |
| 终端 | `terminal_open`、`terminal_send`、`terminal_read`、`terminal_signal`、`terminal_close`、`terminal_list` |
| 目标 | `get_goal`、`create_goal`、`update_goal` |
| 会话检索 | `session_search`、`session_event_search`、`session_trace`、`session_event_trace`、`session_event_read` |
| 代码智能 | `lsp` |
| 编排 | `subagent`、`subagent_fork` |

此外，任意已安装插件的工具都可作为标识请求；开启 `autoGroupMcp` 时，`mcp__server__tool` 还会按 server 聚合为 `mcp.server`。

实际可用集合将以 `<available_tools>` 目录呈现，该目录随提示词注入给模型，只有标识、名称和一句简述：

```xml
<available_tools description="These tools are installed but not yet enabled. Use activate_tools to enable them when needed.">
  <tool identifier="web_search" name="web_search">Search the public web for current information.</tool>
  <tool identifier="mcp.mail" name="mail">send: Send a message through the mailbox.</tool>
</available_tools>
```

模型可按需请求加载工具或组：

```json
{
  "identifiers": ["web_search", "web_fetch"],
  "reason": "需要检索并核对用户要求的公开资料"
}
```

### 工具目录变动提示

每个 Agent 首次看到目录时只建立基线。目录变化后，下一次成功提交的 `activate_tools` 回执会在 `content` 末尾按标识列出净变化，例如 `Tool catalog changes - added: web_search; removed: old_search; changed: mcp.mail.`。工具或组的名称、说明、组成员或输入参数变化都算 `changed`。提示不会更改 `notFound`，也不会自动激活列出的工具。

同一批变化只提示一次。重复组装提示词、激活失败或取消都不会消耗提示，单纯从未激活变为已激活也不算目录变动。Agent 重建或插件重载后重新建立基线。

### 激活后的工具声明

激活提交时插件立即重算该 session 的工具掩码，下一步模型请求就会声明新激活的工具。DSH 会记录工具声明变化并在会话中投影 `tool_addition`；插件不再改写声明表，也不替其他工具写 `defer_loading`。

---

## 配置

进入官方插件管理页，打开 `dsh-tool-activator` 卡片，配置表单直接显示在该插件的页面上。

<img width="2075" height="1248" alt="image" src="https://github.com/user-attachments/assets/25214d03-2743-4ba1-8064-675e43de0ea6" />

表单显示工具列表：

| 分区 | 含义 |
| --- | --- |
| **默认激活** | 每次请求都带完整 schema 的工具；基础工具排在最前并带"基础工具"标记，但允许关闭；仅 `activate_tools` 的开关固定开启且不可关闭 |
| **按需激活** | 其余工具，模型可使用 `activate_tools` 按需获取 |

打开某一项的开关即把它写进 `basicTools`（默认加载），关闭则移回按需区；工具清单与描述由宿主 Remote `toolActivator/catalog` 提供，覆盖当前所有 live agent 作用域。

**常规**区两个开关：`requireApproval`（非完全权限时激活前请求确认，缺少审批服务时直接拒绝；完全权限 `danger-full-access` 时无需确认，即使审批策略为 `never`）与 `autoGroupMcp`（按 `mcp__server__tool` 前缀聚合同一 MCP 服务）

**工具分组**区是结构化编辑器：每个分组有标识符、名称、说明、工具勾选（只能从当前目录里的真实工具中选）和说明节绑定，支持增删；留空则每个工具各自成为条目。新增分组先作为本地草稿存在，标识符合法且唯一、并至少选中一个工具后才会写入配置，卡片上会提示还缺哪一项。`sectionTools` 仍留在 schema 里（进阶用法：说明节到工具名的依赖映射），但不再出现在表单中。

---

## 状态、审批与生命周期

* **执行路由**：通过 DSH 原有 dispatcher 执行，不改变底层沙箱或运行路由。
* **持久化与恢复**：已完成的激活状态随标准会话日志和 seed 恢复，不依赖中途内存状态。
* **生命周期**：Cordis 负责注册、监听及 HMR 清理，卸载时自动清理样式与实例。

---

* **测试情况**：2026-12-31 适配 DSH 0.4.0-rc.1 后，16 个文件、270 个用例全部通过；lint、类型检查与 Build 同样通过。
* **验证记录**：真实 DSH 0.4.0-rc.1 / 0.4.0-rc.2 的隔离 profile 安装、headless 激活流程与 Web 端 RPC 验证见 [docs/verification.md](docs/verification.md)。

---

## 许可证

MIT

第三方声明见 [THIRD_PARTY_NOTICES.md](<THIRD_PARTY_NOTICES.md>)。

<!-- Badges -->

[npm-version-src]: https://img.shields.io/npm/v/dsh-tool-activator?style=flat&colorA=080f12&colorB=1fa669
[npm-version-href]: https://npmjs.com/package/dsh-tool-activator
[npm-downloads-src]: https://img.shields.io/npm/dm/dsh-tool-activator?style=flat&colorA=080f12&colorB=1fa669
[npm-downloads-href]: https://npmjs.com/package/dsh-tool-activator
[bundle-src]: https://img.shields.io/bundlephobia/minzip/dsh-tool-activator?style=flat&colorA=080f12&colorB=1fa669&label=minzip
[bundle-href]: https://bundlephobia.com/result?p=dsh-tool-activator
[jsdocs-src]: https://img.shields.io/badge/jsdocs-reference-080f12?style=flat&colorA=080f12&colorB=1fa669
[jsdocs-href]: https://www.jsdocs.io/package/dsh-tool-activator
[license-src]: https://img.shields.io/github/license/hairyf/dsh-tool-activator.svg?style=flat&colorA=080f12&colorB=1fa669
[license-href]: https://github.com/hairyf/dsh-tool-activator/blob/main/LICENSE.md

## 友情链接

- [dsh-tui](https://github.com/ccch1mneyyy/dsh-TUI)
