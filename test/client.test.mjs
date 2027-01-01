import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const clientSource = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
const serverSource = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");

function createFakeReact(stateOverrides = []) {
  let cursor = 0;
  return {
    reset() {
      cursor = 0;
    },
    createElement(type, props, ...children) {
      const merged = { ...(props ?? {}) };
      const rawChildren = children.length > 0 ? children : (merged.children !== undefined ? [merged.children] : []);
      merged.children = rawChildren.flat(Infinity).filter((c) => c !== null && c !== undefined);
      return { type, props: merged };
    },
    useState(initial) {
      const index = cursor++;
      const value = index < stateOverrides.length ? stateOverrides[index] : initial;
      return [value, () => {}];
    },
    useCallback(fn) {
      return fn;
    },
    useEffect() {
      // Offline tests do not run polling timers or effects.
    }
  };
}

function walkElements(node, visit) {
  if (node === null || node === undefined || typeof node !== "object") return;
  visit(node);
  const children = node.props?.children;
  if (Array.isArray(children)) {
    for (const child of children) walkElements(child, visit);
  }
}

test("浏览器面板模块：注册字典与 conversation.input.dock 插槽，动作走同源约定路由", async (t) => {
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  let loaded = null;
  const fetchCalls = [];

  globalThis.window = {
    __ModuleLoader__: {
      load(entry) {
        loaded = entry;
      }
    }
  };
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init });
    return {
      async json() {
        return {
          ok: true,
          value: { mode: "observe", pending: 0, counts: {}, tickets: [], stops: [], rules: [] },
          board: { mode: "observe", pending: 0, counts: {}, tickets: [], stops: [], rules: [] }
        };
      }
    };
  };
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  });

  await import("../lib/client.js");
  assert.ok(loaded, "client.js should register through window.__ModuleLoader__.load");
  assert.equal(loaded.id, "dsh-agent-guard-lite");

  const sampleBoard = {
    mode: "observe",
    pending: 1,
    counts: { would_accept: 1 },
    tickets: [{ id: "tk-1", title: "Sample ticket", state: "would_accept", stateLabel: "本来会接（仅观察）", reason: "r" }],
    stops: [],
    rules: []
  };

  const fakeReact = createFakeReact([sampleBoard, null, false, true]);
  const plugin = loaded.factory((pkg) => {
    assert.equal(pkg, "react");
    return fakeReact;
  });
  assert.deepEqual(plugin.inject, ["slots", "locale"]);

  const registeredDicts = [];
  const effects = [];
  let slotName = null;
  let slotMeta = null;
  let slotComponent = null;
  const ctx = {
    effect(fn, label) {
      effects.push(label);
      return fn();
    },
    locale: {
      register(ns, dicts) {
        registeredDicts.push({ ns, dicts });
      }
    },
    slots: {
      inject(name, cb) {
        slotName = name;
        return cb();
      },
      register(meta, component) {
        slotMeta = meta;
        slotComponent = component;
      }
    }
  };
  plugin.apply(ctx);

  assert.equal(registeredDicts.length, 1);
  assert.equal(registeredDicts[0].ns, "agentGuardLite");
  const { zh, en } = registeredDicts[0].dicts;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), "zh/en dictionary keys must match");
  assert.equal(effects.length, 1);
  assert.equal(slotName, "conversation.input.dock");
  assert.equal(slotMeta.id, "dsh-agent-guard-lite");
  assert.equal(slotMeta.locale, registeredDicts[0].ns);
  assert.deepEqual(slotMeta.inject("s-1"), { sessionId: "s-1" });

  fakeReact.reset();
  const tree = slotComponent({ sessionId: "s-1", t: (key) => en[key] ?? key });
  assert.ok(tree, "component should render once board data is available");
  const elements = [];
  walkElements(tree, (el) => elements.push(el));

  const modeBadge = elements.find((el) => el.props?.children?.includes("Observe"));
  assert.ok(modeBadge, "English translation should be used for the mode badge");
  assert.equal(modeBadge.props.title, en["mode.observeHint"]);

  const actionButtons = elements.filter((el) => el.type === "button" && typeof el.props.onClick === "function");
  assert.ok(actionButtons.length >= 3, "expand/mode/verify/drop buttons are rendered");
  for (const button of actionButtons) button.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(fetchCalls.length > 0, "button clicks issue requests");
  for (const call of fetchCalls) {
    assert.ok(call.url.startsWith("/api/dsh-agent-guard-lite/"), `same-origin relative URL expected, got ${call.url}`);
  }
  assert.ok(fetchCalls.some((call) => call.url === "/api/dsh-agent-guard-lite/action"));
  assert.ok(serverSource.includes('"/api/dsh-agent-guard-lite/board"'));
  assert.ok(serverSource.includes('"/api/dsh-agent-guard-lite/action"'));
  assert.ok(clientSource.includes('"/api/dsh-agent-guard-lite/board"'));
  assert.ok(clientSource.includes('"/api/dsh-agent-guard-lite/action"'));

  fakeReact.reset();
  fakeReact.useState = createFakeReact([null, new Error("offline"), false, false]).useState;
  const errorTree = slotComponent({ sessionId: "s-1", t: (key) => en[key] ?? key });
  const errorElements = [];
  walkElements(errorTree, (el) => errorElements.push(el));
  assert.ok(errorElements.some((el) => el.props.role === "alert"), "load errors surface as an alert banner");
});
