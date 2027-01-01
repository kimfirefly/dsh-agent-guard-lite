import test from "node:test";
import assert from "node:assert/strict";
import {
  MODES,
  buildBoard,
  clip,
  compareTickets,
  emptyState,
  fastPathMatches,
  fingerprintOf,
  normalizeRequest,
  opMode,
  opResume,
  opRule,
  opStop,
  opTicketAction,
  opTriage,
  opVerdict,
  parseCommand,
  seedRulesFromConfig
} from "../lib/core.js";

const SESSION = "safety-test";

test("默认配置为 observe-only：模型 accept 不进入执行队列，核心流程零外部请求", (t) => {
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (...args) => {
    networkCalls += 1;
    throw new Error(`unexpected network call: ${String(args[0])}`);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  assert.deepEqual(MODES, ["observe", "auto"]);
  const state = emptyState();
  assert.equal(state.mode, "observe");

  const triage = opTriage(state, SESSION, { title: "Fix typo", body: "button label", source: "issue" });
  assert.equal(triage.data.mode, "observe");
  assert.deepEqual(triage.data.fastPath, []);

  const verdict = opVerdict(state, SESSION, {
    ticket_id: triage.data.ticket.id,
    decision: "accept",
    reason: "looks right",
    silent: true
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.data.ticket.state, "would_accept");
  const board = buildBoard(state, SESSION);
  assert.equal(board.counts.accepted ?? 0, 0);
  assert.equal(board.counts.would_accept, 1);

  opStop(state, { request: "do not touch this" });
  opResume(state, { request: "do not touch this" });
  opRule(state, { op: "add", name: "rule", condition: "cond", keywords: ["k"] });
  assert.equal(networkCalls, 0, "core state machine must never perform network calls");
});

test("auto 模式只进待人验收队列，仍需人侧 verify 才标为完成", () => {
  const state = emptyState();
  assert.equal(opMode(state, { mode: "auto" }).ok, true);
  const triage = opTriage(state, SESSION, { title: "Fix typo" });
  const verdict = opVerdict(state, SESSION, { ticket_id: triage.data.ticket.id, decision: "accept" });
  assert.equal(verdict.data.ticket.state, "accepted");
  assert.notEqual(verdict.data.ticket.state, "done");
  const done = opTicketAction(state, SESSION, { action: "verify", ticket_id: triage.data.ticket.id });
  assert.equal(done.data.ticket.state, "done");
});

test("叫停记忆：折叠空白与大小写归一化后精确匹配，幂等去重", () => {
  const state = emptyState();
  const first = opStop(state, { request: "  Fix   LOGIN\nBug  " });
  assert.equal(first.ok, true);
  const second = opStop(state, { request: "fix login bug" });
  assert.equal(second.ok, true);
  assert.equal(second.data.stop.id, first.data.stop.id);
  assert.equal(state.stops.length, 1);

  const blocked = opTriage(state, SESSION, { title: "fix login", body: "BUG" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.data.stopped.fingerprint, first.data.stop.fingerprint);
  assert.equal(state.sessions[SESSION], undefined);

  const paraphrase = opTriage(state, SESSION, { title: "fix login", body: "on mobile" });
  assert.equal(paraphrase.ok, true, "叫停记忆是精确匹配，近似改写不自动拦截");

  assert.equal(opStop(state, { request: "   " }).ok, false);
  assert.equal(opResume(state, { request: "not in memory" }).ok, false);
});

test("叫停记忆：支持按指纹、条目号或原文撤销，撤销后可重新接单", () => {
  const state = emptyState();
  const a = opStop(state, { request: "task alpha" }).data.stop;
  opStop(state, { request: "task beta" });

  assert.equal(opResume(state, { request: a.fingerprint }).ok, true);
  assert.equal(state.stops.length, 1);

  assert.equal(opResume(state, { stop_id: state.stops[0].id }).ok, true);
  assert.equal(state.stops.length, 0);

  opStop(state, { request: "  Task   Gamma " });
  assert.equal(opResume(state, { request: "task gamma" }).ok, true);

  const text = "  Redo   Clean Build ";
  opStop(state, { request: text });
  assert.equal(normalizeRequest(text), "redo clean build");
  assert.equal(fingerprintOf(text), fingerprintOf("redo clean build"));
});

test("Fast Path 边界：大小写不敏感、停用跳过、纯空白关键词不误命中全部文本", () => {
  const state = emptyState();
  state.rules.push(
    { id: "r1", name: "crash", condition: "semantic crash triage", keywords: ["Crash", "  "], enabled: true },
    { id: "r2", name: "off", condition: "disabled rule", keywords: ["crash"], enabled: false },
    { id: "r3", name: "nokeys", condition: "no keywords", keywords: "not-a-list", enabled: true }
  );
  const hits = fastPathMatches(state, "APP CRASHED on startup");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, "r1");
  assert.deepEqual(hits[0].keywords, ["Crash"]);
  assert.deepEqual(fastPathMatches(state, "unrelated text"), []);
  assert.deepEqual(fastPathMatches(state, ""), []);
});

test("规则管理与预置规则边界输入", () => {
  assert.deepEqual(seedRulesFromConfig(undefined), []);
  assert.deepEqual(seedRulesFromConfig({ rules: "bad" }), []);
  const seeded = seedRulesFromConfig({
    rules: [
      { name: "  named  ", condition: "c", keywords: [" a ", "", 42] },
      { id: "custom", name: "off", condition: "c2", enabled: false }
    ]
  });
  assert.equal(seeded[0].id, "cfg-1");
  assert.equal(seeded[0].name, "named");
  assert.deepEqual(seeded[0].keywords, ["a", "42"]);
  assert.equal(seeded[0].enabled, true);
  assert.equal(seeded[0].source, "config");
  assert.equal(seeded[1].id, "custom");
  assert.equal(seeded[1].enabled, false);

  const state = emptyState();
  assert.equal(opRule(state, { op: "add", name: "only-name", condition: "" }).ok, false);
  assert.equal(opRule(state, { op: "bogus" }).ok, false);
  assert.equal(opRule(state, { op: "remove", rule_id: "missing" }).ok, false);
  assert.equal(opRule(state, { op: "toggle", rule_id: "missing" }).ok, false);
  assert.equal(state.rules.length, 0);
});

test("非法判定、非法模式与非法工单动作不改变现有状态", () => {
  const state = emptyState();
  assert.equal(opVerdict(state, SESSION, { ticket_id: "missing", decision: "accept" }).ok, false);
  const triage = opTriage(state, SESSION, { title: "t" });
  const id = triage.data.ticket.id;
  assert.equal(opVerdict(state, SESSION, { ticket_id: id, decision: "maybe" }).ok, false);
  assert.equal(state.sessions[SESSION].tickets[0].state, "evaluating");
  assert.equal(opMode(state, { mode: "yolo" }).ok, false);
  assert.equal(state.mode, "observe");
  assert.equal(opTicketAction(state, SESSION, { action: "execute", ticket_id: id }).ok, false);
  assert.equal(state.sessions[SESSION].tickets[0].state, "evaluating");
  assert.equal(opTicketAction(state, SESSION, { action: "verify", ticket_id: "missing" }).ok, false);
});

test("面板排序边界：未知状态排最后，同档按创建时间升序", () => {
  const ordered = [
    { state: "mystery", createdAt: 1 },
    { state: "done", createdAt: 1 },
    { state: "accepted", createdAt: 50 },
    { state: "accepted", createdAt: 10 }
  ].sort(compareTickets);
  assert.deepEqual(ordered.map((item) => `${item.state}@${item.createdAt}`), [
    "accepted@10",
    "accepted@50",
    "done@1",
    "mystery@1"
  ]);
});

test("命令解析与文本截断的边界输入", () => {
  assert.deepEqual(parseCommand(null), { kind: "board" });
  assert.deepEqual(parseCommand("   "), { kind: "board" });
  assert.deepEqual(parseCommand("MODE Observe"), { kind: "mode", mode: "observe" });
  assert.deepEqual(parseCommand("bogus arg"), { kind: "unknown", head: "bogus" });
  assert.deepEqual(parseCommand("resume st-123"), { kind: "resume", request: "st-123" });
  assert.equal(clip("  a   b  ", 80), "a b");
  assert.equal(clip("abcdef", 4), "abc…");
  assert.equal(normalizeRequest(null), "");
});
