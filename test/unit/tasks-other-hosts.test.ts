import React from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  (globalThis as { __rnMockOS?: string }).__rnMockOS = "ios";
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

// The test sets the machine list the app reports and the API it lends per machine.
const hostsState = vi.hoisted(() => ({
  list: [] as Array<{ serverId: string; label: string; status: "idle" | "connecting" | "online" | "offline" | "error" }>,
  clients: new Map<string, unknown>(),
  borrowed: [] as string[],
}));

vi.mock("react-native", async () => import("./helpers/rn-mock"));
vi.mock("../../client/state/home-directory", () => ({ useHomeDirectory: () => undefined }));
vi.mock("@getpaseo/plugin/client", async (original) => ({
  ...await original<object>(),
  useRpc: () => async () => ({ revealed: null, error: null }),
  useHosts: () => hostsState.list,
  getPaseoClient: (serverId: string) => {
    hostsState.borrowed.push(serverId);
    const client = hostsState.clients.get(serverId);
    if (!client) throw new Error(`Paseo host is disconnected: ${serverId}`);
    return client;
  },
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const react = await import("react");
  const rn = await import("./helpers/rn-mock");
  return {
    Icon: (props: Record<string, unknown>) => react.createElement("Icon", props),
    Modal: Object.assign(
      (props: Record<string, unknown> & { children?: React.ReactNode }) => props.open ? react.createElement("Modal", props, props.children) : null,
      { Content: (props: Record<string, unknown> & { children?: React.ReactNode }) => react.createElement("ModalContent", props, props.children) },
    ),
    ScrollView: rn.ScrollView,
    copyText: async () => {},
    useToast: () => ({ show() {}, error() {} }),
  };
});

import "./helpers/quiet-renderer";
import { StyleSheet } from "react-native";
import type { PaseoApi } from "@getpaseo/client";
import { at, createFakePaseo, makeAgent } from "./helpers/fake-paseo";
import { filterLanes, setLastTurnLoader, setReadMarksLoader, setSubagentLoader, setUnreadMarksLoader, type TasksHandle, type TasksOptions } from "../../client/tasks/data";
import { cardApi, mergeHostTasks, useOtherHostTasks, type OtherHostBoard } from "../../client/tasks/data/other-hosts";
import { EMPTY_FILTERS, LANE_ORDER, THIS_HOST_KEY, type LaneId, type LaneModel, type TaskCard, type TaskHost } from "../../client/tasks/model";
import { previewSampleCards as sampleCards } from "../../client/tasks/sample-cards";
import { activeChips, buildFilterOptions, clearedParams } from "../../client/tasks/board/filter-options";
import { EMPTY_PARAMS, activeFilterCount, decodeBoardParams, encodeBoardParams, resolveBoardParams } from "../../client/tasks/board/params";
import { BOARD_STRINGS } from "../../client/tasks/board/strings";
import { CARD_PRESETS, tasksSettingsSchema } from "../../shared/tasks-settings";
import { useArchiveControl, type ArchiveControl } from "../../client/tasks/actions";
import { TaskCardView, type TaskCardViewProps } from "../../client/tasks/cards";

const NOW = Date.parse("2026-10-20T09:00:00.000Z");
const DEV: TaskHost = { id: "dev", label: "dev vm", offline: false };
const OPTIONS: TasksOptions = { doneWindow: "24h", includeDone: true };
const THEME = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f7f7f8",
    surface2: "#efeff1",
    border: "#e2e2e6",
    foreground: "#1b1b1f",
    foregroundMuted: "#6b6b75",
    accent: "#3b6fe0",
    accentForeground: "#ffffff",
    statusSuccess: "#1f8a5b",
    statusWarning: "#a36a00",
    statusDanger: "#d93636",
  },
};

