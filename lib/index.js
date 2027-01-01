/**
 * dsh-agent-guard-lite —— 宿主半边（Cordis 插件入口）
 *
 * 提供三件事：
 *   1) 接单规则评估（triage）：Fast Path 程序关键词规则 + Slow Path 模型语义判定
 *      （插件本身不发起模型 HTTP 请求；triage 返回规则与命中情况，由宿主模型判语义后调 verdict）
 *   2) 派活面板（board）：优先展示需要人处理的工单（待人验收排最前）
 *   3) 叫停记忆（stop）：被叫停过的请求按归一化文本完全一致匹配，原样再来直接拒接
 *
 * 安全默认值：
 *   - 默认 mode = observe：模型判 accept 只落「本来会接」，不进入执行队列。
 *   - 即使切到 auto：accept 也只进入「待人验收」队列，插件自身不执行命令、不改代码、不调外部服务。
 *   - 沉默不等于同意：工单必须经模型 verdict 或人侧动作显式流转。
 *
 * 架构（一个操作、两个调用方）：
 *   纯逻辑在 lib/core.js；这里只做接线——
 *   模型侧 = 一个工具（superagent），人侧 = 一个命令（/superagent），
 *   面板侧 = 两条挂在 Connection /api 认证栅栏下的路由（浏览器同源 fetch 读板与操作）。
 *   依赖的 @deepseek-ai/dsh-tools 与 @deepseek-ai/dsh-commands/brand 由 DSH 宿主提供。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { CommandDefinitionId } from "@deepseek-ai/dsh-commands/brand";
import {
  COMMAND_USAGE,
  DECISIONS,
  MODES,
  RULE_OPS,
  buildBoard,
  opMode,
  opResume,
  opRule,
  opStop,
  opTicketAction,
  opTriage,
  opVerdict,
  parseCommand,
  renderBoardText,
  seedRulesFromConfig
} from "./core.js";

const name = "dsh-agent-guard-lite";
const inject = ["tools", "commands"];

/** 面板读板路由（GET）。 */
const BOARD_PATH = "/api/dsh-agent-guard-lite/board";
/** 面板动作路由（POST）：验收 / 丢弃 / 忽略 / 叫停 / 撤销叫停 / 切模式。 */
const ACTION_PATH = "/api/dsh-agent-guard-lite/action";

/* ── 持久化 ───────────────────────────────────────────────────────── */

/**
 * 状态文件读写。默认存 DSH_HOME/data/dsh-agent-guard-lite 下（没有 DSH_HOME 就退到临时目录），
 * 也可由插件 config.stateDir 指定目录。
 * 写盘失败不阻断流程——面板和工具都还有内存态可用。
 */
class StateStore {
  constructor(file) {
    this.file = file;
    this.state = null;
    this.pending = Promise.resolve();
  }

  /** 读一次；读不到或数据损坏就用空状态（并把预置规则灌进去、应用初始模式）。 */
  async load(seedRules, defaultMode = "observe") {
    let raw;
    try {
      raw = await readFile(this.file, "utf8");
    } catch {
      raw = undefined;
    }
    let parsed;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
    }
    const isRecord = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
    const persistedMode = isRecord && MODES.includes(parsed.mode) ? parsed.mode : undefined;
    const state = isRecord ? parsed : { version: 1, mode: "observe", rules: [], stops: [], sessions: {} };
    state.version = 1;
    state.mode = persistedMode ?? defaultMode;
    state.rules = Array.isArray(state.rules) ? state.rules : [];
    state.stops = Array.isArray(state.stops) ? state.stops : [];
    state.sessions = state.sessions !== null && typeof state.sessions === "object" && !Array.isArray(state.sessions) ? state.sessions : {};
    for (const rule of seedRules) {
      if (state.rules.some((entry) => entry.id === rule.id)) continue;
      state.rules.push(rule);
    }
    this.state = state;
    return state;
  }

  /** 原子写盘；串行化，失败只记不抛。 */
  save() {
    this.pending = this.pending.then(async () => {
      try {
        await mkdir(dirname(this.file), { recursive: true });
        const temp = `${this.file}.${process.pid}.tmp`;
        await writeFile(temp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
        await rename(temp, this.file);
      } catch (error) {
        console.warn("[dsh-agent-guard-lite] 状态写盘失败：", error instanceof Error ? error.message : String(error));
      }
    });
    return this.pending;
  }
}

/* ── 插件主体 ─────────────────────────────────────────────────────── */

/**
 * 挂载插件。
 * @param ctx - Cordis 上下文（tools / commands 服务，可选 connection 服务）。
 * @param config - 插件行配置（mode 初始模式 / rules 预置规则 / stateDir 状态目录）。
 */
