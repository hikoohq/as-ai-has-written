[简体中文](./README.md) | English

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/hikoo/releases)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-green)](./LICENSE)

# As AI Has Written — Multi-Agent Collaboration Workbench

As AI Has Written is Hikoo's built-in collaboration plugin. Its workbench brings the chief secretary, project groups, and templates together so agents can work in the same workspace.

## Key Capabilities

- The chief secretary has its own persona (`SOUL.md`) and memory (`MEMORY.md`), handles work within its permissions, and requests approval where required. Connected messaging channels can route direct messages into a secretary session.
- Project groups support persistent chat, queued delivery, and receipts. Members exchange messages through authenticated MCP connections that identify the sender.
- Manage numbered documents, progress, org charts, and shared services and ports in the workspace.
- Hand off task context to another engine and reuse project team roles through collaboration templates.
- View usage from connected engines and the model gateway in the usage overview.

## Download & Install

Choose the installer for your operating system and architecture on [Hikoo Releases](https://github.com/hikoohq/hikoo/releases) or the [Hikoo download page](https://hikoohq.com/download). Choose the `Hikoo-` installer. As AI Has Written comes with the main app.

All six desktop apps are released through `hikoohq/hikoo`. This repository hosts the plugin source.

## Build from Source

Use Git, Node.js 22.12 or later, and pnpm 10.31.0. Start from this repository's root.

1. Check out the foundation next to this repository at the commit specified by `vortex.ref`. Skip cloning if the sibling checkout already exists.

   ```sh
   git clone https://github.com/hikoohq/vortex-of-ai.git ../vortex-of-ai
   git -C ../vortex-of-ai checkout --detach "$(cat vortex.ref)"
   ```

2. Install dependencies and build the foundation in the sibling `vortex-of-ai` directory.

   ```sh
   (cd ../vortex-of-ai && pnpm install --frozen-lockfile && pnpm run build)
   ```

3. Install dependencies and build the plugin and its UI assets in this repository.

   ```sh
   pnpm install --frozen-lockfile && pnpm run build
   ```

Run `pnpm run verify` for repository health, type and dependency boundary checks, and tests.

To run a step separately, use `pnpm run build` to build the plugin, `pnpm run typecheck` for type checking, `pnpm run test` for tests, or `pnpm run check:boundaries` for dependency boundary checks.

## Related Repositories & License

- [Hikoo](https://github.com/hikoohq/hikoo) hosts the product overview and desktop releases.
- [Vortex of AI](https://github.com/hikoohq/vortex-of-ai) supplies the desktop foundation and plugin runtime.
- This repository is licensed under [AGPL-3.0-only](./LICENSE).
