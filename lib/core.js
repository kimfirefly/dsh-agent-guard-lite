/**
 * dsh-agent-guard-lite —— 纯逻辑核心（不依赖任何 Harness 包，可离线自测）
 *
 * 这里装的是接单护栏的状态机与判定：
 *   - 工单袋（tickets）与状态流转
 *   - 接单规则（Fast Path 关键词 / Slow Path 语义条件）
 *   - 叫停记忆（归一化指纹与精确匹配）
 *   - 派活面板快照（先给人看）
 * 所有操作都写成函数：改状态 → 返回 { ok, message, data }。
 * 宿主半边（index.js）只负责把工具 / 命令 / 路由接到这些操作上。
 */

import { createHash, randomUUID } from "node:crypto";

/** 接单模式：observe = 仅观察（只记录不动手）；auto = 自动接单（进待人验收队列）。 */
export const MODES = ["observe", "auto"];
/** 模型能给出的三种判定。 */
export const DECISIONS = ["accept", "ignore", "dropped"];
/** 接单规则的增删查改。 */
export const RULE_OPS = ["list", "add", "remove", "toggle"];

/** 工单状态的中文标签。 */
export const STATE_LABELS = {
  evaluating: "评估中",
  would_accept: "本来会接（仅观察）",
  accepted: "待人验收",
  ignored: "已忽略",
  dropped: "已丢弃",
  done: "已验收",
  stopped: "已叫停"
};

/**
 * 面板排序：先给人看（需要人处理的排在最前）。
 * 同一档内按创建时间从早到晚——等得最久的先看。
 */
export const STATE_ORDER = ["accepted", "evaluating", "would_accept", "stopped", "ignored", "dropped", "done"];

