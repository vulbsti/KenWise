import type {
  ActionCardRecord,
  ApprovalCard,
  AssistantDeltaEvent,
  AttachmentRecord,
  ChatMessage,
  HeldState,
  PairedNodeView,
  ProjectRecord,
  ScheduleRecord,
  TaskLiveState,
  TaskRecord,
  TaskStep,
  ToolStatusEvent,
} from "../types/api";

export interface StreamSnapshotPayload {
  messages?: ChatMessage[];
  tasks?: TaskRecord[];
  thinking?: boolean;
  earlier?: boolean;
  look?: Record<string, string> | null;
  held?: HeldState | null;
  approvals?: ApprovalCard[];
  nodes?: PairedNodeView[];
  actionCards?: ActionCardRecord[];
  projects?: ProjectRecord[];
  schedules?: ScheduleRecord[];
  attachments?: AttachmentRecord[];
}

export interface StreamChangePayload extends StreamSnapshotPayload {
  steps?: TaskStep[];
  live?: TaskLiveState[];
}

export interface StreamCallbacks {
  onStatus: (status: "connecting" | "live" | "lost") => void;
  onSnapshot: (data: StreamSnapshotPayload) => void;
  onChange: (data: StreamChangePayload) => void;
  onDelta: (event: AssistantDeltaEvent) => void;
  onToolStatus: (event: ToolStatusEvent) => void;
  onActionCard: (card: ActionCardRecord) => void;
}

export class KenWiseStreamClient {
  private source: EventSource | null = null;
  private retryMs = 1_000;
  private retryTimer: number | null = null;
  private closed = false;
  private conversationId: string;
  private callbacks: StreamCallbacks;

  constructor(conversationId: string, callbacks: StreamCallbacks) {
    this.conversationId = conversationId;
    this.callbacks = callbacks;
  }

  start(): void {
    this.closed = false;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.source?.close();
    this.source = null;
  }

  private connect(): void {
    if (this.closed) return;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.source?.close();
    this.callbacks.onStatus("connecting");

    const url = `/api/assistant/stream?conversationId=${encodeURIComponent(this.conversationId)}`;
    const src = new EventSource(url);
    this.source = src;

    src.addEventListener("open", () => {
      this.retryMs = 1_000;
      this.callbacks.onStatus("live");
    });

    src.addEventListener("snapshot", (ev) => {
      try {
        this.callbacks.onSnapshot(JSON.parse((ev as MessageEvent).data) as StreamSnapshotPayload);
      } catch (err) {
        console.error("Failed to parse snapshot event:", err);
      }
    });

    src.addEventListener("change", (ev) => {
      try {
        this.callbacks.onChange(JSON.parse((ev as MessageEvent).data) as StreamChangePayload);
      } catch (err) {
        console.error("Failed to parse change event:", err);
      }
    });

    src.addEventListener("assistant_delta", (ev) => {
      try {
        this.callbacks.onDelta(JSON.parse((ev as MessageEvent).data) as AssistantDeltaEvent);
      } catch (err) {
        console.error("Failed to parse assistant_delta:", err);
      }
    });

    src.addEventListener("tool_status", (ev) => {
      try {
        this.callbacks.onToolStatus(JSON.parse((ev as MessageEvent).data) as ToolStatusEvent);
      } catch (err) {
        console.error("Failed to parse tool_status:", err);
      }
    });

    src.addEventListener("action_card", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as { card?: ActionCardRecord } | ActionCardRecord;
        const card = "card" in parsed && parsed.card ? parsed.card : (parsed as ActionCardRecord);
        if (card?.cardId) this.callbacks.onActionCard(card);
      } catch (err) {
        console.error("Failed to parse action_card:", err);
      }
    });

    src.addEventListener("error", () => {
      this.callbacks.onStatus("lost");
      if (src.readyState === EventSource.CLOSED && !this.closed) {
        this.retryTimer = window.setTimeout(() => this.connect(), this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 20_000);
      }
    });
  }
}