export function apply(ctx, config = {}) {
  const seedRules = seedRulesFromConfig(config);
  const defaultMode = MODES.includes(config?.mode) ? config.mode : "observe";
  const stateDir = typeof config?.stateDir === "string" && config.stateDir.trim().length > 0
    ? config.stateDir.trim()
    : undefined;
  const home = process.env.DSH_HOME;
  const file = stateDir !== undefined
    ? join(stateDir, "state.json")
    : join(home ?? tmpdir(), "data", "dsh-agent-guard-lite", "state.json");
  const store = new StateStore(file);
  const ready = store.load(seedRules, defaultMode);

  /** 取当前状态；没读完就等读盘（读盘失败用空状态）。 */
  const state = async () => {
    if (store.state === null) await ready;
    return store.state;
  };

  /* ── 模型侧工具 ────────────────────────────────────────────────── */

  const TOOL_DESCRIPTION = [
    "接单护栏（Agent Guard Lite）的接单与派活控制台。",
    "收到没有明确指派给你、但看起来是任务的消息（issue、评论、报错转述）时：",
    "先 superagent triage 登记工单（程序规则 Fast Path 会先筛一遍，叫停记忆命中就直接拒接），",
    "再按接单规则自己判语义（Slow Path），最后 superagent verdict 提交 accept / ignore / dropped。",
    "仅观察模式下（默认）判定 accept 也只记「本来会接」，程序不动手；",
    "用户叫停过的活原样再来要拒绝接；不要为凑量接活。"
  ].join("\n");

  ctx.tools.register(defineTool({
    name: "superagent",
    description: TOOL_DESCRIPTION,
    parameters: {
      action: {
        type: "string",
        required: true,
        enum: ["triage", "verdict", "stop", "resume", "board", "rules"],
        description: "triage 登记工单并取接单条件；verdict 提交判定；stop 记住叫停；resume 撤销叫停；board 读派活面板；rules 管接单规则。"
      },
      title: { type: "string", description: "triage：工单标题（必填）。" },
      body: { type: "string", description: "triage：工单正文或用户原话。" },
      source: { type: "string", description: "triage：来源（issue / comment / chat 等）。" },
      ticket_id: { type: "string", description: "verdict：要判定的工单号（triage 返回）。" },
      decision: { type: "string", enum: DECISIONS, description: "verdict：判定结论。" },
      reason: { type: "string", description: "verdict：判定理由（会显示在派活面板上）。" },
      rule_id: { type: "string", description: "verdict / rules：命中的接单规则号。" },
      silent: { type: "boolean", description: "verdict：这条规则是否不发确认消息（仅记录标记）。" },
      request: { type: "string", description: "stop / resume：被叫停的请求原文。" },
      stop_id: { type: "string", description: "resume：叫停条目号或指纹。" },
      op: { type: "string", enum: RULE_OPS, description: "rules：对接单规则做什么。" },
      name: { type: "string", description: "rules add：规则名。" },
      condition: { type: "string", description: "rules add：接单条件（语义判定用）。" },
      keywords: { type: "array", description: "rules add：关键词（Fast Path 程序判定用）。" }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean", required: true },
          action: { type: "string", required: true },
          mode: { type: "string", required: true },
          message: { type: "string", required: true },
          data: { type: "object" }
        }
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }]
    },
    async execute(args, exec) {
      const sessionId = exec?.agent?.id ?? "global";
      const current = await state();
      let result;
      switch (args.action) {
        case "triage":
          result = opTriage(current, sessionId, args);
          break;
        case "verdict":
          result = opVerdict(current, sessionId, args);
          break;
        case "stop":
          result = opStop(current, args);
          break;
        case "resume":
          result = opResume(current, args);
          break;
        case "rules":
          result = opRule(current, args);
          break;
        case "board":
          result = { ok: true, message: renderBoardText(buildBoard(current, sessionId)), data: {} };
          break;
        default:
          result = { ok: false, message: `不认识的动作：${args.action}`, data: {} };
          break;
      }
      if (result.ok) await store.save();
      return {
        ok: result.ok,
        action: args.action,
        mode: current.mode,
        message: result.message,
        data: { ...result.data, board: buildBoard(current, sessionId) }
      };
    },
    presentCall: (args) => ({
      card: "generic",
      title: "接单护栏",
      kind: "other",
      rawInput: args.title ?? args.ticket_id ?? args.request ?? args.op ?? args.action
    })
  }));

  /* ── 人侧命令 ──────────────────────────────────────────────────── */

  ctx.commands.register({
    definitionId: CommandDefinitionId("dsh-agent-guard-lite"),
    name: "superagent",
    description: "接单护栏：派活面板 / 接单模式 / 接单规则 / 叫停记忆",
    input: {
      hint: "[board|mode <mode>|verify <工单号>|drop <工单号>|stop <原文>|resume <条目号/指纹/原文>|rules]",
      attachments: false
    },
    handler: async (invocation) => {
      const sessionId = invocation.agent?.id ?? "global";
      const command = parseCommand(invocation.rawInput);
      const current = await state();
      let result;
      switch (command.kind) {
        case "board":
          result = { ok: true, message: renderBoardText(buildBoard(current, sessionId)) };
          break;
        case "mode_show":
          result = {
            ok: true,
            message: `当前接单模式：${current.mode}。${current.mode === "observe" ? "仅观察——模型判定该接，程序只记录不动手。" : "自动接单——判定该接就进待人验收队列。"}`
          };
          break;
        case "mode":
          result = opMode(current, command);
          break;
        case "ticket":
          result = opTicketAction(current, sessionId, command);
          break;
        case "stop":
          result = opStop(current, command);
          break;
        case "resume":
          result = opResume(current, { stop_id: command.request, request: command.request });
          break;
        case "rules":
          result = opRule(current, { op: "list" });
          break;
        case "rule_add":
          result = opRule(current, { op: "add", name: command.name, condition: command.condition });
          break;
        case "rule_remove":
          result = opRule(current, { op: "remove", rule_id: command.rule_id });
          break;
        case "rule_toggle":
          result = opRule(current, { op: "toggle", rule_id: command.rule_id });
          break;
        case "help":
          result = { ok: true, message: COMMAND_USAGE };
          break;
        default:
          result = { ok: false, message: `不认识的子命令：${command.head}\n${COMMAND_USAGE}` };
          break;
      }
      if (result.ok) await store.save();
      return result.ok ? { kind: "success", text: result.message } : { kind: "error", text: result.message };
    }
  });

  /* ── 面板路由（Connection /api 认证栅栏内） ────────────────────── */

  ctx.inject(["connection"], (c) => {
    const register = c.get("connection")?.fetch?.register;
    if (typeof register !== "function") return;

    /** 读板。 */
    const boardRoute = {
      path: BOARD_PATH,
      methods: ["GET"],
      requestBody: "buffered",
      fetch: async (request) => {
        const sessionId = new URL(request.url).searchParams.get("session") ?? "global";
        const current = await state();
        return Response.json(
          { ok: true, value: buildBoard(current, sessionId) },
          { headers: { "cache-control": "no-store" } }
        );
      }
    };

    /** 人侧动作：验收 / 丢弃 / 忽略 / 叫停 / 撤销叫停 / 切模式。 */
    const actionRoute = {
      path: ACTION_PATH,
      methods: ["POST"],
      requestBody: "buffered",
      fetch: async (request) => {
        let body;
        try {
          body = await request.json();
        } catch {
          return Response.json(
            { ok: false, error: { code: "bad-request", message: "body is not JSON" } },
            { status: 400, headers: { "cache-control": "no-store" } }
          );
        }
        const sessionId = typeof body?.sessionId === "string" && body.sessionId.length > 0 ? body.sessionId : "global";
        const action = typeof body?.action === "string" ? body.action : "";
        const current = await state();
        let result;
        switch (action) {
          case "verify":
          case "drop":
          case "ignore":
            result = opTicketAction(current, sessionId, { action, ticket_id: body?.ticketId });
            break;
          case "stop":
            result = opStop(current, { request: body?.request, reason: body?.reason });
            break;
          case "resume":
            result = opResume(current, { stop_id: body?.stopId, request: body?.request });
            break;
          case "mode":
            result = opMode(current, { mode: body?.mode });
            break;
          default:
            result = { ok: false, message: `不认识的动作：${action}` };
            break;
        }
        if (result.ok) await store.save();
        return Response.json(
          {
            ok: result.ok,
            value: result.ok ? result.message : undefined,
            error: result.ok ? undefined : { code: "rejected", message: result.message },
            board: buildBoard(current, sessionId)
          },
          { status: result.ok ? 200 : 400, headers: { "cache-control": "no-store" } }
        );
      }
    };

    for (const route of [boardRoute, actionRoute]) {
      c.effect(() => {
        const dispose = register(route);
        return () => {
          void Promise.resolve().then(() => dispose()).catch(() => {});
        };
      }, `superagent: ${route.path}`);
    }
  });
}

export { name, inject };
