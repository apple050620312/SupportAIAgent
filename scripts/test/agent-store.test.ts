import { describe, expect, it } from "vitest";
import { AgentStore } from "@support-ai-agent/store";

function store(now = { value: 1_000 }) {
  return { db: new AgentStore(":memory:", { now: () => now.value }), now };
}
const ticket = { channelId: "c1", guildId: "g1", customerId: "u1", categoryId: "cat", categoryLabel: "售後服務", mode: "test" as const };

describe("AgentStore 客服單", () => {
  it("開單不覆寫既有紀錄，狀態改變時 revision 遞增", () => {
    const { db } = store();
    const opened = db.openTicket(ticket);
    expect(opened).toMatchObject({ state: "AI_ACTIVE", revision: 0, mode: "test" });
    expect(db.openTicket({ ...ticket, customerId: "attacker" }).customerId).toBe("u1");
    expect(db.updateTicket("c1", { serviceRef: "whmcs-service:1" })?.revision).toBe(0);
    expect(db.updateTicket("c1", { state: "HUMAN" }, 0)?.revision).toBe(1);
  });

  it("revision 不符時拒絕狀態轉換", () => {
    const { db } = store();
    db.openTicket(ticket);
    db.updateTicket("c1", { state: "HUMAN" }, 0);
    expect(db.updateTicket("c1", { state: "AI_ACTIVE" }, 0)).toBeNull();
    expect(db.getTicket("c1")?.state).toBe("HUMAN");
  });
});

describe("AgentStore 逐字稿", () => {
  it("依訊息 ID 去重，依時間排序並只取最近的訊息", () => {
    const { db, now } = store();
    for (let index = 0; index < 5; index++) {
      now.value = 1_000 + index;
      db.appendMessage({ id: `m${index}`, channelId: "c1", role: "customer", authorId: "u1", content: `訊息 ${index}`, delivered: true });
    }
    expect(db.appendMessage({ id: "m0", channelId: "c1", role: "customer", authorId: "u1", content: "重複", delivered: true })).toBe(false);
    expect(db.transcript("c1", 3).map(message => message.id)).toEqual(["m2", "m3", "m4"]);
  });
});

describe("AgentStore 問真人與操作", () => {
  it("問題只能被回答一次", () => {
    const { db } = store();
    const relay = db.createRelay("c1", "退款要多久？", "客戶想退款");
    expect(db.answerRelay(relay.id, "三個工作天", "s1")?.answer).toBe("三個工作天");
    expect(db.answerRelay(relay.id, "改答案", "s2")).toBeNull();
    expect(db.openRelays("c1")).toHaveLength(0);
  });

  it("操作只能從預期狀態轉換，重複核准會失敗", () => {
    const { db } = store();
    const action = db.createAction({ channelId: "c1", kind: "reinstall", serviceRef: "whmcs-service:1", params: {},
      risk: "high", reason: "核心損毀", status: "pending_staff", ticketRevision: 0 });
    expect(db.transitionAction(action.id, ["pending_staff"], "approved", { decidedBy: "s1" })?.decidedBy).toBe("s1");
    expect(db.transitionAction(action.id, ["pending_staff"], "approved", { decidedBy: "s2" })).toBeNull();
  });
});

