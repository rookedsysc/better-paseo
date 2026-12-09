import { useMemo, useSyncExternalStore } from "react";
import { getPaseoClient, useHosts, type PluginHostSummary } from "@getpaseo/plugin/client";
import type { PaseoApi } from "@getpaseo/client";
import { unavailableTask, type TaskAvailability } from "../../../shared/task-availability";
import { LANE_ORDER, type BoardCounts, type LaneId, type LaneModel, type TaskCard, type TaskHost, type TaskLabel } from "../model";
import { hostTasksSource, laneCompare, type TasksHandle, type TasksOptions, type TasksSnapshot, type WorkspaceOption } from "./index";

/** The board data read from one other machine: the cards and lists, without the store's methods. */
export type HostBoardData = Pick<TasksSnapshot, "lanes" | "byId" | "workspaces" | "providers" | "labels">;

export interface OtherHostBoard {
  host: TaskHost;
  board: HostBoardData;
}

/**
 * The last board read per machine id, so a disconnected machine's cards stay greyed out. When the machine
 * that opened the board disconnects, Paseo reloads the plugin, so this lives only while that machine is connected.
 */
const lastBoards = new Map<string, HostBoardData>();

/**
 * Blocks writes through this machine's plugin server on another machine's card; blocked writes leave the menu
 * (`cardMenuSections`). Archive and permission answers go to that machine's Paseo directly, so they stay.
 */
const PLUGIN_SERVER_ONLY: TaskAvailability = {
  issue: null,
  blocked: {
    rename: { code: "unsupported", detail: null },
    autoTitle: { code: "unsupported", detail: null },
    unarchive: { code: "unsupported", detail: null },
    read: { code: "unsupported", detail: null },
  },
};

/** A disconnected machine's card takes no write at all. */
const DISCONNECTED: TaskAvailability = { ...unavailableTask({ code: "host_unavailable", detail: null }), issue: null };

/** How another machine's card can be drawn without this machine's plugin server. */
function asOtherHostCard(card: TaskCard, host: TaskHost): TaskCard {
  return {
    ...card,
    host,
    availability: host.offline ? DISCONNECTED : PLUGIN_SERVER_ONLY,
    stoppable: false,
    readable: false,
  };
}

const taggedBoards = new WeakMap<HostBoardData, Map<string, HostBoardData>>();

/** Returns the same object for the same board and machine state, so unchanged cards do not re-render. */
function tagBoard(board: HostBoardData, host: TaskHost): HostBoardData {
  const hostKey = JSON.stringify(host);
  let byHost = taggedBoards.get(board);
  if (!byHost) taggedBoards.set(board, byHost = new Map());
  const cached = byHost.get(hostKey);
  if (cached) return cached;
  const tag = (card: TaskCard) => asOtherHostCard(card, host);
  const lanes = {} as Record<LaneId, LaneModel>;
  for (const id of LANE_ORDER) lanes[id] = { ...board.lanes[id], cards: board.lanes[id].cards.map(tag) };
  const tagged: HostBoardData = {
    ...board,
    lanes,
    byId: new Map([...board.byId].map(([id, card]) => [id, tag(card)])),
  };
  byHost.set(hostKey, tagged);
  return tagged;
}

function boardData(snapshot: TasksHandle): HostBoardData {
  return { lanes: snapshot.lanes, byId: snapshot.byId, workspaces: snapshot.workspaces, providers: snapshot.providers, labels: snapshot.labels };
}

/** The machines registered in the app, except this one. Empty when `useHosts` is missing, as on an older app. */
function useOtherHosts(homeHostId: string, enabled: boolean): readonly PluginHostSummary[] {
  const hosts = typeof useHosts === "function" ? useHosts() : NO_HOSTS;
  const key = enabled ? JSON.stringify(hosts.filter((host) => host.serverId !== homeHostId)) : "[]";
  return useMemo(() => JSON.parse(key) as PluginHostSummary[], [key]);
}

const NO_HOSTS: readonly PluginHostSummary[] = [];

interface HostSource {
  host: PluginHostSummary;
  source: ReturnType<typeof hostTasksSource> | null;
}