/** 归一化请求文本：空白折叠 + 小写。叫停记忆按归一化后完全一致判定。 */
export function normalizeRequest(text) {
  return String(text ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
}

/** 请求指纹（归一化文本的 sha256 前 12 位）：面板上给人看的短标识。 */
export function fingerprintOf(text) {
  return createHash("sha256").update(normalizeRequest(text)).digest("hex").slice(0, 12);
}

/** 截断长文本，给面板和命令行用。 */
export function clip(text, max = 80) {
  const value = String(text ?? "").replace(/\s+/gu, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** 一份全新的全局状态。 */
export function emptyState() {
  return { version: 1, mode: "observe", rules: [], stops: [], sessions: {} };
}

/** 取某个会话的工单袋；没有就现开一个。 */
export function sessionOf(state, sessionId) {
  let session = state.sessions[sessionId];
  if (session === undefined) {
    session = { revision: 0, tickets: [] };
    state.sessions[sessionId] = session;
  }
  return session;
}

/** 工单对外形状（面板与模型看到的同一份）。 */
export function publicTicket(ticket) {
  return {
    id: ticket.id,
    title: ticket.title,
    source: ticket.source,
    state: ticket.state,
    stateLabel: STATE_LABELS[ticket.state] ?? ticket.state,
    decision: ticket.decision,
    reason: ticket.reason,
    ruleId: ticket.ruleId,
    silent: ticket.silent,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt
  };
}

/** 叫停条目对外形状。 */
export function publicStop(stop) {
  return {
    id: stop.id,
    request: clip(stop.request, 120),
    fingerprint: stop.fingerprint,
    reason: stop.reason,
    createdAt: stop.createdAt
  };
}

/** 接单规则对外形状。 */
export function publicRule(rule) {
  return {
    id: rule.id,
    name: rule.name,
    condition: rule.condition,
    keywords: rule.keywords,
    enabled: rule.enabled,
    source: rule.source
  };
}

/** 面板排序比较器：先按状态档位（未知状态排最后），再按创建时间。 */
export function compareTickets(left, right) {
  const leftRank = STATE_ORDER.indexOf(left.state);
  const rightRank = STATE_ORDER.indexOf(right.state);
  const a = leftRank < 0 ? STATE_ORDER.length : leftRank;
  const b = rightRank < 0 ? STATE_ORDER.length : rightRank;
  const rank = a - b;
  if (rank !== 0) return rank;
  return left.createdAt - right.createdAt;
}

/**
 * 生成一份派活面板快照：模式、计数、按优先级排好的工单、叫停记忆、接单规则。
 * 面板路由、命令、模型工具读的是同一份，保证两个调用方看到的是同一份状态。
 */
export function buildBoard(state, sessionId) {
  const session = state.sessions[sessionId] ?? { revision: 0, tickets: [] };
  const tickets = [...session.tickets].sort(compareTickets);
  const counts = {};
  for (const ticket of tickets) counts[ticket.state] = (counts[ticket.state] ?? 0) + 1;
  return {
    mode: state.mode,
    revision: session.revision,
    counts,
    pending: (counts.accepted ?? 0) + (counts.evaluating ?? 0) + (counts.would_accept ?? 0),
    tickets: tickets.map(publicTicket),
    stops: state.stops.map(publicStop),
    rules: state.rules.map(publicRule)
  };
}

/**
 * Fast Path：程序规则按关键词命中。
 * 只做确定性的关键词匹配（大小写不敏感、折叠空白）；
 * 语义判断留给模型（Slow Path），程序不猜。
 */
export function fastPathMatches(state, text) {
  const haystack = normalizeRequest(text);
  const matched = [];
  for (const rule of state.rules) {
    if (rule.enabled === false) continue;
    const keywords = Array.isArray(rule.keywords) ? rule.keywords : [];
    const hit = keywords.filter((keyword) => {
      const normalized = normalizeRequest(keyword);
      return normalized.length > 0 && haystack.includes(normalized);
    });
    if (hit.length > 0) matched.push({ id: rule.id, name: rule.name, keywords: hit });
  }
  return matched;
}

/**
 * 接单评估：登记一张工单，并交出「该由谁判、按什么判」。
 * 先查叫停记忆——被叫停过的活按归一化文本完全一致匹配，直接拒接，不登记。
 */
export function opTriage(state, sessionId, args) {
  const title = clip(args.title, 200);
  const body = String(args.body ?? "");
  const request = `${title}\n${body}`;
  const normalized = normalizeRequest(request);

  const stopped = state.stops.find((stop) => stop.normalized === normalized);
  if (stopped !== undefined) {
    return {
      ok: false,
      message: `这和用户刚刚叫停的请求一字不差，当成新工单接，等于把用户叫停的活又干一遍。已拒绝（指纹 ${stopped.fingerprint}）。`,
      data: { stopped: publicStop(stopped) }
    };
  }

  const session = sessionOf(state, sessionId);
  const now = Date.now();
  const ticket = {
    id: `tk-${randomUUID().slice(0, 8)}`,
    title,
    body: clip(body, 400),
    source: args.source ?? "unknown",
    state: "evaluating",
    decision: undefined,
    reason: undefined,
    ruleId: undefined,
    silent: false,
    createdAt: now,
    updatedAt: now
  };
  session.tickets.push(ticket);
  session.revision += 1;

  const mode = state.mode;
  const modeNote = mode === "observe"
    ? "当前是仅观察模式：你判定该接也只会记成「本来会接」，程序不会动手。"
    : "当前是自动接单模式：判定该接会进「待人验收」队列，动手仍受本机授权策略约束。";
  return {
    ok: true,
    message: `已登记工单 ${ticket.id}。请按接单规则判定该接/该忽略/该丢弃，然后调用 superagent verdict 提交判定。${modeNote}`,
    data: {
      ticket: publicTicket(ticket),
      fastPath: fastPathMatches(state, request),
      rules: state.rules.map(publicRule),
      mode
    }
  };
}

/**
 * 提交判定（模型的 Slow Path 结论）。
 * observe 模式下 accept 只落「本来会接」——模型说该做，程序不动手。
 * auto 模式下 accept 也只进入「待人验收」队列，最终执行仍由人确认。
 */
export function opVerdict(state, sessionId, args) {
  const session = sessionOf(state, sessionId);
  const ticket = session.tickets.find((entry) => entry.id === args.ticket_id);
  if (ticket === undefined) {
    return { ok: false, message: `没有这张工单：${args.ticket_id}。先用 superagent triage 登记。`, data: {} };
  }
  const decision = args.decision;
  if (!DECISIONS.includes(decision)) {
    return { ok: false, message: `判定只能是 ${DECISIONS.join(" / ")}。`, data: {} };
  }
  const now = Date.now();
  ticket.decision = decision;
  ticket.reason = clip(args.reason, 300);
  ticket.ruleId = args.rule_id;
  ticket.silent = args.silent === true;
  ticket.updatedAt = now;

  if (decision === "accept") {
    if (state.mode === "observe") {
      ticket.state = "would_accept";
      session.revision += 1;
      return {
        ok: true,
        message: `已记「本来会接」（仅观察模式，没动手）。工单 ${ticket.id} 留在面板上等人看。`,
        data: { ticket: publicTicket(ticket) }
      };
    }
    ticket.state = "accepted";
    session.revision += 1;
    return {
      ok: true,
      message: `已接单，进「待人验收」队列。干完把交付物说清楚，人来验收（工单 ${ticket.id}）。`,
      data: { ticket: publicTicket(ticket) }
    };
  }

  ticket.state = decision === "ignore" ? "ignored" : "dropped";
  session.revision += 1;
  return {
    ok: true,
    message: decision === "ignore"
      ? `已忽略 ${ticket.id}。`
      : `已丢弃 ${ticket.id}（复现不了 / 需要产品决策）。`,
    data: { ticket: publicTicket(ticket) }
  };
}

/** 记住一次叫停：原样再来也不接。重复登记幂等返回已有条目。 */
export function opStop(state, args) {
  const request = String(args.request ?? "").trim();
  if (request.length === 0) return { ok: false, message: "叫停记忆要记下被叫停的请求原文。", data: {} };
  const normalized = normalizeRequest(request);
  const existing = state.stops.find((stop) => stop.normalized === normalized);
  if (existing !== undefined) {
    return { ok: true, message: `这条已经在叫停记忆里了（指纹 ${existing.fingerprint}）。`, data: { stop: publicStop(existing) } };
  }
  const stop = {
    id: `st-${randomUUID().slice(0, 8)}`,
    request,
    normalized,
    fingerprint: fingerprintOf(request),
    reason: clip(args.reason, 200),
    createdAt: Date.now()
  };
  state.stops.push(stop);
  return { ok: true, message: `记住了（指纹 ${stop.fingerprint}）：这条以后原样再来也不接。`, data: { stop: publicStop(stop) } };
}

/** 撤销一次叫停：支持按叫停条目号、12 位指纹或请求原文匹配。 */
export function opResume(state, args) {
  const tokens = [args.stop_id, args.request]
    .filter((value) => value !== undefined && value !== null)
    .map((value) => String(value).trim())
    .filter((value) => value.length > 0);
  const normalizedTokens = tokens.map(normalizeRequest);
  const index = state.stops.findIndex((stop) =>
    tokens.some((token) => stop.id === token || stop.fingerprint === token)
    || normalizedTokens.some((normalized) => normalized.length > 0 && stop.normalized === normalized)
  );
  if (index < 0) return { ok: false, message: "叫停记忆里没有这一条。", data: {} };
  const [removed] = state.stops.splice(index, 1);
  return { ok: true, message: `已撤销叫停（指纹 ${removed.fingerprint}），这条可以再接。`, data: { stop: publicStop(removed) } };
}

/** 接单规则的增删查改。 */
export function opRule(state, args) {
  const op = args.op ?? "list";
  if (op === "list") {
    return { ok: true, message: `接单规则 ${state.rules.length} 条。`, data: { rules: state.rules.map(publicRule) } };
  }
  if (op === "add") {
    const ruleName = clip(args.name, 80);
    const condition = clip(args.condition, 400);
    if (ruleName.length === 0 || condition.length === 0) {
      return { ok: false, message: "加规则要给名字和接单条件。", data: {} };
    }
    const keywords = Array.isArray(args.keywords)
      ? args.keywords.map((keyword) => String(keyword).trim()).filter((keyword) => keyword.length > 0)
      : [];
    const rule = {
      id: `rl-${randomUUID().slice(0, 8)}`,
      name: ruleName,
      condition,
      keywords,
      enabled: true,
      source: "runtime"
    };
    state.rules.push(rule);
    return { ok: true, message: `已加规则「${rule.name}」。`, data: { rule: publicRule(rule) } };
  }
  if (op === "remove") {
    const index = state.rules.findIndex((rule) => rule.id === args.rule_id);
    if (index < 0) return { ok: false, message: "没有这条规则。", data: {} };
    const [removed] = state.rules.splice(index, 1);
    return { ok: true, message: `已删规则「${removed.name}」。`, data: { rule: publicRule(removed) } };
  }
  if (op === "toggle") {
    const rule = state.rules.find((entry) => entry.id === args.rule_id);
    if (rule === undefined) return { ok: false, message: "没有这条规则。", data: {} };
    rule.enabled = rule.enabled === false;
    return { ok: true, message: `规则「${rule.name}」现在${rule.enabled ? "启用" : "停用"}。`, data: { rule: publicRule(rule) } };
  }
  return { ok: false, message: `规则操作只能是 ${RULE_OPS.join(" / ")}。`, data: {} };
}

/** 切接单模式（人侧；面板与命令共用）。 */
export function opMode(state, args) {
  const mode = String(args.mode ?? "");
  if (!MODES.includes(mode)) return { ok: false, message: `模式只能是 ${MODES.join(" / ")}。`, data: {} };
  state.mode = mode;
  const note = mode === "observe"
    ? "仅观察：模型判定该接，程序只记「本来会接」，不动手。"
    : "自动接单：判定该接就进待人验收队列；动手仍受本机授权策略约束。";
  return { ok: true, message: `接单模式：${mode}。${note}`, data: { mode } };
}

/** 人侧对一张工单下结论：验收 / 丢弃 / 忽略。 */
export function opTicketAction(state, sessionId, args) {
  const action = String(args.action ?? "");
  const session = sessionOf(state, sessionId);
  const ticket = session.tickets.find((entry) => entry.id === args.ticket_id);
  if (ticket === undefined) return { ok: false, message: `没有这张工单：${args.ticket_id}。`, data: {} };
  const nextState = action === "verify" ? "done" : action === "drop" ? "dropped" : action === "ignore" ? "ignored" : undefined;
  if (nextState === undefined) return { ok: false, message: "工单动作只能是 verify / drop / ignore。", data: {} };
  ticket.state = nextState;
  ticket.updatedAt = Date.now();
  ticket.reason = args.reason ? clip(args.reason, 300) : ticket.reason;
  session.revision += 1;
  const label = nextState === "done" ? "已验收" : nextState === "dropped" ? "已丢弃" : "已忽略";
  return { ok: true, message: `工单 ${ticket.id} ${label}。`, data: { ticket: publicTicket(ticket) } };
}

/** 把派活面板渲染成给人看的文本（命令与路由共用同一份数据）。 */
export function renderBoardText(board) {
  const lines = [];
  lines.push("超级智能体 · 派活面板");
  lines.push(`模式：${board.mode === "observe" ? "仅观察（模型判定该接，程序只记录不动手）" : "自动接单（判定该接就进待人验收队列）"}`);
  lines.push(`待人处理：${board.pending}（待人验收 ${board.counts.accepted ?? 0} · 评估中 ${board.counts.evaluating ?? 0} · 本来会接 ${board.counts.would_accept ?? 0}）`);
  if (board.tickets.length === 0) {
    lines.push("（空）没有工单。");
  } else {
    for (const ticket of board.tickets) {
      const reason = ticket.reason ? ` — ${ticket.reason}` : "";
      lines.push(`[${ticket.stateLabel}] ${ticket.id} 「${ticket.title}」${reason}`);
    }
  }
  lines.push(`接单规则 ${board.rules.length} 条：${board.rules.map((rule) => `${rule.name}${rule.enabled ? "" : "（停用）"}`).join("、") || "（无）"}`);
  lines.push(`叫停记忆 ${board.stops.length} 条：${board.stops.map((stop) => stop.fingerprint).join("、") || "（无）"}`);
  return lines.join("\n");
}

/** 预置规则（来自 cordis.patch.yml 的 config.rules）转成内部形状。 */
export function seedRulesFromConfig(config) {
  const rules = Array.isArray(config?.rules) ? config.rules : [];
  return rules.map((rule, index) => ({
    id: typeof rule?.id === "string" && rule.id.length > 0 ? rule.id : `cfg-${index + 1}`,
    name: clip(rule?.name ?? `规则 ${index + 1}`, 80),
    condition: clip(rule?.condition ?? "", 400),
    keywords: Array.isArray(rule?.keywords) ? rule.keywords.map((keyword) => String(keyword).trim()).filter((keyword) => keyword.length > 0) : [],
    enabled: rule?.enabled !== false,
    source: "config"
  }));
}

/** 解析 `/superagent ...` 的参数。 */
export function parseCommand(rawInput) {
  const input = String(rawInput ?? "").trim();
  if (input.length === 0) return { kind: "board" };
  const parts = input.split(/\s+/u);
  const head = parts[0].toLowerCase();
  const rest = input.slice(parts[0].length).trim();
  switch (head) {
    case "board":
    case "list":
      return { kind: "board" };
    case "mode": {
      const mode = rest.toLowerCase();
      if (mode.length === 0) return { kind: "mode_show" };
      return { kind: "mode", mode };
    }
    case "accept":
    case "verify":
      return { kind: "ticket", action: "verify", ticket_id: rest };
    case "drop":
      return { kind: "ticket", action: "drop", ticket_id: rest };
    case "ignore":
      return { kind: "ticket", action: "ignore", ticket_id: rest };
    case "stop":
      return { kind: "stop", request: rest };
    case "resume":
      return { kind: "resume", request: rest };
    case "rules":
      return { kind: "rules" };
    case "rule": {
      const sub = rest.split(/\s+/u)[0]?.toLowerCase() ?? "";
      const tail = rest.slice(sub.length).trim();
      if (sub === "add") {
        const [ruleName, ...conditionParts] = tail.split(/\s*::\s*|\s+-\s+/u);
        return { kind: "rule_add", name: (ruleName ?? "").trim(), condition: conditionParts.join(" ").trim() };
      }
      if (sub === "remove") return { kind: "rule_remove", rule_id: tail };
      if (sub === "toggle") return { kind: "rule_toggle", rule_id: tail };
      return { kind: "rules" };
    }
    case "help":
      return { kind: "help" };
    default:
      return { kind: "unknown", head };
  }
}

/** `/superagent` 的用法说明。 */
export const COMMAND_USAGE = [
  "用法：/superagent [子命令]",
  "  （无参数）        看派活面板：先给人看的那批工单",
  "  mode observe|auto 切接单模式（observe = 只记录不动手）",
  "  verify <工单号>   验收通过",
  "  drop <工单号>     丢弃",
  "  ignore <工单号>   忽略",
  "  stop <请求原文>   记住：这条以后原样再来也不接",
  "  resume <条目号/指纹/原文> 撤销叫停",
  "  rules             看接单规则",
  "  rule add <名字> :: <接单条件>   加规则",
  "  rule remove <规则号> / rule toggle <规则号>"
].join("\n");
