import React, { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Loader2,
  Maximize2,
  Pause,
  Play,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { MarkdownView } from "./MarkdownView";
import { clockTime, dayKey, dayLabel, formatBytes, taskStatusInfo } from "../lib/format";
import type {
  ActionCardRecord,
  ArtifactPreview,
  AttachmentRecord,
  ChatMessage,
  TaskRecord,
  TaskStep,
  ToolStatusEvent,
} from "../types/api";
import type { StreamingMessageState } from "../store/useKenWiseStore";

interface ChatStreamProps {
  loaded: boolean;
  hasModelConfigured: boolean;
  setupLoaded: boolean;
  messages: ChatMessage[];
  tasksMap: Map<string, TaskRecord>;
  stepsMap: Map<string, TaskStep[]>;
  attachmentsById: Map<string, AttachmentRecord>;
  actionCards: ActionCardRecord[];
  thinking: boolean;
  earlier: boolean;
  streaming: StreamingMessageState | null;
  toolStatuses: ToolStatusEvent[];
  onLoadEarlier: () => void;
  onHoldOrResume: (task: TaskRecord, type: "hold" | "carry_on") => void;
  onLoadSteps: (taskId: string) => void;
  onPopOutTask: (taskId: string) => void;
  onResolveActionCard: (cardId: string, decision: "accept" | "dismiss" | "snooze") => void;
  onPreviewArtifact: (artifact: ArtifactPreview) => void;
  onOpenSettings: (tab?: "accounts" | "files" | "engine" | "look", addMode?: "sub" | "key" | "own" | "cli") => void;
  onOpenConnect: () => void;
  onRevokeGrant: (grantId: string) => void;
}

function InlineWorkCard({
  task,
  steps,
  onHoldOrResume,
  onLoadSteps,
  onPopOut,
}: {
  task: TaskRecord;
  steps?: TaskStep[];
  onHoldOrResume: (task: TaskRecord, type: "hold" | "carry_on") => void;
  onLoadSteps: (taskId: string) => void;
  onPopOut: (taskId: string) => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [watching, setWatching] = useState(false);
  const statusInfo = taskStatusInfo(task.status, task.outcome ?? task.result?.report?.outcome);
  const resting = task.status === "completed" || task.status === "held";
  const browserUrl = task.live?.liveViewUrl || task.live?.browserUrl;

  const toggleWatch = () => {
    const next = !watching;
    setWatching(next);
    if (next && !steps?.length) onLoadSteps(task.taskId);
  };

  const summaryLine =
    task.status === "held"
      ? "On hold. Everything produced so far is kept; resume any time."
      : task.status === "completed"
        ? task.result?.summary || task.result?.report?.answer?.slice(0, 180) || "Delivered."
        : task.live?.now
          ? `Now: ${task.live.now}`
          : task.status === "verifying"
            ? "Reviewing deliverable against brief…"
            : "Agent working in isolated workspace…";

  return (
    <section className={`kw-card${task.status === "waiting" ? " warn" : ""}`}>
      <div className="kw-card-hdr">
        <span className="kw-card-title">{task.title || "Background task"}</span>
        <span className={`kw-badge ${statusInfo.tone}`}>
          <span className={`kw-dot ${statusInfo.tone}${task.status === "running" ? " pulse" : ""}`} />
          {statusInfo.label}
        </span>
      </div>

      <div className="kw-card-sub">{summaryLine}</div>

      {watching && (
        <ul className="kw-steps">
          {(steps ?? []).slice(-10).map((s) => (
            <li key={s.seq} className="kw-step-item">
              <div className="kw-step-top">
                <span className="kw-step-time">{clockTime(s.endedAt || s.startedAt)}</span>
                <span>{s.label}{s.failed ? " (failed)" : ""}</span>
              </div>
            </li>
          ))}
          {(!steps || !steps.length) && (
            <li className="kw-step-item">
              <span className="kw-muted">Waiting for agent steps…</span>
            </li>
          )}
        </ul>
      )}

      {detailsOpen && (
        <div className="kw-stack" style={{ paddingTop: 4, borderTop: "1px solid var(--border)" }}>
          {(task.brief?.objective || task.request) && (
            <div>
              <div className="kw-section-title">Brief</div>
              <div className="kw-card-sub">{task.brief?.objective || task.request}</div>
            </div>
          )}
          {task.result?.report?.answer && (
            <div>
              <div className="kw-section-title">Result</div>
              <MarkdownView content={task.result.report.answer} />
            </div>
          )}
          {task.artifacts && task.artifacts.length > 0 && (
            <div>
              <div className="kw-section-title">Deliverables</div>
              <div className="kw-inline">
                {task.artifacts.map((art) => (
                  <a
                    key={art.artifactId}
                    className="kw-btn sm"
                    href={`/api/assistant/artifacts/${encodeURIComponent(art.artifactId)}`}
                    download={art.relativePath?.split("/").at(-1) || "artifact"}
                  >
                    <Download size={13} />
                    {art.title || art.relativePath?.split("/").at(-1) || "File"}
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="kw-card-acts">
        <button type="button" className="kw-btn ghost sm" onClick={() => setDetailsOpen((o) => !o)}>
          {detailsOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          {detailsOpen ? "Less" : "Details"}
        </button>
        <button type="button" className="kw-btn ghost sm" onClick={toggleWatch}>
          <Terminal size={13} />
          {watching ? "Hide steps" : "Watch"}
        </button>
        <button type="button" className="kw-btn ghost sm" onClick={() => onPopOut(task.taskId)}>
          <Maximize2 size={13} />
          Pop out
        </button>
        {browserUrl && (
          <a className="kw-btn sm" href={browserUrl} target="_blank" rel="noopener noreferrer">
            <Globe size={13} />
            Take over browser
            <ExternalLink size={12} />
          </a>
        )}
        {!resting && (
          <button type="button" className="kw-btn ghost sm" onClick={() => onHoldOrResume(task, "hold")}>
            <Pause size={13} />
            Hold
          </button>
        )}
        {task.status === "held" && (
          <button type="button" className="kw-btn sm" onClick={() => onHoldOrResume(task, "carry_on")}>
            <Play size={13} />
            Resume
          </button>
        )}
      </div>
    </section>
  );
}

function InlineActionCard({
  card,
  onResolve,
}: {
  card: ActionCardRecord;
  onResolve: (cardId: string, decision: "accept" | "dismiss" | "snooze") => void;
}) {
  return (
    <section className="kw-card highlight" data-action-card={card.cardId}>
      <div className="kw-card-hdr">
        <div className="kw-inline">
          <Sparkles size={15} color="var(--accent)" />
          <span className="kw-card-title">{card.title}</span>
        </div>
        <span className="kw-badge accent">{card.kind || "Proactive"}</span>
      </div>
      <div className="kw-card-sub">{card.summary}</div>
      <div className="kw-card-acts">
        <button type="button" className="kw-btn primary sm" onClick={() => onResolve(card.cardId, "accept")}>
          <Check size={13} />
          {card.actionLabel || "Accept"}
        </button>
        <button type="button" className="kw-btn sm" onClick={() => onResolve(card.cardId, "snooze")}>
          <Clock size={13} />
          Snooze
        </button>
        <button type="button" className="kw-btn ghost sm" onClick={() => onResolve(card.cardId, "dismiss")}>
          <X size={13} />
          Dismiss
        </button>
      </div>
    </section>
  );
}

export const ChatStream: React.FC<ChatStreamProps> = ({
  loaded,
  hasModelConfigured,
  setupLoaded,
  messages,
  tasksMap,
  stepsMap,
  attachmentsById,
  actionCards,
  thinking,
  earlier,
  streaming,
  toolStatuses,
  onLoadEarlier,
  onHoldOrResume,
  onLoadSteps,
  onPopOutTask,
  onResolveActionCard,
  onPreviewArtifact,
  onOpenSettings,
  onOpenConnect,
  onRevokeGrant,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [following, setFollowing] = useState(true);

  const scrollToBottom = (smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  };

  // Respect user scroll-up; only autoscroll when pinned near bottom
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setFollowing(distanceFromBottom < 72);
  };

  useEffect(() => {
    if (following) scrollToBottom(false);
  }, [messages.length, streaming?.text, toolStatuses.length, actionCards.length, thinking, following]);

  // First-run onboarding when zero model connections exist and chat is empty
  if (setupLoaded && !hasModelConfigured && messages.length === 0) {
    return (
      <div className="kw-stream-wrap">
        <div className="kw-empty">
          <svg className="kw-mark" style={{ width: 42, height: 42 }} viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="8.5" />
            <circle className="pupil" cx="14.6" cy="9.4" r="2.3" />
          </svg>
          <h1>Connect a model to start KenWise</h1>
          <p>
            Use a subscription you already pay for, an API key, an installed CLI harness, or your own local endpoint.
            Credentials stay encrypted on your machine.
          </p>
          <div className="kw-opt-grid">
            <button type="button" className="kw-opt-card" onClick={() => onOpenSettings("accounts", "sub")}>
              <b>Sign in with OAuth</b>
              <span>Use an existing model subscription</span>
            </button>
            <button type="button" className="kw-opt-card" onClick={() => onOpenSettings("accounts", "key")}>
              <b>Paste an API key</b>
              <span>OpenAI, Anthropic, Google, OpenRouter…</span>
            </button>
            <button type="button" className="kw-opt-card" onClick={() => onOpenSettings("accounts", "own")}>
              <b>Local / custom endpoint</b>
              <span>Ollama, LM Studio, vLLM, compatible server</span>
            </button>
            <button type="button" className="kw-opt-card" onClick={() => onOpenSettings("accounts", "cli")}>
              <b>Installed CLI harness</b>
              <span>Claude Code, Codex CLI, or Gemini CLI</span>
            </button>
          </div>
          {window.kenwiseDesktop && (
            <button type="button" className="kw-btn ghost" onClick={onOpenConnect}>
              Have a remote KenWise Server? Connect instead →
            </button>
          )}
        </div>
      </div>
    );
  }

  // Empty conversation welcome state
  if (loaded && messages.length === 0 && !streaming && !thinking && actionCards.length === 0) {
    return (
      <div className="kw-stream-wrap">
        <div className="kw-empty">
          <svg className="kw-mark" style={{ width: 38, height: 38 }} viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="8.5" />
            <circle className="pupil" cx="14.6" cy="9.4" r="2.3" />
          </svg>
          <h1>What should we work on?</h1>
          <p>
            Say it roughly. KenWise keeps your Active Memory crisp, delegates deep work to persistent specialists, and
            surfaces only the approvals and briefs that need your call.
          </p>
        </div>
      </div>
    );
  }

  let lastDay = "";

  return (
    <div className="kw-stream-wrap">
      <div ref={scrollRef} className="kw-stream" onScroll={handleScroll}>
        <div className="kw-col">
          {earlier && (
            <div style={{ display: "flex", justifyContent: "center" }}>
              <button type="button" className="kw-btn sm" onClick={onLoadEarlier}>
                Load earlier messages
              </button>
            </div>
          )}

          {messages.map((msg) => {
            const dk = dayKey(msg.createdAt);
            const showDay = dk !== lastDay;
            lastDay = dk;

            const linkedTaskIds = [
              ...(msg.work?.map((w) => w.taskId) ?? []),
              ...(msg.taskId && !msg.work?.some((w) => w.taskId === msg.taskId) ? [msg.taskId] : []),
            ];
            const linkedTasks = linkedTaskIds
              .map((id) => tasksMap.get(id))
              .filter((t): t is TaskRecord => Boolean(t && !t.parentTaskId));

            const msgAttachments: AttachmentRecord[] = [
              ...(msg.attachments ?? []),
              ...((msg.attachmentIds ?? [])
                .filter((id) => !msg.attachments?.some((a) => a.attachmentId === id))
                .map((id) => attachmentsById.get(id))
                .filter((a): a is AttachmentRecord => Boolean(a))),
            ];

            return (
              <React.Fragment key={msg.clientMessageId || msg.messageId}>
                {showDay && <div className="kw-day-divider">{dayLabel(msg.createdAt)}</div>}

                <article className={`kw-msg ${msg.role === "user" ? "user" : "assistant"}`} data-message-id={msg.messageId}>
                  {msg.role === "user" ? (
                    <>
                      {msgAttachments.length > 0 && (
                        <div className="kw-attach-chips" style={{ justifyContent: "flex-end" }}>
                          {msgAttachments.map((att) => {
                            const isImg = att.kind === "image" || att.mimeType.startsWith("image/");
                            const href = att.url || `/api/v1/attachments/${encodeURIComponent(att.attachmentId)}`;
                            return (
                              <a
                                key={att.attachmentId}
                                className="kw-attach-chip"
                                href={href}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{ textDecoration: "none" }}
                              >
                                {isImg ? <img src={href} alt={att.filename} /> : <FileText size={14} />}
                                <span>{att.filename}</span>
                                <span className="kw-muted">{formatBytes(att.bytes)}</span>
                              </a>
                            );
                          })}
                        </div>
                      )}
                      <div className={`kw-user-bubble${msg.pending ? " pending" : ""}`}>{msg.content}</div>
                      <div className="kw-msg-meta">
                        <span>{clockTime(msg.createdAt)}</span>
                        {msg.pending && <span>{msg.failed ? "Failed — retrying" : "Sending…"}</span>}
                      </div>
                    </>
                  ) : (
                    <div className="kw-assistant-body">
                      <MarkdownView content={msg.content} onPreviewArtifact={onPreviewArtifact} />
                      {msg.grants && msg.grants.length > 0 && (
                        <div className="kw-inline" style={{ marginTop: 8 }}>
                          {msg.grants.map((g) => (
                            <span key={g.id} className="kw-badge">
                              Writable: <code className="kw-mono">{g.shown}</code>
                              {!g.taken && (
                                <button
                                  type="button"
                                  className="kw-btn ghost sm"
                                  style={{ padding: "1px 5px" }}
                                  onClick={() => onRevokeGrant(g.id)}
                                >
                                  Revoke
                                </button>
                              )}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="kw-msg-meta" style={{ marginTop: 6 }}>
                        <span>KenWise · {clockTime(msg.createdAt)}</span>
                      </div>
                    </div>
                  )}

                  {linkedTasks.map((task) => (
                    <InlineWorkCard
                      key={task.taskId}
                      task={task}
                      steps={stepsMap.get(task.taskId)}
                      onHoldOrResume={onHoldOrResume}
                      onLoadSteps={onLoadSteps}
                      onPopOut={onPopOutTask}
                    />
                  ))}
                </article>
              </React.Fragment>
            );
          })}

          {/* Proactive Action Cards inline in stream */}
          {actionCards.map((card) => (
            <InlineActionCard key={card.cardId} card={card} onResolve={onResolveActionCard} />
          ))}

          {/* Live Brain tool-status pills + real-time streaming response */}
          {(toolStatuses.length > 0 || streaming || thinking) && (
            <article className="kw-msg assistant" aria-live="polite">
              {toolStatuses.length > 0 && (
                <div className="kw-tool-pills">
                  {toolStatuses.map((ts, idx) => (
                    <span key={`${ts.tool}-${ts.label}-${idx}`} className={`kw-tool-pill ${ts.state}`}>
                      {ts.state === "running" && <Loader2 size={12} className="spin" />}
                      {ts.state === "done" && <Check size={12} />}
                      {ts.state === "error" && <X size={12} />}
                      <span>{ts.label || ts.tool}</span>
                    </span>
                  ))}
                </div>
              )}

              {streaming && streaming.text ? (
                <div className="kw-assistant-body">
                  <MarkdownView content={streaming.text} onPreviewArtifact={onPreviewArtifact} />
                  {!streaming.done && <span className="kw-stream-caret" aria-hidden="true" />}
                </div>
              ) : (
                thinking && (
                  <div className="kw-thinking-dots" role="status" aria-label="KenWise is thinking">
                    <span className="d" />
                    <span className="d" />
                    <span className="d" />
                    <span style={{ marginLeft: 4 }}>Thinking…</span>
                  </div>
                )
              )}
            </article>
          )}
        </div>
      </div>

      {!following && (
        <button
          type="button"
          className="kw-btn kw-jump-bottom"
          onClick={() => {
            setFollowing(true);
            scrollToBottom(true);
          }}
        >
          <ArrowDown size={14} />
          Jump to latest
        </button>
      )}
    </div>
  );
};