describe("AgentStore 知識", () => {
  it("一般知識立即生效，敏感知識待擁有者批准，同一來源只學一次", () => {
    const { db } = store();
    const general = db.addKnowledge({ kind: "fact", title: "SFTP 連接埠", body: "使用 2022", source: "staff_answer", sourceRef: "r1", sensitive: false });
    const sensitive = db.addKnowledge({ kind: "fact", title: "退款期限", body: "七天內", source: "staff_answer", sourceRef: "r2", sensitive: true });
    expect(general?.status).toBe("active");
    expect(sensitive?.status).toBe("pending_owner");
    expect(db.addKnowledge({ kind: "fact", title: "重複", body: "x", source: "staff_answer", sourceRef: "r1", sensitive: false })).toBeNull();
    expect(db.activeKnowledge().map(entry => entry.id)).toEqual([general!.id]);
    expect(db.decideKnowledge(general!.id, ["active"], "revoked", "owner")?.status).toBe("revoked");
    expect(db.activeKnowledge()).toHaveLength(0);
  });

  it("歷史知識保留原客服單的日期，讓較新的規定優先", () => {
    const { db } = store();
    const old = db.addKnowledge({ kind: "fact", title: "舊規定", body: "x", source: "history", sourceRef: "t1", sensitive: false, createdAt: Date.UTC(2025, 0, 1) });
    expect(old?.createdAt).toBe(Date.UTC(2025, 0, 1));
  });

  it("擁有者修改內容後嵌入向量失效，待補建", () => {
    const { db } = store();
    const entry = db.addKnowledge({ kind: "fact", title: "退款", body: "七天", source: "history", sourceRef: "t2", sensitive: true, embedding: [1, 0] });
    expect(db.knowledgeWithoutEmbedding()).toHaveLength(0);
    expect(db.editKnowledge(entry!.id, { title: "退款規定", body: "十四天" })).toMatchObject({ title: "退款規定", body: "十四天", status: "pending_owner" });
    expect(db.knowledgeWithoutEmbedding().map(item => item.id)).toEqual([entry!.id]);
  });
});

describe("AgentStore 指標", () => {
  it("只把沒有轉人工也沒有被接手的結案算成自動解決", () => {
    const { db } = store();
    db.logEvent("ticket_closed", "auto");
    db.logEvent("handoff", "manual");
    db.logEvent("ticket_closed", "manual");
    db.logEvent("ask_staff", "bridged");
    db.logEvent("ticket_closed", "bridged");
    db.addFeedback({ channelId: "auto", messageId: "a1", rating: "good", reason: null, correction: null, staffId: "s" });
    expect(db.addFeedback({ channelId: "auto", messageId: "a1", rating: "bad", reason: null, correction: null, staffId: "s" })).toBeNull();
    expect(db.metrics(0)).toMatchObject({ ticketsClosed: 3, closedWithoutHuman: 2, closedAiOnly: 1, closedStaffAssisted: 1, closedHumanTakeover: 1, handoffs: 1, feedbackGood: 1 });
  });
});

describe("AgentStore 工具使用統計", () => {
  it("計算沒查的輪數、有查帳戶的輪數與各工具的失敗次數", () => {
    const { db } = store();
    db.logEvent("turn", "c1", { decision: "reply", tools: [] });
    db.logEvent("turn", "c1", { decision: "reply", tools: ["search_knowledge"] });
    db.logEvent("turn", "c1", { decision: "reply", tools: ["get_server_logs!", "get_server_logs", "search_knowledge"] });
    expect(db.toolUsage(0)).toEqual({ turns: 3, noTool: 1, accountTurns: 1, calls: 4, tools: [
      { name: "get_server_logs", calls: 2, failures: 1 }, { name: "search_knowledge", calls: 2, failures: 0 }] });
  });
});

describe("AgentStore 管理群即時訊息", () => {
  it("記錄、列出與移除有時效的訊息；同一則訊息不重複記錄", () => {
    const { db } = store();
    const relay = db.createRelay("c1", "退款要多久？", "客戶想退款");
    db.addStaffNotice({ messageId: "m1", channelId: "ask", kind: "relay", refId: relay.id });
    db.addStaffNotice({ messageId: "m1", channelId: "ask", kind: "relay", refId: relay.id });
    db.addStaffNotice({ messageId: "m2", channelId: "approval", kind: "action", refId: "a1" });
    expect(db.staffNotices().map(notice => [notice.messageId, notice.kind, notice.refId])).toEqual([["m1", "relay", relay.id], ["m2", "action", "a1"]]);
    db.removeStaffNotice("m1");
    expect(db.staffNotices().map(notice => notice.messageId)).toEqual(["m2"]);
  });
});