let renderer: ReactTestRenderer | null = null;
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = null;
  hostsState.list = [];
  hostsState.clients.clear();
  hostsState.borrowed = [];
  setLastTurnLoader(null);
  setSubagentLoader(null);
  setReadMarksLoader(null);
  setUnreadMarksLoader(null);
});

function sample(id: string): TaskCard {
  const card = sampleCards(NOW).find((candidate) => candidate.id === id);
  if (!card) throw new Error(`no sample ${id}`);
  return card;
}

function lanesOf(cards: TaskCard[]): Record<LaneId, LaneModel> {
  return Object.fromEntries(LANE_ORDER.map((id) => [id, { id, cards: cards.filter((card) => card.lane === id), hasMore: false, loading: false }])) as Record<LaneId, LaneModel>;
}

function homeHandle(cards: TaskCard[]): TasksHandle {
  return {
    lanes: lanesOf(cards),
    counts: { needsInput: 0, running: cards.filter((card) => card.lane === "running").length, review: 0, done: 0, archived: 0 },
    byId: new Map(cards.map((card) => [card.id, card])),
    workspaces: [{ id: "wks_home", name: "main", projectId: "prj_home", projectName: "home-project" }],
    providers: [{ id: "claude", label: "Claude" }],
    labels: [],
    ready: true,
    error: null,
    refresh: async () => "done" as const,
    loadMoreDone() {},
    resolveParent() {},
    refreshParent: async () => false,
    refreshReads() {},
    refreshUnreads() {},
    requestProjectIcon() {},
  };
}

function otherBoard(host: TaskHost, cards: TaskCard[]): OtherHostBoard {
  const tagged = cards.map((card) => ({ ...card, host }));
  return {
    host,
    board: {
      lanes: lanesOf(tagged),
      byId: new Map(tagged.map((card) => [card.id, card])),
      workspaces: [{ id: "wks_dev", name: "dev", projectId: "prj_dev", projectName: "dev-project" }],
      providers: [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }],
      labels: [],
    },
  };
}

function running(id: string, turnStartedAt: string): TaskCard {
  const base = sample("sample-running");
  return { ...base, id, timing: { ...base.timing, turnStartedAt } };
}

describe("mergeHostTasks", () => {
  it("puts another machine's cards in the same lanes, tagged with their machine, and counts them", () => {
    const home = homeHandle([running("home-a", "2026-10-20T08:30:00.000Z"), running("home-b", "2026-10-20T08:50:00.000Z")]);
    const merged = mergeHostTasks(home, [otherBoard(DEV, [running("dev-a", "2026-10-20T08:40:00.000Z")])]);

    expect(merged.lanes.running.cards.map((card) => card.id)).toHaveLength(3);
    expect(merged.counts.running).toBe(3);
    expect(merged.byId.get("dev-a")?.host).toEqual(DEV);
    expect(merged.byId.get("home-a")?.host).toBeUndefined();
    expect(merged.workspaces.map((workspace) => workspace.id)).toEqual(["wks_home", "wks_dev"]);
    expect(merged.providers.map((provider) => provider.id)).toEqual(["claude", "codex"]);
  });

  it("sorts the running lane by the lane's own rule across machines, longest running first", () => {
    const home = homeHandle([running("home-late", "2026-10-20T08:50:00.000Z"), running("home-early", "2026-10-20T08:10:00.000Z")]);
    const merged = mergeHostTasks(home, [otherBoard(DEV, [running("dev-middle", "2026-10-20T08:30:00.000Z")])]);

    expect(merged.lanes.running.cards.map((card) => card.id)).toEqual(["home-early", "dev-middle", "home-late"]);
  });

  it("keeps this machine's card when another machine has an agent with the same id", () => {
    const home = homeHandle([running("same-id", "2026-10-20T08:30:00.000Z")]);
    const merged = mergeHostTasks(home, [otherBoard(DEV, [running("same-id", "2026-10-20T08:10:00.000Z")])]);

    expect(merged.lanes.running.cards).toHaveLength(1);
    expect(merged.lanes.running.cards[0]!.host).toBeUndefined();
    expect(merged.byId.get("same-id")?.host).toBeUndefined();
  });

  it("returns this machine's handle untouched when no other machine has cards", () => {
    const home = homeHandle([running("home-a", "2026-10-20T08:30:00.000Z")]);
    expect(mergeHostTasks(home, [])).toBe(home);
  });
});

