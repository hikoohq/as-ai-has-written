# 如AI所书 · As AI Has Written

Hikoo 主应用插件，在主窗口嵌入如AI所书、秘书、项目组和项目组模板。后台使用开放工作区格式，可直接读取第三方写入的身份声明。

## 下载安装

如AI所书已内置于 **Hikoo** 主桌面应用，请前往 [Hikoo Releases](https://github.com/hikoohq/hikoo/releases) 或 [Hikoo 官网下载页](https://hikoohq.com/download) 下载对应系统安装包（macOS / Windows / Linux）。

> 所有 6 款 Hikoo 桌面应用均统一由 [`hikoohq/hikoo`](https://github.com/hikoohq/hikoo/releases) 发版，本仓不单独重复上传安装包。

```text
src/
├─ store.ts     工作区、项目组与串行事件写入
├─ rules.ts     收件路由、游标、待投递筛选
├─ members.ts   统一会话启动/续接、状态和停止
├─ delivery.ts  空闲投递、持久化不确定结果、队列继续
├─ chat.ts      用户与成员发言、收到、读取、明确重发
└─ plugin.ts    groups 能力及成员 MCP 鉴权
ui/            项目组列表/创建设置、群聊/回执、成员栏
```

只允许宿主和本插件窗口调用群组控制。群聊 MCP 仅接受底座验证过的成员连接，发言人、工作区及会话身份从连接取得。

外部渠道经 `channel.bridge` 收发，只路由至秘书私聊。主应用通过 `channels.*` 代理已安装渠道插件的管理方法。配置读取返回凭据设置状态，显式查看通过对应渠道的 Vault 读取单条凭据。

每位秘书的 `SOUL.md` 和 `MEMORY.md` 保存在开放目录 `secretary/items/<id>/`。会话启动时组合身份提示词、人格及记忆。人格变更重开会话，记忆可在活会话通过 `hikoo-secretary` MCP 读写。

| 方法 | 参数 |
| --- | --- |
| `groups.list` | `{}`；返回项目组、工作区、可选身份及资源读取问题 |
| `groups.get` | `{workspaceId}` |
| `groups.create` | `{workspaceId, group}` 或 `{workspace:{id?,name,rootPath,repos}, group}` |
| `groups.update` | `{workspaceId, group}` |
| `chat.list` | `{workspaceId}`；返回项目组、事件、游标及进行中成员 |
| `chat.send` | `{workspaceId, text, mentions?}` |
| `chat.resend` | `{workspaceId, messageId, to}`；仅待核实投递可由用户明确重发 |
| `members.start`、`members.stop` | `{workspaceId, memberId}` |
| `members.status` | `{workspaceId}` |
| `members.openTerminal` | `{workspaceId, memberId}` |

`hostMcp.tools` 接收 `{name:"hikoo-group-chat"}`。`hostMcp.call` 接收 `{name,tool,arguments}`，三个工具为 `send_message`、`ack_message`、`read_unread`，参数按 002-05 定义。工具不接受自报的成员身份。

成员间 `@` 自动转交不再限次，自己和重复投递对自动去重。会话忙或未启动时保留排队，发出前写 `unverified`，回执确定后写最终状态。服务重启后不自动重发待核实消息。已投递事件能恢复尚未来得及写入游标文件的推进；用户明确重发可重发游标之前的待核实消息。模型输出不自动进入群聊，只有 MCP 发言是公开消息。

成员启动时优先恢复当前配置与所有者匹配的记录，位置删除或入口变更由底座阻止。群规则和身份提示词改变时另开记录。停止保留索引与成员目录；移出成员撤销工具权限，不删除目录。界面草稿保留在本插件窗口的本地存储中。

## 从源码构建

1. 在本仓根目录操作。如果相邻目录还没有底座源码，先执行 `git clone https://github.com/hikoohq/vortex-of-ai.git ../vortex-of-ai`。再执行 `git -C ../vortex-of-ai checkout --detach "$(cat vortex.ref)"`，检出本仓锁定的提交。
2. 在 `../vortex-of-ai` 目录执行 `pnpm install && pnpm build`。
3. 回到本仓根目录执行 `pnpm install && pnpm run verify`。

`pnpm typecheck`、`pnpm build`、`pnpm test`、`pnpm check:boundaries`。发行构建用 `pnpm run pack:release --key <Ed25519-private.pem> --out <output>`。仅依赖约定的四个公共包，不直接依赖后台实现。
