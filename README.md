简体中文 | [English](./README_EN.md)

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/hikoo/releases)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-green)](./LICENSE)

# 如AI所书 · As AI Has Written — 多 Agent 协作主工作台

如AI所书是 Hikoo 主应用内置的协作插件。它在同一个工作台提供首席秘书、项目组和协作模板，供多位 Agent 围绕同一工作区协作。

## 核心能力

- 首席秘书拥有独立的人格（`SOUL.md`）与记忆（`MEMORY.md`），按权限处理任务和请求审批。已配置的外部消息渠道可将私聊转进秘书会话。
- 项目组支持持久群聊、排队投递与回执。成员通过认证的 MCP 收发消息，身份由会话连接确定。
- 在工作区中维护编号文档、进度、组织架构图，以及协作服务和端口。
- 通过接力把任务上下文传给另一引擎继续处理，并借助协作模板复用项目组分工。
- 在用量总览中查看已接入引擎与模型网关的用量。

## 下载安装

从 [Hikoo Releases](https://github.com/hikoohq/hikoo/releases) 或 [Hikoo 下载页](https://hikoohq.com/download) 选择适合系统与架构的安装包。请选择 `Hikoo-` 主应用安装包，如AI所书随主应用安装。

Hikoo 的六款桌面应用统一在 `hikoohq/hikoo` 发布，本仓提供插件源码。

## 从源码构建

使用 Git、Node.js 22.12 或更新版本与 pnpm 10.31.0。从本仓根目录开始。

1. 在相邻目录检出底座，以 `vortex.ref` 指定的提交为准。已有相邻副本时跳过克隆。

   ```sh
   git clone https://github.com/hikoohq/vortex-of-ai.git ../vortex-of-ai
   git -C ../vortex-of-ai checkout --detach "$(cat vortex.ref)"
   ```

2. 在相邻的 `vortex-of-ai` 目录安装依赖并构建底座。

   ```sh
   (cd ../vortex-of-ai && pnpm install --frozen-lockfile && pnpm run build)
   ```

3. 在本仓安装依赖并构建插件与界面产物。

   ```sh
   pnpm install --frozen-lockfile && pnpm run build
   ```

运行 `pnpm run verify` 检查仓库健康、类型与依赖边界，并执行测试。

单独运行时可用 `pnpm run build` 构建插件、`pnpm run typecheck` 检查类型、`pnpm run test` 运行测试，或用 `pnpm run check:boundaries` 检查依赖边界。

## 相关仓库与许可

- [Hikoo 主仓](https://github.com/hikoohq/hikoo) 提供产品总览与桌面发版。
- [Vortex of AI](https://github.com/hikoohq/vortex-of-ai) 提供桌面基座与插件运行时。
- 本仓采用 [AGPL-3.0-only](./LICENSE) 许可。