describe("machine filter", () => {
  const merged = () => mergeHostTasks(
    homeHandle([running("home-a", "2026-10-20T08:30:00.000Z")]),
    [otherBoard(DEV, [running("dev-a", "2026-10-20T08:40:00.000Z")])],
  );

  it("keeps only the picked machine's cards, this machine by its fixed key", () => {
    const tasks = merged();
    const devOnly = filterLanes(tasks.lanes, { ...EMPTY_FILTERS, hostIds: ["dev"] });
    const homeOnly = filterLanes(tasks.lanes, { ...EMPTY_FILTERS, hostIds: [THIS_HOST_KEY] });

    expect(devOnly.running.cards.map((card) => card.id)).toEqual(["dev-a"]);
    expect(homeOnly.running.cards.map((card) => card.id)).toEqual(["home-a"]);
  });

  it("offers machines only while another machine's card is on the board", () => {
    const alone = buildFilterOptions(homeHandle([running("home-a", "2026-10-20T08:30:00.000Z")]), EMPTY_PARAMS);
    const together = buildFilterOptions(merged(), { ...EMPTY_PARAMS, hostIds: ["dev"] });

    expect(alone.hosts).toBeUndefined();
    expect(together.hosts).toEqual([
      { id: THIS_HOST_KEY, label: THIS_HOST_KEY, count: 1, on: false },
      { id: "dev", label: "dev vm", count: 1, on: true },
    ]);
  });

  it("carries the pick through the screen params, counts it, chips it and clears it", () => {
    const params = { ...EMPTY_PARAMS, hostIds: ["dev", THIS_HOST_KEY] };
    const encoded = encodeBoardParams(params);
    const defaults = { hideSubtasks: false, doneWindow: "7d" as const };

    expect(encoded.host).toBeDefined();
    expect(decodeBoardParams(encoded).hostIds).toEqual(["dev", THIS_HOST_KEY]);
    expect(decodeBoardParams({})).not.toHaveProperty("hostIds");
    expect(resolveBoardParams(params, defaults).filters.hostIds).toEqual(["dev", THIS_HOST_KEY]);
    expect(activeFilterCount(params, defaults)).toBe(2);
    const chips = activeChips(params, defaults, buildFilterOptions(merged(), params), BOARD_STRINGS.en);
    expect(chips.filter((chip) => chip.key.startsWith("host:")).map((chip) => `${chip.kind}: ${chip.value}`)).toEqual(["Machine: dev vm", "Machine: This machine"]);
    expect(clearedParams(params)).not.toHaveProperty("hostIds");
  });
});

describe("tasks settings", () => {
  it("reads a record saved before the switch existed as on", () => {
    const old = tasksSettingsSchema.parse({ board: { doneWindow: "24h", hideSubtasks: true, laneWidth: "wide", showArchived: false, showEmptyGroups: false } });
    expect(old.board.otherHosts).toBe(true);
    expect(tasksSettingsSchema.parse({ board: { otherHosts: false } }).board.otherHosts).toBe(false);
  });
});

