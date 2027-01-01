# dsh-agent-guard-lite

面向 **DeepSeek Harness (DSH)** 的轻量接单护栏与「先人后机」派活队列插件。

> 社区插件声明：本项目为独立维护的开源插件，与 DeepSeek 或任何厂商均无隶属、背书或赞助关系。

它提供三件事：

1. **接单规则评估（Fast Path + Slow Path）**：确定性的程序关键词规则 + 宿主模型的语义判定。
2. **派活面板（board）**：优先展示需要人处理的工单；同一套状态同时暴露给模型工具、`/superagent` 命令、HTTP 路由和输入框上方的浏览器窄面板。
3. **叫停记忆（stop memory）**：被用户明确叫停的请求，原样再次提交时直接拒接。

## 安全默认值：仅观察（observe-only）

插件默认运行在 `mode: observe`：

- 在 `observe` 模式下，模型提交 `accept` 只会把工单标成 `would_accept`（「本来会接」），**不会**进入 `accepted`（待人验收）队列。
- 切到 `auto` 模式后，`accept` 也只是进入 `accepted`（待人验收）队列。**即使在 `auto` 模式下，本插件自身也绝不执行 shell 命令、不修改代码、不派生子智能体、不调用任何外部服务。** 它是接单账本和待人验收队列，不是自动执行器。工单只有人显式执行 `verify`（面板按钮或 `/superagent verify <工单号>`）才会变成 `done`。
- 沉默不等于同意：工单登记后处于 `evaluating`，必须调用 `verdict` 或人侧动作才会流转状态。

为什么不建议一上来关掉 observe-only？先在真实流量上开着 `observe` 观察关键词噪音和模型判定质量，确认规则靠谱后再切 `auto`。直接开 `auto` 容易让粗糙规则把「待人验收」队列塞满无关项。模式随时可以改回：面板「切模式」按钮或 `/superagent mode observe` 均可。

## 双轨判定到底怎么工作（Slow Path 的真实含义）

**本插件内部没有 LLM 客户端，自己从不通过 HTTP 调用模型接口**，也没有任何 API Key 或模型端点配置。

- **Fast Path（程序规则）**：`fastPathMatches` 在折叠空白后的 `标题 + "\n" + 正文` 文本上做**大小写不敏感的子串匹配**（只用启用状态的规则 `keywords`）。它只汇报命中了哪些关键词，**不会**仅凭关键词命中就自动接单。
- **Slow Path（宿主模型语义判定）**：
  1. 宿主模型调用 `superagent` 工具，`action: "triage"`，传入 `title`、`body`（可选）和 `source`（可选）。
  2. 插件先查叫停记忆：若归一化后与已叫停条目**完全一致**，直接返回 `ok: false`，**不创建工单**。
  3. 否则创建一张 `evaluating` 状态的工单（按调用方会话 id 隔离），返回 `fastPath` 命中、启用规则列表（含自然语言 `condition`）和当前 `mode`。
  4. 宿主模型阅读这些 `condition` 条件自行做语义判断，再调用 `superagent` 工具提交 `action: "verdict"`、`ticket_id`、`decision`（`accept` / `ignore` / `dropped`）和 `reason`。
  5. 插件把判定写入状态机并落盘。由于 Slow Path 依赖模型自觉按工具流程回调 `verdict`，模型是否遵循提示词属于宿主模型行为，单元测试无法保证。

### 叫停记忆的边界（精确匹配，不是语义模糊匹配）

- 叫停记忆是**全局**的（跨会话共享）；工单是按**会话**隔离的。
- 归一化规则：连续空白折叠成单个空格、去首尾空白、转小写；面板展示 SHA-256 前 12 位十六进制作为指纹。
- `triage` 比较的是 `标题 + "\n" + 正文` 归一化后的完整字符串与叫停原文的归一化字符串是否相等：
  - 叫停 `"fix login"` 会拦住 `title: "fix login"`（也会拦住 `title: "Fix"`、`body: "login"`）。
  - 但**不会**拦住 `title: "fix login"`、`body: "on mobile"`（多了正文）或改写措辞后的近似请求。这是刻意保守设计：近似拦截可能误杀正当的后续工作。