/** An external store that opens a subscription per machine and gathers the results into one array. */
function createOtherHostsStore(hosts: readonly PluginHostSummary[], options: TasksOptions) {
  const sources: HostSource[] = hosts.map((host) => ({ host, source: openHostSource(host, options) }));
  let lastInputs: unknown[] = [];
  let snapshot: readonly OtherHostBoard[] = [];
  const read = (): readonly OtherHostBoard[] => {
    const live = sources.map(({ source }) => source?.getSnapshot() ?? null);
    if (live.length === lastInputs.length && live.every((value, index) => value === lastInputs[index])) return snapshot;
    lastInputs = live;
    snapshot = sources.flatMap(({ host }, index) => {
      const current = live[index];
      if (current?.ready) lastBoards.set(host.serverId, boardData(current));
      // Until the first list arrives, the last one read stands in.
      const board = current?.ready ? lastBoards.get(host.serverId)! : lastBoards.get(host.serverId);
      if (!board) return [];
      const taskHost: TaskHost = { id: host.serverId, label: host.label, offline: !current };
      return [{ host: taskHost, board: tagBoard(board, taskHost) }];
    });
    return snapshot;
  };
  return {
    subscribe(listener: () => void) {
      const releases = sources.flatMap(({ source }) => (source ? [source.subscribe(listener)] : []));
      return () => { for (const release of releases) release(); };
    },
    getSnapshot: read,
  };
}

/** Subscribes to a connected machine's list through its API; null when disconnected or the API cannot be borrowed. */
function openHostSource(host: PluginHostSummary, options: TasksOptions): ReturnType<typeof hostTasksSource> | null {
  if (host.status !== "online") return null;
  try {
    return hostTasksSource(getPaseoClient(host.serverId), options);
  } catch {
    return null;
  }
}

/**
 * The other machines' boards. With the switch off no machine is asked. A change in the machine list or connection
 * state opens new subscriptions; a reconnected machine gets a new API, so it uses a new store.
 */
export function useOtherHostTasks(homeHostId: string, options: TasksOptions, enabled: boolean): readonly OtherHostBoard[] {
  const hosts = useOtherHosts(homeHostId, enabled);
  const store = useMemo(() => createOtherHostsStore(hosts, options), [hosts, options]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/**
 * Merges other machines' cards into this machine's board, in this machine's lane order (`laneCompare`).
 * When an agent id exists on two machines, this machine's card is kept, because card keys and actions find
 * a card by agent id alone. Other machines' Done lanes show their first page only; "Show more" is this machine's.
 */
export function mergeHostTasks(home: TasksHandle, others: readonly OtherHostBoard[]): TasksHandle {
  if (others.length === 0) return home;
  const byId = new Map(home.byId);
  const added = new Map<LaneId, TaskCard[]>(LANE_ORDER.map((id) => [id, []]));
  for (const { board } of others) {
    for (const id of LANE_ORDER) {
      for (const card of board.lanes[id].cards) {
        if (byId.has(card.id)) continue;
        added.get(id)!.push(card);
      }
    }
    for (const [id, card] of board.byId) if (!byId.has(id)) byId.set(id, card);
  }
  const lanes = {} as Record<LaneId, LaneModel>;
  for (const id of LANE_ORDER) {
    const extra = added.get(id)!;
    lanes[id] = extra.length ? { ...home.lanes[id], cards: [...home.lanes[id].cards, ...extra].sort(laneCompare(id)) } : home.lanes[id];
  }
  return {
    ...home,
    lanes,
    byId,
    counts: countLanes(lanes),
    workspaces: mergeBy(home.workspaces, others.map(({ board }) => board.workspaces), (workspace: WorkspaceOption) => workspace.id),
    providers: mergeBy(home.providers, others.map(({ board }) => board.providers), (provider) => provider.id),
    labels: mergeBy(home.labels, others.map(({ board }) => board.labels), (label: TaskLabel) => label.name),
  };
}

function countLanes(lanes: Record<LaneId, LaneModel>): BoardCounts {
  return {
    needsInput: lanes.needs_input.cards.length,
    running: lanes.running.cards.length,
    review: lanes.review.cards.length,
    done: lanes.done.cards.length,
    archived: lanes.archived.cards.length,
  };
}

/** Appends other machines' entries that are not yet in this machine's list. */
function mergeBy<Item>(first: readonly Item[], rest: readonly (readonly Item[])[], keyOf: (item: Item) => string): Item[] {
  const seen = new Set(first.map(keyOf));
  const out = [...first];
  for (const list of rest) {
    for (const item of list) {
      const key = keyOf(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/**
 * The API of the card's machine: `home` for this machine's card, null for a disconnected machine's card or when
 * the API cannot be borrowed. Safe to call while rendering: Paseo returns the same object for the same connection.
 */
export function cardApi(home: PaseoApi, card: Pick<TaskCard, "host"> | null | undefined): PaseoApi | null {
  const host = card?.host;
  if (!host) return home;
  if (host.offline) return null;
  try {
    return getPaseoClient(host.id);
  } catch {
    return null;
  }
}