describe("useOtherHostTasks", () => {
  function activeAgent(id: string) {
    return makeAgent({ id, status: "running", createdAt: at(-5), updatedAt: at(-1), lastUserMessageAt: at(-5) });
  }

  async function mount(enabled = true) {
    let current: readonly OtherHostBoard[] = [];
    function Probe(props: { revision: number }) {
      void props.revision;
      current = useOtherHostTasks("home", OPTIONS, enabled);
      return null;
    }
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Probe, { revision: 0 }));
      for (let index = 0; index < 16; index += 1) await Promise.resolve();
    });
    let revision = 0;
    return {
      get current() { return current; },
      async rerender() {
        revision += 1;
        await act(async () => {
          renderer!.update(React.createElement(Probe, { revision }));
          for (let index = 0; index < 16; index += 1) await Promise.resolve();
        });
      },
    };
  }

  it("reads every other connected machine, never this one, and asks this machine's plugin server nothing", async () => {
    const dev = createFakePaseo({ agents: [activeAgent("dev-agent")] });
    hostsState.list = [
      { serverId: "home", label: "MacBook", status: "online" },
      { serverId: "dev", label: "dev vm", status: "online" },
    ];
    hostsState.clients.set("dev", dev.paseo);
    const pluginServer = vi.fn(async () => []);
    setLastTurnLoader(pluginServer);
    setReadMarksLoader(pluginServer);
    setUnreadMarksLoader(pluginServer);
    setSubagentLoader(vi.fn(async () => ({ version: "1", subagents: [] })));

    const mounted = await mount();

    expect(hostsState.borrowed).not.toContain("home");
    expect(mounted.current).toHaveLength(1);
    const card = mounted.current[0]!.board.byId.get("dev-agent");
    expect(card?.host).toEqual({ id: "dev", label: "dev vm", offline: false });
    expect(card?.stoppable).toBe(false);
    expect(card?.availability?.blocked.read?.code).toBe("unsupported");
    expect(card?.availability?.blocked.archive).toBeUndefined();
    expect(card?.availability?.blocked.permission).toBeUndefined();
    expect(pluginServer).not.toHaveBeenCalled();
  });

  it("keeps a disconnected machine's last cards, greyed and with every write blocked, then reads it again on reconnect", async () => {
    const dev = createFakePaseo({ agents: [activeAgent("dev-agent")] });
    hostsState.list = [{ serverId: "dev", label: "dev vm", status: "online" }];
    hostsState.clients.set("dev", dev.paseo);
    const mounted = await mount();
    expect(mounted.current[0]?.host.offline).toBe(false);

    hostsState.list = [{ serverId: "dev", label: "dev vm", status: "offline" }];
    hostsState.clients.delete("dev");
    hostsState.borrowed = [];
    await mounted.rerender();

    const offline = mounted.current[0]!;
    expect(offline.host.offline).toBe(true);
    expect(offline.board.byId.get("dev-agent")?.availability?.blocked.archive?.code).toBe("host_unavailable");
    expect(offline.board.byId.get("dev-agent")?.availability?.blocked.permission?.code).toBe("host_unavailable");
    expect(hostsState.borrowed).toEqual([]);

    const reconnected = createFakePaseo({ agents: [activeAgent("dev-agent"), activeAgent("dev-new")] });
    hostsState.list = [{ serverId: "dev", label: "dev vm", status: "online" }];
    hostsState.clients.set("dev", reconnected.paseo);
    await mounted.rerender();

    expect(mounted.current[0]?.host.offline).toBe(false);
    expect(mounted.current[0]?.board.byId.has("dev-new")).toBe(true);
  });

  it("asks no machine anything while the switch is off", async () => {
    hostsState.list = [{ serverId: "dev", label: "dev vm", status: "online" }];
    hostsState.clients.set("dev", createFakePaseo({ agents: [activeAgent("dev-agent")] }).paseo);
    const mounted = await mount(false);

    expect(mounted.current).toEqual([]);
    expect(hostsState.borrowed).toEqual([]);
  });
});

