# AGENTS.md

本仓库是 QFlareBot 的 `slavemarket` QQ 群聊插件，运行在 Cloudflare Workers，存档在 D1。本文件只写改动时需要守住的约定；玩法和搭建步骤见 [README](README.md)。

## 开发与验收

- 将插件与 `QFlareBot` 克隆并排放置，先按 [README 的开发步骤](README.md#开发) 构建框架的 SDK 和 plugin-cli，再安装插件依赖。测试使用 `node:sqlite`，需要 Node 22.13 或更新版本；`src/` 面向 Workers，不引入 Node 内置模块。
- 改命令、按钮注册、面板配置或版本时，从 [入口](src/index.ts)、[配置](src/config.ts) 或 `package.json` 改起，再用 `npm run sync` 生成根目录 `manifest.json`。别手改生成清单，也别提交 `dist/`。发布版本同时检查 `package-lock.json` 的根包版本。
- 代码改动跑 `npm run typecheck`、`npm test`、`npm run build`，并按 [CI](.github/workflows/ci.yml) 校验构建清单与根目录清单一致。回归优先用 `@qqbot/sdk/testing` 加 [SQLite 测试替身](test/sqlite.ts)，用可控时间和随机源验证结果、写库行数和失败路径；SDK 模拟不等于 QQ 真机或 D1 验证。

## 玩法与存档

- **身份与期号**：插件名 `slavemarket` 决定 D1 表前缀，改名不是纯展示改动。玩家按群和 OpenID 隔离。换期更新群期号和榜单快照，旧玩家行在读取时投影成新一期；不要为了重置逐行改库。改换期或退群时，也要保住仍有效的轮盘防重复结算记录。入口见 [store.ts](src/store.ts) 与 [model.ts](src/model.ts)。
- **玩家写入**：命令结算走 [game.mutate](src/game.ts) → `savePlayers`，保留同一次写入里的期号和玩家版本校验；已经换期就中止，不拿旧快照重算。通过现有写回路径维护利息快照；结算用 `round2`，展示格式不参与金额计算或指令解析。
- **奖池与 SQL**：查询用 `{players}`、`{groups}`、`{pools}` 这类表名占位符和绑定参数。保持 `apiVersion: 1` 的兼容边界；不要假设有 `ctx.db.batch()`，也不要把多批写入或玩家结算和奖池入账视为原子操作。奖池入账失败时已完成的玩家结算不能当作失败让人重试。改结算时验证金额去向、并发重试和换期。

## 群聊交互

- **文案与编号**：默认沿用现有群聊文案和版式。只改文字时，保留玩法、消息顺序和条数，以及后续指令使用的市场编号和奴隶序号；不顺手改图片模板或按钮。`t2i` 保持可选，关闭出图或渲染失败时仍可用纯文字。打工的 `copywriting.json` 开销文案还参与取金额，别当作普通文案随意改数字。
- **按钮可退回打字**：改轮盘或重置时先读 [轮盘](src/commands/roulette.ts)、[重置](src/commands/reset.ts) 和 [QFlareBot 插件指南](https://qflarebot.github.io/plugin-guide#_4-回复消息)。保留不依赖按钮权限的文字路径；轮盘回调要核对群、点击者和有效期，防重复结算靠服务端，不靠客户端置灰。回归测载荷、回执和重复点击。
- **真实环境**：面板模拟事件不会把普通回复发给 QQ，但插件仍可能写真实 D1 或直接调用平台 API。测试重置、换期等写入用本地替身或明确指定的测试环境。

## 提交与发布

- 每次完成修改并验证通过后，在交付前提交本次任务的改动，不把无关文件混进提交。提交遵守仓库使用者的 `Co-Authored-By` 钩子要求；不要硬编码某次会话的模型名。
- 只在本次任务明确授权时推送。发布目标是 [illusionlie 的 fork](https://github.com/illusionlie/qflarebot-plugin-slavemarket) 的 `main`，不是 clown145 上游。
- 推送后按实际提交核对 GitHub Actions 结果。提交、推送、CI 和部署分别报告；推送成功不代表机器人已经更新。