- 同一归一化文本重复 `stop` 幂等返回已有条目，不会重复堆积。
- `resume` 支持按叫停条目号（`st-...`）、12 位指纹或请求原文撤销。

### 面板排序规则

按 `STATE_ORDER` 排序：

1. `accepted`（待人验收——仅 `auto` 模式可达）
2. `evaluating`（评估中）
3. `would_accept`（本来会接，仅观察模式下的 accept）
4. `stopped`（`STATE_LABELS` 中预留的标签；当前操作函数不会把工单置成此状态）
5. `ignored`（已忽略）
6. `dropped`（已丢弃）
7. `done`（已验收）

同档按 `createdAt` 从早到晚（等得最久的在前）；未知状态排在所有已知状态之后。面板 `pending`（待人处理）计数 = `accepted + evaluating + would_accept`。

## 宿主兼容范围与外部依赖

`package.json` 中的 `dsh.compatibility.dshReleases` 沿用了源包的声明：标记 `0.2.0-rc.2` 为兼容。**本次打包只做了离线单元测试（Node v24.24.0 实测通过，`engines.node` 要求 `>= 20`），没有挂载到运行中的 DSH 实例上联测。** DSH 预发布版本之间内部接口可能变动，使用前请对照你所用版本核实下列接口。

宿主需要提供：

- **Cordis 插件生命周期约定**：命名导出 `apply(ctx, config)`、`name`（值为 `"dsh-agent-guard-lite"`）和 `inject`（`["tools", "commands"]`）。
- **必需的 Cordis 服务与宿主包**：
  - `ctx.tools.register(...)`：注册模型工具；`lib/index.js` 静态导入 `@deepseek-ai/dsh-tools` 的 `defineTool`。
  - `ctx.commands.register(...)`：注册斜杠命令；`lib/index.js` 静态导入 `@deepseek-ai/dsh-commands/brand` 的 `CommandDefinitionId`。
  - 这两个 `@deepseek-ai/*` 包由 **DSH 宿主运行时提供**，未写进本包 `dependencies`（本包零 npm 第三方运行时依赖），也不需要为跑 `npm test` 去安装。但它们必须在 DSH 加载插件时能被 Node 模块解析找到。
- **面板路由依赖的可选服务 `connection`**：`apply` 会调用 `ctx.inject(["connection"], ...)`。仅当 `c.get("connection")?.fetch?.register` 是函数时才注册：
  - `GET /api/dsh-agent-guard-lite/board?session=<会话id>`
  - `POST /api/dsh-agent-guard-lite/action`（JSON 体 `{ sessionId, action, ... }`，`action` 可取 `verify` / `drop` / `ignore` / `stop` / `resume` / `mode`）

  路由对象采用宿主约定的形状（`methods`、`requestBody: "buffered"`、`fetch(request)` 返回 `Response.json(...)`）。鉴权完全依赖宿主 `connection` 的 `/api` 认证栅栏，插件自身**不实现额外鉴权**。若没有 `connection` 或 `fetch.register`，插件会跳过路由注册，模型工具和斜杠命令仍正常工作，但浏览器面板读不到数据。
- **浏览器客户端（`lib/client.js`）**：
  - 使用 DSH Web 模块加载器全局对象 `window.__ModuleLoader__.load({ id, factory })`，并要求工厂函数里的 `require("react")` 能拿到宿主提供的 React。
  - 使用客户端服务 `ctx.locale.register` 和 `ctx.slots.inject` / `ctx.slots.register`，挂在插槽 `"conversation.input.dock"` 上；对应 `package.json` 里的 `dsh.client` 声明（`platform: "web"`、`immediately: true`、`inject: ["@deepseek-ai/dsh-client-locale", "@deepseek-ai/dsh-client-ui-conversation"]`）。
  - 样式引用 `--dsw-` 前缀的宿主 CSS 变量。面板每 5 秒轮询一次读板路由（页面隐藏 `document.hidden` 时跳过），展开时最多显示前 8 条工单。
  - 若你的 DSH 版本改了插槽名、主题变量或模块加载器全局对象，需要相应调整 `lib/client.js`。
- **Node 运行时**：`>= 20`（用到 `node:crypto`、`node:fs/promises` 以及全局 `Response.json` 等 Node 20 内置能力）。

## 安装方式