describe("cardApi", () => {
  it("is this machine's API for its own card, the card's machine's API for another's, and null when that machine is gone", () => {
    const home = { name: "home" } as unknown as PaseoApi;
    const devApi = { name: "dev" } as unknown as PaseoApi;
    hostsState.clients.set("dev", devApi);

    expect(cardApi(home, sample("sample-done"))).toBe(home);
    expect(cardApi(home, { host: DEV })).toBe(devApi);
    expect(cardApi(home, { host: { ...DEV, offline: true } })).toBeNull();
    expect(cardApi(home, { host: { id: "gone", label: "gone", offline: false } })).toBeNull();
  });
});

describe("archive on another machine", () => {
  function apiWith(archive: () => Promise<unknown>) {
    return { agents: { ref: () => ({ archive }), list: vi.fn() } } as unknown as PaseoApi;
  }

  async function mountArchive(apiFor: (agentId: string) => PaseoApi | null | undefined, home: PaseoApi, toast: { error: (message: string) => void }) {
    let control!: ArchiveControl;
    function Probe() {
      control = useArchiveControl({ paseo: home, toast, apiFor });
      return null;
    }
    await act(async () => { renderer = TestRenderer.create(React.createElement(Probe)); });
    return () => control;
  }

  it("archives through the card's machine, not this one", async () => {
    const homeArchive = vi.fn(async () => ({ archivedAt: "now" }));
    const devArchive = vi.fn(async () => ({ archivedAt: "now" }));
    const control = await mountArchive(() => apiWith(devArchive), apiWith(homeArchive), { error: vi.fn() });

    await act(async () => { control().press("dev-agent"); await Promise.resolve(); });

    expect(devArchive).toHaveBeenCalledTimes(1);
    expect(homeArchive).not.toHaveBeenCalled();
  });

  it("refuses with an error when the card's machine is disconnected", async () => {
    const homeArchive = vi.fn(async () => ({ archivedAt: "now" }));
    const error = vi.fn();
    const control = await mountArchive(() => null, apiWith(homeArchive), { error });

    await act(async () => { control().press("dev-agent"); for (let index = 0; index < 4; index += 1) await Promise.resolve(); });

    expect(homeArchive).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("disconnected"));
  });
});

describe("another machine's card", () => {
  function render(card: TaskCard, overrides: Partial<TaskCardViewProps> = {}) {
    const props: TaskCardViewProps = {
      card,
      fields: { ...CARD_PRESETS.standard.fields, labelLimit: CARD_PRESETS.standard.labelLimit },
      theme: THEME as never,
      compact: true,
      permissionButtons: [],
      stopPhase: "idle",
      focused: false,
      highlighted: false,
      now: NOW,
      language: "en",
      onReveal: () => {},
      onStop: () => {},
      onUnread: () => {},
      onArchive: () => {},
      ...overrides,
    };
    act(() => { renderer = TestRenderer.create(React.createElement(TaskCardView, props)); });
  }
  const byTestId = (id: string) => renderer!.root.findAll((node) => typeof node.type === "string" && node.props.testID === id);

  it("names its machine in a pill, keeps Archive and drops what goes through this machine's server", () => {
    const done = sample("sample-done");
    render(done);
    expect(byTestId("pill-host")).toHaveLength(0);
    expect(byTestId("task-card-unread").length).toBeGreaterThan(0);
    act(() => renderer!.unmount());

    render({ ...done, host: DEV, stoppable: false, readable: false });
    expect(byTestId("pill-host")).toHaveLength(1);
    expect(byTestId("task-card-unread")).toHaveLength(0);
    expect(byTestId("task-card-archive").length).toBeGreaterThan(0);
  });

  it("is greyed out with no Archive while its machine is disconnected", () => {
    const done = sample("sample-done");
    render({ ...done, host: { ...DEV, offline: true }, stoppable: false, readable: false });

    const root = byTestId(`task-card-${done.id}`)[0]!;
    expect(StyleSheet.flatten(root.props.style).opacity).toBeLessThan(1);
    expect(byTestId("task-card-archive")).toHaveLength(0);
    expect(byTestId("task-card-unread")).toHaveLength(0);
  });
});
