/**
 * dsh-agent-guard-lite —— 浏览器半边：派活面板条
 *
 * 贴在输入框上方（conversation.input.dock）的一条窄面板：
 *   「标题 · 模式徽标 · 待人处理计数」+ [展开/收起] [切模式] [刷新]
 * 展开后显示优先需要人看的工单，每张带「验收 / 丢弃」。
 *
 * 数据走宿主注册在 Connection /api 认证栅栏里的两条同源路由，
 * 浏览器只发同源 fetch，不加载任何 Harness 客户端包，也不往 document.body 挂东西。
 */

window.__ModuleLoader__.load({
  id: "dsh-agent-guard-lite",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const NS = "agentGuardLite";

    const BOARD_PATH = "/api/dsh-agent-guard-lite/board";
    const ACTION_PATH = "/api/dsh-agent-guard-lite/action";

    /** 中文词典（键集以中文为准）。 */
    const zh = {
      "title": "接单护栏",
      "mode.observe": "仅观察",
      "mode.auto": "自动接单",
      "mode.observeHint": "仅观察：模型判定该接，程序只记录不动手",
      "mode.autoHint": "自动接单：判定该接就进待人验收队列（仍需人确认）",
      "pending": "待人处理",
      "needHuman": "待人验收",
      "evaluating": "评估中",
      "wouldAccept": "本来会接",
      "refresh": "刷新",
      "switchMode": "切模式",
      "verify": "验收",
      "drop": "丢弃",
      "empty": "没有待处理的工单",
      "expand": "展开",
      "collapse": "收起",
      "loadFailed": "面板读不到",
      "actionFailed": "动作没生效",
      "panel": "接单护栏派活面板",
      "more": "还有更多"
    };

    /** 英文词典（键集与中文一致）。 */
    const en = {
      "title": "Agent Guard",
      "mode.observe": "Observe",
      "mode.auto": "Auto-queue",
      "mode.observeHint": "Observe-only: a model accept is only recorded, never acted on",
      "mode.autoHint": "Auto-queue: accepted items enter the review queue and still need human confirmation",
      "pending": "Needs a person",
      "needHuman": "Awaiting review",
      "evaluating": "Evaluating",
      "wouldAccept": "Would accept",
      "refresh": "Refresh",
      "switchMode": "Mode",
      "verify": "Verify",
      "drop": "Drop",
      "empty": "Nothing in the queue",
      "expand": "Expand",
      "collapse": "Collapse",
      "loadFailed": "Panel unavailable",
      "actionFailed": "Action failed",
      "panel": "Agent Guard work queue",
      "more": "more"
    };

    const TOKENS = {
      surface: "var(--dsw-alias-bg-layer-1)",
      border: "var(--dsw-alias-border-l1)",
      text: "var(--dsw-alias-label-primary)",
      dim: "var(--dsw-alias-label-tertiary)",
      caption: "var(--dsw-alias-label-caption)",
      hover: "var(--dsw-alias-interactive-bg-hover)",
      business: "var(--dsw-alias-state-business-primary)",
      success: "var(--dsw-alias-state-success-primary)",
      warn: "var(--dsw-alias-state-warn-primary)",
      error: "var(--dsw-alias-state-error-primary)"
    };

    /** 读板。 */
    async function loadBoard(sessionId) {
      const response = await fetch(`${BOARD_PATH}?session=${encodeURIComponent(sessionId)}`, {
        headers: { accept: "application/json" },
        cache: "no-store"
      });
      const body = await response.json();
      if (!body || body.ok !== true) {
        throw new Error((body && body.error && body.error.message) || "board request failed");
      }
      return body.value;
    }

    /** 人侧动作。 */
    async function sendAction(sessionId, action, extra) {
      const response = await fetch(ACTION_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, action, ...(extra ?? {}) })
      });
      const body = await response.json();
      if (!body || body.ok !== true) {
        throw new Error((body && body.error && body.error.message) || "action failed");
      }
      return body.board;
    }

    /** 面板主组件。 */
    function SuperagentStrip({ sessionId, t }) {
      const [board, setBoard] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [expanded, setExpanded] = React.useState(false);

      const translate = typeof t === "function" ? t : (key) => zh[key] ?? key;

      const refresh = React.useCallback(async () => {
        if (!sessionId) return;
        try {
          const next = await loadBoard(sessionId);
          setBoard(next);
          setError(null);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }, [sessionId]);

      React.useEffect(() => {
        void refresh();
        const timer = setInterval(() => {
          if (typeof document !== "undefined" && document.hidden) return;
          void refresh();
        }, 5000);
        return () => clearInterval(timer);
      }, [refresh]);

      const run = React.useCallback(async (action, extra) => {
        if (!sessionId || busy) return;
        setBusy(true);
        try {
          const next = await sendAction(sessionId, action, extra);
          setBoard(next);
          setError(null);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
          setBusy(false);
        }
      }, [sessionId, busy]);

      const buttonStyle = {
        border: `1px solid ${TOKENS.border}`,
        borderRadius: "var(--dsw-radius-sm)",
        background: "transparent",
        color: TOKENS.text,
        cursor: busy ? "default" : "pointer",
        fontSize: 12,
        lineHeight: "18px",
        padding: "1px 8px"
      };

      const counts = (board && board.counts) || {};
      const pending = board ? board.pending : 0;
      const mode = board ? board.mode : "observe";
      const tickets = board && Array.isArray(board.tickets) ? board.tickets : [];
      const visible = expanded ? tickets.slice(0, 8) : [];

      if (board === null && error === null) return null;

      return h("div", {
        "data-superagent-strip": true,
        style: {
          boxSizing: "border-box",
          width: "100%",
          border: `1px solid ${TOKENS.border}`,
          borderRadius: "var(--dsw-radius-md)",
          background: TOKENS.surface,
          color: TOKENS.text,
          fontSize: 13,
          lineHeight: "20px",
          padding: "6px 10px",
          display: "flex",
          flexDirection: "column",
          gap: 6
        }
      },
        h("div", {
          style: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }
        },
          h("span", { style: { fontWeight: 600 }, children: translate("title") }),
          h("span", {
            style: {
              color: mode === "auto" ? TOKENS.warn : TOKENS.dim,
              border: `1px solid ${TOKENS.border}`,
              borderRadius: "999px",
              padding: "0 8px",
              fontSize: 12
            },
            title: translate(mode === "auto" ? "mode.autoHint" : "mode.observeHint"),
            children: translate(mode === "auto" ? "mode.auto" : "mode.observe")
          }),
          h("span", {
            style: { color: TOKENS.dim },
            children: `${translate("pending")} ${pending}（${translate("needHuman")} ${counts.accepted ?? 0} · ${translate("evaluating")} ${counts.evaluating ?? 0} · ${translate("wouldAccept")} ${counts.would_accept ?? 0}）`
          }),
          h("span", { style: { flex: 1 } }),
          tickets.length > 0 ? h("button", {
            type: "button",
            style: buttonStyle,
            onClick: () => setExpanded((value) => !value),
            children: expanded ? translate("collapse") : `${translate("expand")} (${tickets.length})`
          }) : null,
          h("button", {
            type: "button",
            style: buttonStyle,
            disabled: busy,
            onClick: () => void run("mode", { mode: mode === "auto" ? "observe" : "auto" }),
            children: translate("switchMode")
          }),
          h("button", {
            type: "button",
            style: buttonStyle,
            disabled: busy,
            onClick: () => void refresh(),
            children: translate("refresh")
          })
        ),
        error !== null
          ? h("div", { role: "alert", style: { color: TOKENS.error, fontSize: 12 }, children: `${translate("loadFailed")}: ${error}` })
          : null,
        expanded && visible.length === 0
          ? h("div", { style: { color: TOKENS.caption, fontSize: 12 }, children: translate("empty") })
          : null,
        expanded
          ? h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
              visible.map((ticket) => h("div", {
                key: ticket.id,
                style: {
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "4px 6px",
                  borderRadius: "var(--dsw-radius-sm)",
                  background: "var(--dsw-alias-bg-layer-2)"
                }
              },
                h("span", {
                  style: {
                    flex: "none",
                    fontSize: 12,
                    color: ticket.state === "accepted" ? TOKENS.business : ticket.state === "evaluating" ? TOKENS.warn : TOKENS.dim
                  },
                  children: ticket.stateLabel
                }),
                h("span", {
                  style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
                  title: `${ticket.id} ${ticket.title}`,
                  children: ticket.title
                }),
                ticket.reason
                  ? h("span", {
                      style: { flex: "none", maxWidth: "40%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: TOKENS.caption, fontSize: 12 },
                      title: ticket.reason,
                      children: ticket.reason
                    })
                  : null,
                h("button", {
                  type: "button",
                  style: buttonStyle,
                  disabled: busy,
                  onClick: () => void run("verify", { ticketId: ticket.id }),
                  children: translate("verify")
                }),
                h("button", {
                  type: "button",
                  style: buttonStyle,
                  disabled: busy,
                  onClick: () => void run("drop", { ticketId: ticket.id }),
                  children: translate("drop")
                })
              )),
              tickets.length > visible.length
                ? h("div", { style: { color: TOKENS.caption, fontSize: 12 }, children: `… ${translate("more")} ${tickets.length - visible.length}` })
                : null
            )
          : null
      );
    }

    return {
      inject: ["slots", "locale"],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), "agent-guard-lite: dictionaries");
        ctx.slots.inject("conversation.input.dock", () => ctx.slots.register({
          name: "conversation.input.dock",
          id: "dsh-agent-guard-lite",
          order: 20,
          locale: NS,
          inject: (sessionId) => ({ sessionId })
        }, SuperagentStrip));
      }
    };
  }
});