DSH 不同预发布版本的插件目录结构与命令行参数可能不同，请以你所用 DSH 版本的插件文档为准。修改宿主任何配置文件前请先备份。与本仓库自带文件对应的两种通用接法：

### 方式 A：通过 Cordis patch 配置插入（`cordis.patch.yml`）

1. 把本包放到 DSH 宿主的 Node 模块解析路径能找到的位置（保证 `main` 指向的 `lib/index.js` 能加载，且其中的 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-commands/brand` 能从宿主解析到）。如果 DSH 从自己的 `node_modules` 按包名解析插件，把本目录链接或复制为宿主可解析的 `dsh-agent-guard-lite` 即可（宿主导入的包由宿主本身提供，无需为本包额外 `npm install` 第三方依赖）。
2. 将本包 `cordis.patch.yml` 的插入项合并进你的 Cordis patch 配置（若使用支持 `dsh.bundle.patch` 的 bundle 加载器，也可让它直接引用本包的 `./cordis.patch.yml`）：

   ```yaml
   - insert:
       - id: dsh-agent-guard-lite
         name: dsh-agent-guard-lite
         config:
           mode: observe
           rules: []
   ```

   `name` 为包名时，Cordis/DSH 一般按 Node 包解析规则找入口 `lib/index.js`。若你的 Cordis/DSH 版本支持在 `name` 直接写本地相对/绝对路径，也可按该版本约定填写本地路径（不建议把含个人目录信息的路径提交进公开仓库）。

### 方式 B：通过 `package.json` 的 `dsh` 元数据（bundle 加载方式）

若你的 DSH 版本通过 `package.json` 的 `dsh` 字段发现插件：

- `dsh.bundle.patch` 指向 `./cordis.patch.yml`，负责插入宿主半边插件行。
- `dsh.client` 声明浏览器半边加载 `./client`（`exports` 映射到 `./lib/client.js`），在 `web` 平台立即加载，并声明依赖 `dsh-client-locale` 与 `dsh-client-ui-conversation`。

安装后重启或重载 DSH 宿主/插件运行时。可执行 `/superagent` 查看面板，或让模型用 `superagent` 工具（`action: "board"`）验证宿主半边是否已挂载。

## 配置项说明

配置写在插件行的 `config` 下（见 `cordis.patch.yml`）：

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `mode` | `"observe" \| "auto"` | `"observe"` | **初始**模式：仅在 `state.json` 中不存在合法持久化模式（例如首次运行或状态文件损坏）时生效。一旦状态已保存，重启后优先沿用持久化模式（包括面板或 `/superagent mode` 切换后的结果）。非法值回退为 `"observe"`。 |
| `rules` | 数组 | `[]` | 预置规则：`{ id?, name, condition, keywords?, enabled? }`。未写 `id` 自动生成 `cfg-1`、`cfg-2`…；`enabled` 默认 `true`。启动时按 `id` 合并：已存在于状态文件中的同 `id` 规则保留原样，缺少的预置规则追加进去。`keywords` 走 Fast Path，`condition` 交给模型做 Slow Path。 |
| `stateDir` | 字符串 | 不设置 | `state.json` 的存放目录。未设置时默认存到 `$DSH_HOME/data/dsh-agent-guard-lite/state.json`（若环境变量 `DSH_HOME` 未设置，退到系统临时目录下的 `data/dsh-agent-guard-lite/state.json`）。 |

运行时通过工具 `rules` 动作或 `/superagent rule add` 添加的规则也会写入 `state.json`（`source` 为 `"runtime"`）。

持久化采用串行化原子写（先写临时文件再 `rename`）。写盘失败只打印 `console.warn`，内存状态继续为工具、命令和路由提供读写。

## 使用方法

### 模型工具：`superagent`

| `action` | 参数 | 作用 |
|---|---|---|
| `triage` | `title`、`body?`、`source?` | 查叫停记忆并登记评估工单，返回 Fast Path 命中和规则列表。 |
| `verdict` | `ticket_id`、`decision`（`accept`/`ignore`/`dropped`）、`reason?`、`rule_id?`、`silent?` | 提交模型判定。`silent` 只作为元数据记在工单上，本身不会让宿主闭嘴不发消息。 |
| `stop` | `request`、`reason?` | 添加全局叫停条目（按归一化文本幂等）。注意工具侧 `triage` 拼接的是 `标题\n正文`，若用工具 `stop` 拦截带正文的工单，需保证原文一致。 |
| `resume` | `stop_id?`（条目号或指纹）和/或 `request`（原文） | 撤销匹配的叫停条目。 |
| `board` | — | 返回渲染好的面板文本，`data.board` 里附结构化面板快照。 |
| `rules` | `op`（`list`/`add`/`remove`/`toggle`）、`rule_id?`、`name?`、`condition?`、`keywords?` | 管理运行时规则。 |

### 人侧命令：`/superagent`

- `/superagent` 或 `/superagent board`：查看派活面板。
- `/superagent mode`：查看当前模式；`/superagent mode observe|auto`：切换模式。
- `/superagent verify <工单号>`（或 `accept`）：验收通过；`drop <工单号>`：丢弃；`ignore <工单号>`：忽略。
- `/superagent stop <请求原文>`：加入叫停记忆。
- `/superagent resume <条目号、指纹或原文>`：撤销叫停。
- `/superagent rules`：看规则；`/superagent rule add <名字> :: <接单条件>`：加规则；`/superagent rule remove <规则号>` / `rule toggle <规则号>`：删除/启停。
- `/superagent help`：查看用法。

## 运行测试

要求：Node.js `>= 20`（已在 Node `v24.24.0` 实测）。**不依赖任何第三方测试框架，也无需 `npm install` 第三方包。**

```sh
npm test
```

`npm test` 执行 `node --test test/*.test.mjs`（Node 20+ 原生支持为 `--test` 展开该通配符）。

离线覆盖范围（测试全程零外部网络请求；核心测试不写任何文件，宿主路由联测如需写盘也仅写系统临时目录并清理）：

- `test/core.test.mjs`：保留原有 7 个单元测试（仅观察模式 accept、自动接单进待人验收、叫停拒接与撤销、关键词 Fast Path 与规则启停、面板待人优先排序、人侧验收/丢弃、命令解析）。
- `test/safety.test.mjs`：默认 observe-only 下用抛错的 `fetch` 替身证明核心流程零网络调用；`auto` 模式仍需人 `verify` 才到 `done`；叫停归一化/幂等/按指纹或条目号或原文撤销/近似改写不误拦边界；纯空白关键词不误命中；非法判定、非法模式、非法动作不改状态；未知状态排最后；配置预置规则字段归一化。
- `test/client.test.mjs`：用 mock React、`locale`、`slots` 离线加载 `lib/client.js`，验证中英文字典键集一致、`conversation.input.dock` 插槽注册、面板与报错态渲染，以及按钮触发的 `fetch`（全部被内存 stub 拦截，不建真实连接）打到与 `lib/index.js` 一致的同源相对路由。
- `test/hygiene.test.mjs`：检查全仓 UTF-8 无 BOM、CR 字节为 0、无本机盘符绝对路径与内部敏感词、无 `node_modules` 或 `__pycache__` 目录、包元数据字段和 CI 文件存在性。

**尚未联测验证的部分**（本次 staging 构建未执行）：

- 在真实运行的 DSH/Cordis 进程（包括 `0.2.0-rc.2`）中挂载加载。
- `defineTool` 的 `parameters` / `output` schema 定义与特定已安装版本 `@deepseek-ai/dsh-tools` 校验器、`CommandDefinitionId` 品牌函数的真实兼容性。
- 宿主真实 `connection.fetch.register` 的路由挂载与鉴权栅栏行为。
- 浏览器端在 DSH 生产版 React、CSS 变量与真实 `conversation.input.dock` 插槽下的渲染效果。
- 真实模型的 Slow Path 语义判定准确率（插件本身不调模型 API，因此无需也无法在单测里 mock HTTP 模型接口）。

## CI 位置说明

GitHub Actions 工作流文件放在 `ci/test.yml`（在 `ubuntu-latest` 上跑 Node `20` 和 `22` 矩阵，执行 `npm test`），刻意不放在 `.github/workflows/` 下。若要在你的仓库启用 CI，复制过去即可：

```sh
mkdir -p .github/workflows
cp ci/test.yml .github/workflows/test.yml
```

## License

MIT — Copyright (c) 2027 kimfirefly，详见 `LICENSE`。
