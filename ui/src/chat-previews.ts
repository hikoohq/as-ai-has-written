import {
  groupListKey,
  relayListKey,
  type CatalogResponse,
  type ChatListResponse,
  type GroupSummary,
  type RelayThreadDetailResponse,
} from "./types.js";

const MAX_PREVIEWS = 6;
const MAX_EVENTS = 300;

type Preview =
  | { root: string; chat: ChatListResponse }
  | { root: string; thread: RelayThreadDetailResponse };

// Owned by a single workbench/bridge. Previews are for display only: the first
// request always reads a fresh page, never a delta based on the cached cursor.
export class ChatPreviews {
  private readonly recent = new Map<string, Preview>();

  private remember(key: string, value: Preview) {
    this.recent.delete(key);
    this.recent.set(key, value);
    if (this.recent.size > MAX_PREVIEWS) this.recent.delete(this.recent.keys().next().value!);
  }

  group({ workspaceId, rootPath }: GroupSummary) {
    const item = this.recent.get(groupListKey(workspaceId));
    return item && "chat" in item && item.root === rootPath ? item.chat : null;
  }

  saveGroup({ workspaceId, rootPath }: Pick<GroupSummary, "workspaceId" | "rootPath">, chat: ChatListResponse) {
    const events = chat.events.slice(-MAX_EVENTS);
    const message = events.find((event) => event.type === "message");
    const key = groupListKey(workspaceId);
    if (!message) {
      this.recent.delete(key);
      return;
    }
    const replyPreviews: NonNullable<ChatListResponse["replyPreviews"]> = Object.create(null);
    for (const event of events) {
      if (event.type === "message" && event.replyTo && chat.replyPreviews?.[event.replyTo]) {
        replyPreviews[event.replyTo] = chat.replyPreviews[event.replyTo];
      }
    }
    this.remember(key, {
      root: rootPath,
      chat: {
        group: chat.group, events, replyPreviews,
        oldestSeq: message.seq, totalMessages: chat.totalMessages,
        hasMore: chat.hasMore || events.length < chat.events.length,
        cursors: {}, sending: [], steering: [],
      },
    });
  }

  relay(workspaceId: string, threadId: string) {
    const item = this.recent.get(relayListKey(workspaceId, threadId));
    return item && "thread" in item ? item.thread : null;
  }

  saveRelay({ meta, workspaceName, workspaceRootPath, events }: RelayThreadDetailResponse) {
    this.remember(relayListKey(meta.workspaceId, meta.id), {
      root: workspaceRootPath,
      thread: {
        meta, workspaceName, workspaceRootPath,
        events: events.slice(-MAX_EVENTS), subagents: [],
      },
    });
  }

  forget(key: string) {
    this.recent.delete(key);
  }

  prune({ groups, workspaces, relayThreads }: CatalogResponse) {
    for (const [key, item] of this.recent) {
      if ("chat" in item) {
        if (!groups.some((g) => groupListKey(g.workspaceId) === key && g.rootPath === item.root)) this.recent.delete(key);
      } else {
        const { workspaceId, id, createdAt } = item.thread.meta;
        if (!workspaces.some((ws) => ws.id === workspaceId && ws.rootPath === item.root && !ws.rootMissing) ||
            !relayThreads?.some((t) => t.workspaceId === workspaceId && t.id === id && t.createdAt === createdAt)) {
          this.recent.delete(key);
        }
      }
    }
  }

  clear() {
    this.recent.clear();
  }
}
