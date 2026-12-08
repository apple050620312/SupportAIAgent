import { LearnedKnowledgeRetriever, isStaleSensitive, reconcileNewKnowledge, type KnowledgeJudge } from "@support-ai-agent/agent";
import { AgentStore, type KnowledgeEntry, type NewKnowledge } from "@support-ai-agent/store";
import { describe, expect, it } from "vitest";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 8);

function add(store: AgentStore, input: Partial<NewKnowledge> & { title: string }, vector: number[]): KnowledgeEntry {
  const entry = store.addKnowledge({ kind: "fact", body: input.title, source: "history", sensitive: false, ...input })!;
  store.setKnowledgeEmbedding(entry.id, vector);
  if (entry.status === "pending_owner") store.reviewKnowledge(entry.id, "approve", "owner");
  return store.getKnowledge(entry.id)!;
}

const judgeSays = (relation: "duplicate" | "conflict" | "distinct"): KnowledgeJudge => () => Promise.resolve({ relation, reason: "測試" });

describe("知識整理", () => {
  it("完全重複的新知識不生效，保留原本那筆", async () => {
    const store = new AgentStore(":memory:");
    const old = add(store, { title: "EULA 要改成 true", sourceRef: "a", createdAt: NOW - 10 * DAY }, [1, 0, 0]);
    const fresh = add(store, { title: "接受 EULA 的方法", sourceRef: "b", createdAt: NOW }, [0.99, 0.05, 0]);
    expect(await reconcileNewKnowledge(store, judgeSays("duplicate"), fresh)).toEqual({ type: "dropped_duplicate", of: old.id });
    expect(store.getKnowledge(fresh.id)?.status).toBe("revoked");
    expect(store.getKnowledge(old.id)?.status).toBe("active");
  });

  it("矛盾時以較新的為準，但既有知識一律交給擁有者審核才下架", async () => {
    const store = new AgentStore(":memory:");
    const general = add(store, { title: "備份上限 3 個", sourceRef: "a", createdAt: NOW - 100 * DAY }, [1, 0, 0]);
    const fresh = add(store, { title: "備份上限 5 個", sourceRef: "b", createdAt: NOW }, [0.98, 0.1, 0]);
    expect(await reconcileNewKnowledge(store, judgeSays("conflict"), fresh)).toMatchObject({ type: "proposed_retire", old: general.id });
    expect(store.getKnowledge(general.id)?.status).toBe("active");

    const price = add(store, { title: "4GB 方案每月 150 元", sourceRef: "c", sensitive: true, createdAt: NOW - 400 * DAY }, [0, 1, 0]);
    const newPrice = add(store, { title: "4GB 方案每月 180 元", sourceRef: "d", createdAt: NOW }, [0, 0.98, 0.1]);
    const outcome = await reconcileNewKnowledge(store, judgeSays("conflict"), newPrice);
    expect(outcome).toMatchObject({ type: "proposed_retire", old: price.id });
    expect(store.getKnowledge(price.id)?.status).toBe("active");
    expect(store.listKnowledge("pending_owner").some(entry => entry.retire && entry.replaces === price.id)).toBe(true);
  });

  it("剛匯入的較舊說法與較新的知識矛盾時，這筆不生效", async () => {
    const store = new AgentStore(":memory:");
    const current = add(store, { title: "退款要 7 天內", sourceRef: "a", createdAt: NOW }, [1, 0, 0]);
    const imported = add(store, { title: "退款要 3 天內", sourceRef: "b", createdAt: NOW - 500 * DAY }, [0.97, 0.1, 0]);
    expect(await reconcileNewKnowledge(store, judgeSays("conflict"), imported)).toEqual({ type: "superseded", old: imported.id });
    expect(store.getKnowledge(current.id)?.status).toBe("active");
  });

  it("不同情況的相似知識都保留；不相似的不送給模型", async () => {
    const store = new AgentStore(":memory:");
    add(store, { title: "Paper 外掛放 plugins", sourceRef: "a" }, [1, 0, 0]);
    const other = add(store, { title: "Forge 模組放 mods", sourceRef: "b" }, [0.95, 0.3, 0]);
    expect(await reconcileNewKnowledge(store, judgeSays("distinct"), other)).toEqual({ type: "kept" });
    let calls = 0;
    const far = add(store, { title: "付款方式", sourceRef: "c" }, [0, 0, 1]);
    expect(await reconcileNewKnowledge(store, () => { calls++; return Promise.resolve({ relation: "duplicate", reason: "" }); }, far)).toEqual({ type: "kept" });
    expect(calls).toBe(0);
  });

  it("檢索時同一件事只回傳最新的一筆，過時的價格附上提醒", async () => {
    const store = new AgentStore(":memory:");
    add(store, { title: "方案價格 舊", body: "4GB 每月 150 元", sourceRef: "a", sensitive: true, createdAt: NOW - 400 * DAY }, [1, 0, 0]);
    add(store, { title: "方案價格 新", body: "4GB 每月 180 元", sourceRef: "b", sensitive: true, createdAt: NOW - 30 * DAY }, [0.99, 0.01, 0]);
    add(store, { title: "方案價格 很舊", body: "8GB 每月 300 元", sourceRef: "c", sensitive: true, createdAt: NOW - 800 * DAY }, [0, 1, 0]);
    const results = await new LearnedKnowledgeRetriever(store).search("方案價格", 5);
    expect(results.map(passage => passage.title)).toEqual(expect.arrayContaining(["方案價格 新", "方案價格 很舊"]));
    expect(results.map(passage => passage.title)).not.toContain("方案價格 舊");
    expect(results.find(passage => passage.title === "方案價格 很舊")?.text).toContain("可能已變動");
    expect(results.find(passage => passage.title === "方案價格 新")?.text).not.toContain("可能已變動");
    // 自動學到的較新知識不能蓋掉擁有者教的知識。
    add(store, { title: "續約規則 擁有者", body: "到期前 7 天續約", source: "owner", sourceRef: "o", createdAt: NOW - 50 * DAY }, [0, 0, 1]);
    add(store, { title: "續約規則 自動", body: "到期前 3 天續約", sourceRef: "e", createdAt: NOW }, [0, 0.01, 0.99]);
    const renew = (await new LearnedKnowledgeRetriever(store).search("續約規則", 5)).map(passage => passage.title);
    expect(renew).toContain("續約規則 擁有者");
    expect(renew).not.toContain("續約規則 自動");
    expect(isStaleSensitive({ sensitive: true, createdAt: NOW - 400 * DAY }, NOW)).toBe(true);
  });
});
