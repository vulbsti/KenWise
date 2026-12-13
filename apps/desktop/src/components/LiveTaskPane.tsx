import React, { useEffect, useState } from "react";
import { ArrowUp, ExternalLink, FileCode2, Globe, Pause, Play, X, Zap } from "lucide-react";
import { api } from "../lib/api";
import { clockTime, taskStatusInfo } from "../lib/format";
import type { TaskRecord, TaskStep } from "../types/api";

interface LiveTaskPaneProps {
  task: TaskRecord | null;
  steps: TaskStep[];
  onLoadSteps: (taskId: string) => void;
  onHoldOrResume: (task: TaskRecord, type: "hold" | "carry_on") => void;
  onClose: () => void;
  onError: (msg: string) => void;
}

export const LiveTaskPane: React.FC<LiveTaskPaneProps> = ({
  task,
  steps,
  onLoadSteps,
  onHoldOrResume,
  onClose,
  onError,
}) => {
  const [steerInput, setSteerInput] = useState("");
  const [sending, setSending] = useState(false);
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [draftFiles, setDraftFiles] = useState<Array<{ path: string; bytes?: number }>>([]);
  const [selectedDraft, setSelectedDraft] = useState<string | null>(null);
  const [draftText, setDraftText] = useState<string | null>(null);
  const [showBrowserIframe, setShowBrowserIframe] = useState(false);

  useEffect(() => {
    if (!task) return;
    onLoadSteps(task.taskId);
    void api
      .taskDrafts(task.taskId)
      .then((res) => {
        const files = res.files ?? [];
        setDraftFiles(files);
        setSelectedDraft(files[0]?.path ?? null);
      })
      .catch(() => {
        setDraftFiles([]);
      });
  }, [task?.taskId, onLoadSteps]);

  useEffect(() => {
    if (!task || !selectedDraft) {
      setDraftText(null);
      return;
    }
    void api
      .taskDraftContent(task.taskId, selectedDraft)
      .then((res) => {
        setDraftText(res.draft?.text ?? (res.draft?.binary ? "(Binary file)" : "(Empty or unavailable)"));
      })
      .catch(() => setDraftText(null));
  }, [task?.taskId, selectedDraft]);

  if (!task) return null;

  const statusInfo = taskStatusInfo(task.status, task.outcome ?? task.result?.report?.outcome);
  const browserUrl = task.live?.liveViewUrl || task.live?.browserUrl;

  const toggleOutput = async (step: TaskStep) => {
    if (!step.id) return;
    const key = step.id;
    if (outputs[key] !== undefined) {
      setOutputs((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    setOutputs((prev) => ({ ...prev, [key]: "Loading output…" }));
    try {
      const res = await api.stepOutput(task.taskId, key);
      setOutputs((prev) => ({ ...prev, [key]: res.output?.text || "(no output)" }));
    } catch {
      setOutputs((prev) => ({ ...prev, [key]: "(failed to load output)" }));
    }
  };

  const handleSteer = async (mode: "next" | "interrupt") => {
    const trimmed = steerInput.trim();
    if (!trimmed) return;
    setSending(true);
    try {
      await api.steerTask(task.taskId, {
        clientMessageId: crypto.randomUUID(),
        text: trimmed,
        mode,
      });
      setSteerInput("");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <aside className="kw-drawer" aria-label="Live Task Pane">
      <div className="kw-drawer-hdr">
        <div className="kw-inline" style={{ minWidth: 0 }}>
          <span className="kw-conv-title">{task.title}</span>
          <span className={`kw-badge ${statusInfo.tone}`}>{statusInfo.label}</span>
        </div>
        <div className="kw-inline">
          {task.status === "held" ? (
            <button type="button" className="kw-btn sm" onClick={() => onHoldOrResume(task, "carry_on")}>
              <Play size={13} /> Resume
            </button>
          ) : task.status !== "completed" ? (
            <button type="button" className="kw-btn ghost sm" onClick={() => onHoldOrResume(task, "hold")}>
              <Pause size={13} /> Hold
            </button>
          ) : null}
          <button type="button" className="kw-icon-btn" onClick={onClose} aria-label="Close live pane">
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="kw-drawer-body">
        {browserUrl && (
          <section className="kw-card highlight">
            <div className="kw-card-hdr">
              <span className="kw-card-title">Live Agent Browser</span>
              <div className="kw-inline">
                <button
                  type="button"
                  className="kw-btn sm"
                  onClick={() => setShowBrowserIframe((v) => !v)}
                >
                  <Globe size={13} /> {showBrowserIframe ? "Hide inline" : "Embed view"}
                </button>
                <a className="kw-btn sm" href={browserUrl} target="_blank" rel="noopener noreferrer">
                  Take over <ExternalLink size={12} />
                </a>
              </div>
            </div>
            {showBrowserIframe && (
              <iframe
                className="kw-iframe-box"
                style={{ minHeight: 280 }}
                src={browserUrl}
                title="Live Agent Browser"
                sandbox="allow-scripts allow-same-origin allow-forms"
              />
            )}
          </section>
        )}

        <section>
          <div className="kw-section-title">
            <span>Live Steps ({steps.length})</span>
            {task.live?.model && <span className="kw-mono">{task.live.model}</span>}
          </div>
          <ul className="kw-steps">
            {steps.map((s) => (
              <li
                key={s.seq}
                className="kw-step-item"
                style={{ cursor: s.id ? "pointer" : "default" }}
                onClick={() => void toggleOutput(s)}
              >
                <div className="kw-step-top">
                  <span className="kw-step-time">{clockTime(s.endedAt || s.startedAt)}</span>
                  <span>{s.label}{s.failed ? " (failed)" : ""}</span>
                </div>
                {s.id && outputs[s.id] !== undefined && <pre className="kw-step-out">{outputs[s.id]}</pre>}
              </li>
            ))}
            {steps.length === 0 && (
              <li className="kw-step-item">
                <span className="kw-muted">{task.live?.now || "No steps recorded yet."}</span>
              </li>
            )}
          </ul>
        </section>

        {draftFiles.length > 0 && (
          <section>
            <div className="kw-section-title">
              <span>Workspace Drafts</span>
              <FileCode2 size={13} />
            </div>
            <div className="kw-inline" style={{ marginBottom: 8 }}>
              {draftFiles.slice(0, 8).map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className={`kw-btn sm${selectedDraft === f.path ? " primary" : ""}`}
                  onClick={() => setSelectedDraft(f.path)}
                >
                  {f.path}
                </button>
              ))}
            </div>
            {draftText !== null && <pre className="kw-diff">{draftText}</pre>}
          </section>
        )}
      </div>

      {task.status !== "completed" && (
        <form
          style={{ padding: 12, borderTop: "1px solid var(--border)", display: "flex", gap: 6 }}
          onSubmit={(e) => {
            e.preventDefault();
            void handleSteer("next");
          }}
        >
          <input
            className="kw-input"
            value={steerInput}
            onChange={(e) => setSteerInput(e.target.value)}
            placeholder="Steer this agent…"
            disabled={sending}
          />
          <button
            type="button"
            className="kw-btn sm"
            title="Interrupt current step immediately"
            disabled={sending || !steerInput.trim()}
            onClick={() => void handleSteer("interrupt")}
          >
            <Zap size={13} /> Now
          </button>
          <button
            type="submit"
            className="kw-btn primary sm"
            disabled={sending || !steerInput.trim()}
            aria-label="Send guidance"
          >
            <ArrowUp size={14} />
          </button>
        </form>
      )}
    </aside>
  );
};
