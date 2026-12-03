import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir } from "node:fs/promises";
import { ChannelType, type Client } from "discord.js";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownKnowledgeProvider } from "../../apps/support-core/dist/src/adapters/markdown-knowledge-provider.js";
import { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { attachTicketObserver } from "../lib/ticket-observer-runtime.js";
import * as observerModule from "../lib/ticket-observer.js";
import * as setupModule from "../lib/ticket-support-setup.js";

vi.mock("node:fs/promises", { spy: true });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("觀察器在啟動及每 30 分鐘掃描，略過重疊時段並在關閉時停止", async () => {
  vi.useFakeTimers();
  const guildId = "100000000000000001";
  const category = { id: "100000000000000002", guildId, type: ChannelType.GuildCategory };
  const ticket = { id: "100000000000000003", guildId, type: ChannelType.GuildText, parentId: category.id };
  const outside = { ...ticket, id: "100000000000000004", parentId: "100000000000000005" };
  const listChannels = vi.fn().mockResolvedValue(new Map([category, ticket, outside].map(channel => [channel.id, channel])));
  const guild = { available: true, channels: { fetch: listChannels } };
  const client = Object.assign(new EventEmitter(), {
    user: { id: setupModule.OBSERVER_BOT_ID },
    guilds: { cache: new Map([[guildId, guild]]) },
    channels: { fetch: vi.fn().mockResolvedValue(category) },
    isReady: () => true
  });
  const setup = {
    guildId, categoryIds: new Set([category.id]), channelIds: new Set<string>(), autoAdmit: true, port: 3001, knowledgeRoot: "/"
  } as ReturnType<typeof setupModule.prepareTicketObserver>;
  const firstSweep = Promise.withResolvers<boolean>();
  const scanExisting = vi.fn<ReturnType<typeof observerModule.createTicketObserver>["scanExisting"]>()
    .mockReturnValueOnce(firstSweep.promise).mockResolvedValue(false);
  const observer = {
    app: { listen: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) },
    scanExisting, publishRelayDraft: vi.fn()
  };
  vi.spyOn(observerModule, "createTicketObserver").mockReturnValue(observer as unknown as ReturnType<typeof observerModule.createTicketObserver>);
  vi.spyOn(observerModule, "attachTicketObserverEvents").mockReturnValue(vi.fn());
  vi.spyOn(setupModule, "loadTicketKnowledge").mockResolvedValue(new SupportKnowledgeService(new MarkdownKnowledgeProvider(setup.knowledgeRoot)));
  vi.mocked(mkdir).mockResolvedValueOnce(undefined);

  const runtime = await attachTicketObserver(client as unknown as Client<true>, setup,
    { AGENT_LIVE_MODEL: "1", MODEL_PROVIDER: "openai", OPENAI_API_KEY: randomUUID() }, vi.fn());
  const interval = 30 * 60_000;
  try {
    expect(scanExisting.mock.calls).toEqual([[ticket]]);
    await vi.advanceTimersByTimeAsync(interval);
    expect(listChannels).toHaveBeenCalledOnce();

    firstSweep.resolve(false);
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(listChannels).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(listChannels).toHaveBeenCalledTimes(2);
    expect(scanExisting.mock.calls).toEqual([[ticket], [ticket]]);
  } finally {
    await runtime.close();
  }
  await vi.advanceTimersByTimeAsync(interval);
  expect(listChannels).toHaveBeenCalledTimes(2);
});
