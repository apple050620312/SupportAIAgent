import { describe, expect, it, vi } from "vitest";
import { prepareTicketSupport } from "../lib/ticket-support-setup.js";

function environment(): Record<string, string> { return {
  TICKET_SUPPORT_ACK: "I_HAVE_AUTHORIZATION", TICKET_BASELINE_REVIEW_ACK: "I_HAVE_REVIEWED_BASELINE_CONFIGURATION",
  GETCLIENTID_REVIEW_ACK: "I_HAVE_REVIEWED_IDENTITY_CONTRACT", PTERODACTYL_EXTERNAL_ID_ACK: "WHMCS_SERVICE_ID",
  TICKET_BOT_ROOT: "synthetic-baseline", TEST_TICKET_GUILD_ID: "18446744073709551615", SHADOW_TICKET_CHANNEL_IDS: "18446744073709551614",
  TICKET_STAFF_USER_IDS: "18446744073709551613", TICKET_CONTEXT_KEY: "synthetic-context-key-for-setup-tests",
  WHMCS_BASE_URL: "https://whmcs.example.invalid", WHMCS_API_IDENTIFIER: "synthetic-identifier", WHMCS_API_SECRET: "synthetic-secret",
  PTERODACTYL_BASE_URL: "https://panel.example.invalid", PTERODACTYL_APPLICATION_API_KEY: "synthetic-application",
  PTERODACTYL_CLIENT_API_KEY: "synthetic-client"
}; }
describe("手動啟動原版 bot 的草稿模式設定", () => {
  it.each(["TICKET_SUPPORT_ACK", "TICKET_BASELINE_REVIEW_ACK", "GETCLIENTID_REVIEW_ACK", "PTERODACTYL_EXTERNAL_ID_ACK", "WHMCS_API_SECRET", "TICKET_CONTEXT_KEY"])("載入 bot 或連線前需要設定 %s", (name) => {
    const env = environment(); delete env[name]; const fetchMock = vi.fn<typeof fetch>();
    expect(() => prepareTicketSupport(env, fetchMock)).toThrow(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("離線準備服務介面與簽章金鑰", () => {
    const fetchMock = vi.fn<typeof fetch>(); const setup = prepareTicketSupport(environment(), fetchMock);
    expect(setup.port).toBe(3001); expect(setup.staff.size).toBe(1); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("接受只含客服身分組的審閱清單", () => {
    const env = { ...environment(), TICKET_STAFF_USER_IDS: "", TICKET_STAFF_ROLE_IDS: "18446744073709551612, 18446744073709551611" };
    const setup = prepareTicketSupport(env, vi.fn<typeof fetch>());
    expect(setup.staff.size).toBe(0);
    expect(setup.staffRoleIds).toEqual(new Set(["18446744073709551612", "18446744073709551611"]));
  });
  it.each([
    ["", "請設定 TICKET_STAFF_USER_IDS 或 TICKET_STAFF_ROLE_IDS"],
    ["18446744073709551615", "必須排除 @everyone"],
    ["staff-role", "必須符合 Discord snowflake 格式"]
  ])("拒絕無效的審閱身分組設定 %s", (roleIds, message) => {
    const env = { ...environment(), TICKET_STAFF_USER_IDS: "", TICKET_STAFF_ROLE_IDS: roleIds };
    expect(() => prepareTicketSupport(env, vi.fn<typeof fetch>())).toThrow(message);
  });
  it.each([{ SHADOW_TICKET_CHANNEL_IDS: "not-a-snowflake" }, { SUPPORT_CORE_PORT: "80" },
    { TICKET_AUDIT_CHANNEL_ID: "18446744073709551612" },
    { TICKET_AUDIT_CHANNEL_ID: "18446744073709551614", TICKET_AUDIT_REVIEW_ACK: "I_HAVE_REVIEWED_STAFF_ONLY_CHANNEL" }])("拒絕不安全的設定 %#", (override) => {
    const fetchMock = vi.fn<typeof fetch>(); expect(() => prepareTicketSupport({ ...environment(), ...override }, fetchMock)).toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("啟動原版 bot 前驗證以逗號分隔的客服分類 ID", () => {
    const fetchMock = vi.fn<typeof fetch>();
    const first = "18446744073709551611";
    const second = "18446744073709551612";
    const env = { ...environment(), SHADOW_AUTO_ADMIT_CATEGORY_IDS: `${first}, ${second}` };
    expect(prepareTicketSupport(env, fetchMock).autoAdmitCategoryIds).toEqual(new Set([first, second]));
    expect(() => prepareTicketSupport({ ...env, SHADOW_AUTO_ADMIT_CATEGORY_IDS: `${first},` }, fetchMock)).toThrow("分類");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("離線解析知識庫的絕對目錄路徑", () => {
    const fetchMock = vi.fn<typeof fetch>();
    const defaultSetup = prepareTicketSupport(environment(), fetchMock);
    expect(defaultSetup.knowledgeRoot).toMatch(/[\\/]knowledge$/);
    const setup = prepareTicketSupport({ ...environment(), SUPPORT_KNOWLEDGE_ROOT: defaultSetup.knowledgeRoot }, fetchMock);
    expect(setup.knowledgeRoot).toBe(defaultSetup.knowledgeRoot);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("載入 bot 前拒絕知識庫相對路徑", () => {
    const fetchMock = vi.fn<typeof fetch>();
    expect(() => prepareTicketSupport({ ...environment(), SUPPORT_KNOWLEDGE_ROOT: "../../private" }, fetchMock)).toThrow("絕對目錄路徑");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
