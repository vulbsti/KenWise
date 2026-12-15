import React, { useCallback, useEffect, useState } from "react";
import {
  Bot,
  Brain,
  CalendarClock,
  Check,
  Clock,
  ExternalLink,
  FileText,
  GitCommitHorizontal,
  Globe,
  History,
  Laptop,
  Maximize2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { DiffViewer } from "./DiffViewer";
import { formatBytes, parseCapabilities, shortWhen, taskStatusInfo } from "../lib/format";
import type {
  ActionCardRecord,
  ApprovalCard,
  GitHistoryEntry,
  MemoryFileSummary,
  PairedNodeView,
  ProjectRecord,
  ScheduleKind,
  ScheduleRecord,
  SpecialistView,
  StandingMandate,
  TaskRecord,
} from "../types/api";

export type ControlTab = "workforce" | "approvals" | "memory" | "routines";

interface ControlPanelProps {
  tab: ControlTab | null;
  initialMemoryPath?: string | null;
  tasks: TaskRecord[];
  agents: SpecialistView[];
  approvals: ApprovalCard[];
  actionCards: ActionCardRecord[];
  nodes: PairedNodeView[];
  schedules: ScheduleRecord[];
  projects: ProjectRecord[];
  onTabChange: (tab: ControlTab) => void;
  onClose: () => void;
  onPopOutTask: (taskId: string) => void;
  onHoldOrResume: (task: TaskRecord, type: "hold" | "carry_on") => void;
  onDecideApproval: (approvalId: string, decision: "approve" | "dismiss") => void;
  onResolveActionCard: (cardId: string, decision: "accept" | "dismiss" | "snooze") => void;
  onSchedulesChange: (schedules: ScheduleRecord[]) => void;
  onAgentsChange: (agents: SpecialistView[]) => void;
  onStatus: (msg: string) => void;
}

const CRON_PRESETS = [
  { label: "Daily 08:00 (Morning Brief)", value: "0 8 * * *" },
  { label: "Weekdays 09:00", value: "0 9 * * 1-5" },
  { label: "Every hour", value: "0 * * * *" },
  { label: "Every 6 hours", value: "0 */6 * * *" },
  { label: "Mondays 10:00", value: "0 10 * * 1" },
];

export const ControlPanel: React.FC<ControlPanelProps> = ({
  tab,
  initialMemoryPath,
  tasks,
  agents,
  approvals,
  actionCards,
  nodes,
  schedules,
  projects,
  onTabChange,
  onClose,
  onPopOutTask,
  onHoldOrResume,
  onDecideApproval,
  onResolveActionCard,
  onSchedulesChange,
  onAgentsChange,
  onStatus,
}) => {
  // --- Workforce & Specialist Git Diff Inspector state ---
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [agentHistory, setAgentHistory] = useState<GitHistoryEntry[]>([]);
  const [loadingAgentHistory, setLoadingAgentHistory] = useState(false);
  const [showNewAgent, setShowNewAgent] = useState(false);
  const [newAgentName, setNewAgentName] = useState("");
  const [newAgentDesc, setNewAgentDesc] = useState("");
  const [creatingAgent, setCreatingAgent] = useState(false);

  // --- Active Memory Inspector state ---
  const [memoryFiles, setMemoryFiles] = useState<MemoryFileSummary[]>([]);
  const [selectedMemPath, setSelectedMemPath] = useState<string>("INDEX.md");
  const [memContent, setMemContent] = useState<string>("");
  const [memDirty, setMemDirty] = useState(false);
  const [memRationale, setMemRationale] = useState("");
  const [memHistory, setMemHistory] = useState<GitHistoryEntry[]>([]);
  const [memView, setMemView] = useState<"edit" | "history" | "archive">("edit");
  const [savingMem, setSavingMem] = useState(false);
  const [archiveQuery, setArchiveQuery] = useState("");
  const [archiveResult, setArchiveResult] = useState<{ brief?: string; items?: Array<Record<string, unknown>> } | null>(null);

  // --- Routines / Schedules state ---
  const [showNewSchedule, setShowNewSchedule] = useState(false);
  const [schedName, setSchedName] = useState("");
  const [schedKind, setSchedKind] = useState<ScheduleKind>("morning_brief");
  const [schedCron, setSchedCron] = useState("0 8 * * *");
  const [schedPrompt, setSchedPrompt] = useState("");
  const [schedAgentId, setSchedAgentId] = useState("");
  const [schedProjectId, setSchedProjectId] = useState("");
  const [runningScheduleId, setRunningScheduleId] = useState<string | null>(null);

  // --- Tier-2 Standing Mandates state ---
  const [mandates, setMandates] = useState<StandingMandate[]>([]);
  const [showNewMandate, setShowNewMandate] = useState(false);
  const [mandateTitle, setMandateTitle] = useState("");
  const [mandateKind, setMandateKind] = useState("file_patch");
  const [mandateScope, setMandateScope] = useState("");
  const [mandateMaxRuns, setMandateMaxRuns] = useState("10");

  const loadMandates = useCallback(async () => {
    try {
      const res = await api.listMandates();
      setMandates(res.mandates ?? []);
    } catch {
      // ignore on older engines
    }
  }, []);

  useEffect(() => {
    if (tab === "approvals") void loadMandates();
  }, [tab, loadMandates]);

  const handleCreateMandate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mandateTitle.trim()) return;
    try {
      await api.createMandate({
        title: mandateTitle.trim(),
        kind: mandateKind,
        scopePrefix: mandateScope.trim() || undefined,
        maxRunsPerWindow: Math.max(1, Number(mandateMaxRuns) || 10),
      });
      setMandateTitle("");
      setMandateScope("");
      setShowNewMandate(false);
      await loadMandates();
      onStatus("Standing mandate created.");
    } catch (err) {
      onStatus(`Could not create mandate: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRevokeMandate = async (mandateId: string) => {
    try {
      await api.revokeMandate(mandateId, "Revoked from Desktop");
      await loadMandates();
      onStatus("Standing mandate revoked immediately.");
    } catch (err) {
      onStatus(`Could not revoke mandate: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const loadMemoryList = useCallback(async () => {
    try {
      const idx = await api.memoryIndex();
      setMemoryFiles(idx.files ?? []);
    } catch (err) {
      onStatus(`Memory load failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [onStatus]);

  const loadMemoryFile = useCallback(
    async (relPath: string) => {
      setSelectedMemPath(relPath);
      try {
        const res = await api.readMemoryFile(relPath, true);
        setMemContent(res.content ?? "");
        setMemHistory(res.history ?? []);
        setMemDirty(false);
      } catch (err) {
        onStatus(`Could not read ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [onStatus],
  );

  useEffect(() => {
    if (tab === "memory") {
      void loadMemoryList();
      void loadMemoryFile(initialMemoryPath || selectedMemPath || "INDEX.md");
    }
    if (tab === "routines") {
      void api.listSchedules().then((r) => onSchedulesChange(r.schedules ?? [])).catch(() => {});
    }
    if (tab === "workforce") {
      void api.listAgents().then((r) => onAgentsChange(r.agents ?? [])).catch(() => {});
    }
  }, [tab, initialMemoryPath]);

  const loadAgentEvolution = async (agentId: string) => {
    if (selectedAgentId === agentId) {
      setSelectedAgentId(null);
      return;
    }
    setSelectedAgentId(agentId);
    setLoadingAgentHistory(true);
    try {
      const res = await api.agentHistory(agentId);
      setAgentHistory(res.history ?? []);
    } catch (err) {
      onStatus(`Could not load evolution history: ${err instanceof Error ? err.message : String(err)}`);
      setAgentHistory([]);
    } finally {
      setLoadingAgentHistory(false);
    }
  };

  const handleRevertAgent = async (agentId: string, entry: GitHistoryEntry) => {
    try {
      await api.revertAgent(agentId, entry.evolutionId ? { evolutionId: entry.evolutionId } : { commitSha: entry.sha });
      onStatus(`Reverted commit ${entry.sha.slice(0, 7)} on ${agentId}.`);
      const res = await api.agentHistory(agentId);
      setAgentHistory(res.history ?? []);
      const agentsRes = await api.listAgents();
      onAgentsChange(agentsRes.agents ?? []);
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newAgentName.trim()) return;
    setCreatingAgent(true);
    try {
      const res = await api.createAgent({
        name: newAgentName.trim(),
        description: newAgentDesc.trim(),
        archetype: "openclaw_specialist",
      });
      onAgentsChange([...agents, res.agent]);
      setNewAgentName("");
      setNewAgentDesc("");
      setShowNewAgent(false);
      onStatus(`Created specialist "${res.agent.name}".`);
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingAgent(false);
    }
  };

  const handleSaveMemory = async () => {
    setSavingMem(true);
    try {
      await api.writeMemoryFile(
        selectedMemPath,
        memContent,
        memRationale.trim() || `edit(${selectedMemPath}): updated from desktop inspector`,
      );
      setMemRationale("");
      setMemDirty(false);
      onStatus(`Committed ${selectedMemPath} to Active Memory.`);
      await Promise.all([loadMemoryList(), loadMemoryFile(selectedMemPath)]);
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMem(false);
    }
  };

  const handleRevertMemory = async (sha: string) => {
    try {
      await api.revertMemory(selectedMemPath, sha);
      onStatus(`Reverted ${selectedMemPath} to ${sha.slice(0, 7)}.`);
      await Promise.all([loadMemoryList(), loadMemoryFile(selectedMemPath)]);
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSearchArchive = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!archiveQuery.trim()) return;
    try {
      const res = await api.searchArchive(archiveQuery.trim());
      setArchiveResult(res);
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schedName.trim()) return;
    try {
      const res = await api.createSchedule({
        name: schedName.trim(),
        kind: schedKind,
        cron: schedCron.trim() || "0 8 * * *",
        prompt: schedPrompt.trim() || "Prepare a concise proactive brief based on Active Memory and recent work.",
        agentId: schedAgentId || undefined,
        projectId: schedProjectId || undefined,
        enabled: true,
      });
      onSchedulesChange([res.schedule, ...schedules]);
      setSchedName("");
      setSchedPrompt("");
      setShowNewSchedule(false);
      onStatus(`Routine "${res.schedule.name}" created.`);
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleSchedule = async (s: ScheduleRecord) => {
    try {
      const res = await api.updateSchedule(s.scheduleId, { enabled: !s.enabled });
      onSchedulesChange(schedules.map((item) => (item.scheduleId === s.scheduleId ? res.schedule : item)));
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunScheduleNow = async (s: ScheduleRecord) => {
    setRunningScheduleId(s.scheduleId);
    try {
      const res = await api.runScheduleNow(s.scheduleId);
      onSchedulesChange(schedules.map((item) => (item.scheduleId === s.scheduleId ? res.schedule : item)));
      onStatus(`Triggered "${s.name}" now.`);
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningScheduleId(null);
    }
  };

  const handleDeleteSchedule = async (scheduleId: string) => {
    try {
      await api.deleteSchedule(scheduleId);
      onSchedulesChange(schedules.filter((s) => s.scheduleId !== scheduleId));
      onStatus("Routine deleted.");
    } catch (err) {
      onStatus(err instanceof Error ? err.message : String(err));
    }
  };

  if (!tab) return null;

  const pendingTotal = approvals.length + actionCards.length;

  return (
    <aside className="kw-drawer" aria-label="Control Surface">
      <div className="kw-drawer-hdr">
        <div className="kw-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "workforce"}
            className={`kw-tab${tab === "workforce" ? " active" : ""}`}
            onClick={() => onTabChange("workforce")}
          >
            <Bot size={13} /> Workforce
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "approvals"}
            className={`kw-tab${tab === "approvals" ? " active" : ""}`}
            onClick={() => onTabChange("approvals")}
          >
            <ShieldCheck size={13} />
            Approvals
            {pendingTotal > 0 && <span className="kw-count-pill">{pendingTotal}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "memory"}
            className={`kw-tab${tab === "memory" ? " active" : ""}`}
            onClick={() => onTabChange("memory")}
          >
            <Brain size={13} /> Memory
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "routines"}
            className={`kw-tab${tab === "routines" ? " active" : ""}`}
            onClick={() => onTabChange("routines")}
          >
            <CalendarClock size={13} /> Routines
          </button>
        </div>
        <button type="button" className="kw-icon-btn" onClick={onClose} aria-label="Close panel">
          <X size={16} />
        </button>
      </div>

      <div className="kw-drawer-body">
        {/* ================= WORKFORCE & SPECIALISTS ================= */}
        {tab === "workforce" && (
          <>
            <section>
              <div className="kw-section-title">
                <span>Active &amp; Recent Tasks ({tasks.length})</span>
              </div>
              <div className="kw-stack">
                {tasks.slice(0, 12).map((task) => {
                  const st = taskStatusInfo(task.status, task.outcome ?? task.result?.report?.outcome);
                  const browserUrl = task.live?.liveViewUrl || task.live?.browserUrl;
                  return (
                    <div key={task.taskId} className="kw-card">
                      <div className="kw-card-hdr">
                        <span className="kw-card-title">{task.title}</span>
                        <span className={`kw-badge ${st.tone}`}>
                          <span className={`kw-dot ${st.tone}${task.status === "running" ? " pulse" : ""}`} />
                          {st.label}
                        </span>
                      </div>
                      <div className="kw-card-sub">
                        {task.live?.now || task.result?.summary || `Updated ${shortWhen(task.updatedAt)}`}
                      </div>
                      <div className="kw-card-acts">
                        <button type="button" className="kw-btn sm" onClick={() => onPopOutTask(task.taskId)}>
                          <Maximize2 size={12} /> Inspect &amp; Steer
                        </button>
                        {browserUrl && (
                          <a className="kw-btn sm" href={browserUrl} target="_blank" rel="noopener noreferrer">
                            <Globe size={12} /> Browser <ExternalLink size={11} />
                          </a>
                        )}
                        {task.status === "held" ? (
                          <button type="button" className="kw-btn ghost sm" onClick={() => onHoldOrResume(task, "carry_on")}>
                            <Play size={12} /> Resume
                          </button>
                        ) : task.status !== "completed" ? (
                          <button type="button" className="kw-btn ghost sm" onClick={() => onHoldOrResume(task, "hold")}>
                            <Pause size={12} /> Hold
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
                {tasks.length === 0 && (
                  <p className="kw-muted">No tasks yet. Delegate work in chat and watch it stream here.</p>
                )}
              </div>
            </section>

            <section>
              <div className="kw-section-title">
                <span>Persistent Specialists ({agents.length})</span>
                <button type="button" className="kw-btn ghost sm" onClick={() => setShowNewAgent((v) => !v)}>
                  <Plus size={13} /> New Specialist
                </button>
              </div>

              {showNewAgent && (
                <form className="kw-card" style={{ marginBottom: 10 }} onSubmit={handleCreateAgent}>
                  <div className="kw-field">
                    <label>Specialist name</label>
                    <input
                      className="kw-input"
                      value={newAgentName}
                      onChange={(e) => setNewAgentName(e.target.value)}
                      placeholder="e.g. Research Ops"
                      required
                    />
                  </div>
                  <div className="kw-field">
                    <label>Role &amp; focus</label>
                    <input
                      className="kw-input"
                      value={newAgentDesc}
                      onChange={(e) => setNewAgentDesc(e.target.value)}
                      placeholder="Maintains market research & competitor briefings"
                    />
                  </div>
                  <div className="kw-card-acts">
                    <button type="submit" className="kw-btn primary sm" disabled={creatingAgent}>
                      Create
                    </button>
                    <button type="button" className="kw-btn ghost sm" onClick={() => setShowNewAgent(false)}>
                      Cancel
                    </button>
                  </div>
                </form>
              )}

              <div className="kw-stack">
                {agents.map((agent) => {
                  const expanded = selectedAgentId === agent.agentId;
                  return (
                    <div key={agent.agentId} className="kw-card">
                      <div className="kw-card-hdr">
                        <div>
                          <div className="kw-card-title">{agent.name}</div>
                          <div className="kw-muted kw-mono" style={{ fontSize: 11.5 }}>
                            {agent.agentId} · v{agent.version} · {agent.archetype}
                          </div>
                        </div>
                        <span className={`kw-badge ${agent.status === "running" ? "ok" : ""}`}>
                          {agent.status}
                        </span>
                      </div>
                      {agent.description && <div className="kw-card-sub">{agent.description}</div>}
                      <div className="kw-card-acts">
                        <button
                          type="button"
                          className="kw-btn sm"
                          onClick={() => void loadAgentEvolution(agent.agentId)}
                        >
                          <History size={12} />
                          {expanded ? "Hide Git History" : "Evolution Diff History"}
                        </button>
                      </div>

                      {expanded && (
                        <div className="kw-stack" style={{ paddingTop: 8, borderTop: "1px solid var(--border)" }}>
                          {loadingAgentHistory && <span className="kw-muted">Loading git history…</span>}
                          {!loadingAgentHistory && agentHistory.length === 0 && (
                            <span className="kw-muted">No evolution commits recorded yet.</span>
                          )}
                          {agentHistory.map((entry, idx) => {
                            const canRevert = entry.evolutionId
                              ? entry.status !== "reverted"
                              : !entry.message.startsWith("init(") &&
                                !entry.message.startsWith("Revert ") &&
                                idx < agentHistory.length - 1;
                            return (
                            <div key={entry.sha || idx} className="kw-stack" style={{ gap: 6 }}>
                              <div className="kw-card-hdr">
                                <div className="kw-inline" style={{ minWidth: 0 }}>
                                  <GitCommitHorizontal size={13} color="var(--accent)" />
                                  <span className="kw-mono" style={{ fontSize: 11.5 }}>
                                    {entry.sha.slice(0, 7)}
                                  </span>
                                  <span className="kw-card-sub" style={{ fontSize: 12 }}>
                                    {entry.message}
                                  </span>
                                </div>
                                {entry.status === "reverted" ? (
                                  <span className="kw-badge">Reverted</span>
                                ) : canRevert ? (
                                  <button
                                    type="button"
                                    className="kw-btn sm"
                                    onClick={() => void handleRevertAgent(agent.agentId, entry)}
                                    title="Undo this evolution commit"
                                  >
                                    <RotateCcw size={12} /> Revert
                                  </button>
                                ) : null}
                              </div>
                              <div className="kw-muted" style={{ fontSize: 11 }}>{shortWhen(entry.date)}</div>
                              {entry.diff && <DiffViewer diff={entry.diff} maxHeight={180} />}
                            </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
                {agents.length === 0 && (
                  <p className="kw-muted">No persistent specialists created yet.</p>
                )}
              </div>
            </section>
          </>
        )}

        {/* ================= APPROVALS & PAIRED NODES ================= */}
        {tab === "approvals" && (
          <>
            <section>
              <div className="kw-section-title">
                <span>Tier-1 Approvals ({approvals.length})</span>
              </div>
              <div className="kw-stack">
                {approvals.map((card) => (
                  <article key={card.approvalId} className="kw-card warn" data-approval-id={card.approvalId}>
                    <div className="kw-card-hdr">
                      <span className="kw-card-title">{card.title}</span>
                      <span className="kw-badge warn">
                        {card.kind === "file_patch" || card.kind === "node_file_patch" ? "Diff & Apply" : "Tier 1"}
                      </span>
                    </div>
                    <div className="kw-card-sub">{card.summary}</div>
                    {card.targetPath && (
                      <div className="kw-mono kw-muted" style={{ fontSize: 12 }}>
                        {card.targetPath}
                      </div>
                    )}
                    {card.previewDiff && <DiffViewer diff={card.previewDiff} maxHeight={240} />}
                    <div className="kw-card-acts">
                      <button
                        type="button"
                        className="kw-btn primary sm"
                        onClick={() => onDecideApproval(card.approvalId, "approve")}
                      >
                        <Check size={13} /> Approve &amp; Apply
                      </button>
                      <button
                        type="button"
                        className="kw-btn ghost sm"
                        onClick={() => onDecideApproval(card.approvalId, "dismiss")}
                      >
                        <X size={13} /> Reject
                      </button>
                    </div>
                  </article>
                ))}
                {approvals.length === 0 && (
                  <p className="kw-muted">No pending Tier-1 approvals.</p>
                )}
              </div>
            </section>

            <section>
              <div className="kw-section-title">
                <span>Proactive Action Cards ({actionCards.length})</span>
              </div>
              <div className="kw-stack">
                {actionCards.map((card) => (
                  <article key={card.cardId} className="kw-card highlight">
                    <div className="kw-card-hdr">
                      <div className="kw-inline">
                        <Sparkles size={14} color="var(--accent)" />
                        <span className="kw-card-title">{card.title}</span>
                      </div>
                      <span className="kw-badge accent">{card.kind}</span>
                    </div>
                    <div className="kw-card-sub">{card.summary}</div>
                    <div className="kw-card-acts">
                      <button
                        type="button"
                        className="kw-btn primary sm"
                        onClick={() => onResolveActionCard(card.cardId, "accept")}
                      >
                        <Check size={13} /> {card.actionLabel || "Accept"}
                      </button>
                      <button
                        type="button"
                        className="kw-btn sm"
                        onClick={() => onResolveActionCard(card.cardId, "snooze")}
                      >
                        <Clock size={13} /> Snooze
                      </button>
                      <button
                        type="button"
                        className="kw-btn ghost sm"
                        onClick={() => onResolveActionCard(card.cardId, "dismiss")}
                      >
                        <X size={13} /> Dismiss
                      </button>
                    </div>
                  </article>
                ))}
                {actionCards.length === 0 && (
                  <p className="kw-muted">No pending proactive briefs or action cards.</p>
                )}
              </div>
            </section>

            <section>
              <div className="kw-section-title">
                <span>Tier-2 Standing Mandates ({mandates.filter((m) => m.status === "active").length})</span>
                <button type="button" className="kw-btn sm" onClick={() => setShowNewMandate((v) => !v)}>
                  <Plus size={12} /> {showNewMandate ? "Close" : "New Mandate"}
                </button>
              </div>
              {showNewMandate && (
                <form className="kw-card kw-stack" onSubmit={handleCreateMandate} style={{ marginBottom: 10 }}>
                  <input
                    className="kw-input"
                    value={mandateTitle}
                    onChange={(e) => setMandateTitle(e.target.value)}
                    placeholder="e.g. Auto-apply docs patches"
                    required
                  />
                  <div className="kw-inline" style={{ gap: 8 }}>
                    <select className="kw-input" value={mandateKind} onChange={(e) => setMandateKind(e.target.value)}>
                      <option value="file_patch">Local File Patch</option>
                      <option value="node_file_patch">Node File Patch</option>
                      <option value="external_action">External Action</option>
                    </select>
                    <input
                      className="kw-input"
                      type="number"
                      min={1}
                      max={1000}
                      value={mandateMaxRuns}
                      onChange={(e) => setMandateMaxRuns(e.target.value)}
                      placeholder="Max runs/hr"
                      style={{ width: 110 }}
                    />
                  </div>
                  <input
                    className="kw-input mono"
                    value={mandateScope}
                    onChange={(e) => setMandateScope(e.target.value)}
                    placeholder="Scope prefix (e.g. /home/user/proj/docs or email:draft)"
                  />
                  <div className="kw-card-acts">
                    <button type="submit" className="kw-btn primary sm">
                      <Check size={12} /> Grant Standing Mandate
                    </button>
                  </div>
                </form>
              )}
              <div className="kw-stack">
                {mandates.map((m) => (
                  <article key={m.mandateId} className="kw-card">
                    <div className="kw-card-hdr">
                      <span className="kw-card-title">{m.title}</span>
                      <span className={`kw-badge ${m.status === "active" ? "ok" : ""}`}>{m.status}</span>
                    </div>
                    <div className="kw-card-sub">
                      {m.kind}
                      {m.scopePrefix ? ` · scope: ${m.scopePrefix}` : ""}
                      {` · cap: ${m.maxRunsPerWindow}/window`}
                      {m.maxSpendUsd != null ? ` · $${m.spentUsd.toFixed(2)}/$${m.maxSpendUsd.toFixed(2)}` : ""}
                    </div>
                    {m.status === "active" && (
                      <div className="kw-card-acts">
                        <button
                          type="button"
                          className="kw-btn ghost sm"
                          onClick={() => handleRevokeMandate(m.mandateId)}
                        >
                          <X size={12} /> Revoke Instantly
                        </button>
                      </div>
                    )}
                  </article>
                ))}
                {mandates.length === 0 && (
                  <p className="kw-muted">No standing mandates configured. Actions default to Tier-1 confirmation.</p>
                )}
              </div>
            </section>

            <section>
              <div className="kw-section-title">
                <span>Paired Execution Nodes ({nodes.length})</span>
              </div>
              <div className="kw-row-list">
                {nodes.map((node) => {
                  const caps = parseCapabilities(node);
                  return (
                    <div key={node.nodeId} className="kw-row" style={{ alignItems: "flex-start" }}>
                      <div className="kw-row-main">
                        <div className="kw-inline">
                          <Laptop size={14} />
                          <span className="kw-row-title">{node.name}</span>
                        </div>
                        <span className="kw-row-sub">
                          {node.mode === "dedicated" ? "Dedicated host" : "Personal sandbox"}
                          {node.lastSeenAt ? ` · seen ${shortWhen(node.lastSeenAt)}` : ""}
                        </span>
                        {caps.length > 0 && (
                          <div className="kw-cap-pills">
                            {caps.map((cap) => (
                              <span key={cap} className="kw-cap-pill">
                                {cap}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <span className={`kw-badge ${node.online ? "ok" : ""}`}>
                        <span className={`kw-dot ${node.online ? "ok" : ""}`} />
                        {node.online ? "Online" : "Offline"}
                      </span>
                    </div>
                  );
                })}
                {nodes.length === 0 && (
                  <div className="kw-row">
                    <span className="kw-row-sub">
                      No paired execution nodes yet. Pair your laptop under Settings → Engine.
                    </span>
                  </div>
                )}
              </div>
            </section>
          </>
        )}

        {/* ================= ACTIVE MEMORY INSPECTOR ================= */}
        {tab === "memory" && (
          <>
            <div className="kw-inline" style={{ justifyContent: "space-between" }}>
              <div className="kw-seg">
                <button
                  type="button"
                  className={memView === "edit" ? "active" : ""}
                  onClick={() => setMemView("edit")}
                >
                  <FileText size={12} /> Editor
                </button>
                <button
                  type="button"
                  className={memView === "history" ? "active" : ""}
                  onClick={() => setMemView("history")}
                >
                  <History size={12} /> Git History ({memHistory.length})
                </button>
                <button
                  type="button"
                  className={memView === "archive" ? "active" : ""}
                  onClick={() => setMemView("archive")}
                >
                  <Search size={12} /> Deep Archive
                </button>
              </div>
              <button
                type="button"
                className="kw-icon-btn"
                title="Refresh Active Memory"
                onClick={() => {
                  void loadMemoryList();
                  void loadMemoryFile(selectedMemPath);
                }}
              >
                <RefreshCw size={14} />
              </button>
            </div>

            {memView !== "archive" && (
              <>
                <section>
                  <div className="kw-section-title">
                    <span>Git-Versioned Memory Files ({memoryFiles.length})</span>
                  </div>
                  <div className="kw-inline" style={{ gap: 6 }}>
                    {memoryFiles.map((f) => (
                      <button
                        key={f.path}
                        type="button"
                        className={`kw-btn sm${selectedMemPath === f.path ? " primary" : ""}`}
                        onClick={() => void loadMemoryFile(f.path)}
                        title={`${f.path} (${formatBytes(f.bytes)})`}
                      >
                        <span className="kw-mono">{f.path}</span>
                      </button>
                    ))}
                  </div>
                </section>

                {memView === "edit" && (
                  <section className="kw-stack">
                    <div className="kw-card-hdr">
                      <span className="kw-mono" style={{ fontSize: 13, fontWeight: 600 }}>
                        memory/{selectedMemPath}
                      </span>
                      {memDirty && <span className="kw-badge warn">Unsaved</span>}
                    </div>
                    <textarea
                      className="kw-textarea mono"
                      rows={15}
                      value={memContent}
                      onChange={(e) => {
                        setMemContent(e.target.value);
                        setMemDirty(true);
                      }}
                      aria-label={`Edit ${selectedMemPath}`}
                    />
                    <div className="kw-inline">
                      <input
                        className="kw-input"
                        style={{ flex: 1 }}
                        value={memRationale}
                        onChange={(e) => setMemRationale(e.target.value)}
                        placeholder="Commit note (optional)…"
                      />
                      <button
                        type="button"
                        className="kw-btn primary"
                        disabled={!memDirty || savingMem}
                        onClick={() => void handleSaveMemory()}
                      >
                        <Save size={14} />
                        {savingMem ? "Saving…" : "Commit"}
                      </button>
                    </div>
                  </section>
                )}

                {memView === "history" && (
                  <section className="kw-stack">
                    <div className="kw-section-title">
                      <span>Commits for {selectedMemPath}</span>
                    </div>
                    {memHistory.map((entry, idx) => (
                      <div key={entry.sha} className="kw-card">
                        <div className="kw-card-hdr">
                          <div className="kw-inline" style={{ minWidth: 0 }}>
                            <GitCommitHorizontal size={13} color="var(--accent)" />
                            <span className="kw-mono" style={{ fontSize: 11.5 }}>
                              {entry.sha.slice(0, 7)}
                            </span>
                            <span className="kw-card-title" style={{ fontSize: 12.5 }}>
                              {entry.message}
                            </span>
                          </div>
                          {idx > 0 && (
                            <button
                              type="button"
                              className="kw-btn sm"
                              onClick={() => void handleRevertMemory(entry.sha)}
                            >
                              <RotateCcw size={12} /> Revert
                            </button>
                          )}
                        </div>
                        <div className="kw-muted" style={{ fontSize: 11 }}>{shortWhen(entry.date)}</div>
                        {entry.diff && <DiffViewer diff={entry.diff} maxHeight={180} />}
                      </div>
                    ))}
                    {memHistory.length === 0 && (
                      <p className="kw-muted">No git commits found for this file.</p>
                    )}
                  </section>
                )}
              </>
            )}

            {memView === "archive" && (
              <section className="kw-stack">
                <form className="kw-inline" onSubmit={handleSearchArchive}>
                  <input
                    className="kw-input"
                    style={{ flex: 1 }}
                    value={archiveQuery}
                    onChange={(e) => setArchiveQuery(e.target.value)}
                    placeholder="Search Deep Archive (past chats, docs, images)…"
                  />
                  <button type="submit" className="kw-btn primary">
                    <Search size={14} /> Search
                  </button>
                </form>
                {archiveResult?.brief && (
                  <div className="kw-card">
                    <div className="kw-section-title">Archive Brief</div>
                    <div className="kw-card-sub" style={{ whiteSpace: "pre-wrap" }}>
                      {archiveResult.brief}
                    </div>
                  </div>
                )}
                {(archiveResult?.items ?? []).map((item, idx) => (
                  <div key={idx} className="kw-card">
                    <div className="kw-card-title">{String(item.title || item.kind || "Archive episode")}</div>
                    <div className="kw-card-sub">{String(item.summary || item.content || "").slice(0, 260)}</div>
                  </div>
                ))}
              </section>
            )}
          </>
        )}

        {/* ================= ROUTINES & SCHEDULES ================= */}
        {tab === "routines" && (
          <>
            <div className="kw-section-title">
              <span>Proactive Routines &amp; Schedules ({schedules.length})</span>
              <button type="button" className="kw-btn primary sm" onClick={() => setShowNewSchedule((v) => !v)}>
                <Plus size={13} /> New Routine
              </button>
            </div>

            {showNewSchedule && (
              <form className="kw-card" onSubmit={handleCreateSchedule}>
                <div className="kw-field">
                  <label>Name</label>
                  <input
                    className="kw-input"
                    value={schedName}
                    onChange={(e) => setSchedName(e.target.value)}
                    placeholder="e.g. Morning Brief"
                    required
                  />
                </div>
                <div className="kw-grid-2">
                  <div className="kw-field">
                    <label>Kind</label>
                    <select
                      className="kw-select"
                      value={schedKind}
                      onChange={(e) => setSchedKind(e.target.value as ScheduleKind)}
                    >
                      <option value="morning_brief">Morning Brief</option>
                      <option value="routine">Specialist Routine</option>
                      <option value="reminder">Reminder</option>
                      <option value="consolidation">Memory Consolidation</option>
                    </select>
                  </div>
                  <div className="kw-field">
                    <label>Cron schedule</label>
                    <input
                      className="kw-input mono"
                      value={schedCron}
                      onChange={(e) => setSchedCron(e.target.value)}
                      placeholder="0 8 * * *"
                    />
                  </div>
                </div>
                <div className="kw-inline" style={{ gap: 5 }}>
                  {CRON_PRESETS.map((p) => (
                    <button
                      key={p.value}
                      type="button"
                      className="kw-btn ghost sm"
                      style={{ fontSize: 11 }}
                      onClick={() => setSchedCron(p.value)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div className="kw-field">
                  <label>Instructions / Prompt</label>
                  <textarea
                    className="kw-textarea"
                    rows={3}
                    value={schedPrompt}
                    onChange={(e) => setSchedPrompt(e.target.value)}
                    placeholder="Summarize pending approvals, active project progress, and today's priorities."
                  />
                </div>
                <div className="kw-grid-2">
                  <div className="kw-field">
                    <label>Specialist (optional)</label>
                    <select
                      className="kw-select"
                      value={schedAgentId}
                      onChange={(e) => setSchedAgentId(e.target.value)}
                    >
                      <option value="">Coordinator</option>
                      {agents.map((a) => (
                        <option key={a.agentId} value={a.agentId}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="kw-field">
                    <label>Project (optional)</label>
                    <select
                      className="kw-select"
                      value={schedProjectId}
                      onChange={(e) => setSchedProjectId(e.target.value)}
                    >
                      <option value="">Global</option>
                      {projects.map((p) => (
                        <option key={p.projectId} value={p.projectId}>
                          {p.title}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="kw-card-acts">
                  <button type="submit" className="kw-btn primary sm">
                    Create Routine
                  </button>
                  <button type="button" className="kw-btn ghost sm" onClick={() => setShowNewSchedule(false)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            <div className="kw-stack">
              {schedules.map((s) => (
                <article key={s.scheduleId} className="kw-card">
                  <div className="kw-card-hdr">
                    <div>
                      <div className="kw-card-title">{s.name}</div>
                      <div className="kw-inline" style={{ marginTop: 3 }}>
                        <span className="kw-badge">{s.kind}</span>
                        {s.cron && <span className="kw-cap-pill">{s.cron}</span>}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={s.enabled}
                      aria-label={`Toggle ${s.name}`}
                      className={`kw-switch${s.enabled ? " on" : ""}`}
                      onClick={() => void handleToggleSchedule(s)}
                    />
                  </div>
                  {s.prompt && <div className="kw-card-sub">{s.prompt}</div>}
                  <div className="kw-muted" style={{ fontSize: 11.5 }}>
                    {s.lastRunAt ? `Last run ${shortWhen(s.lastRunAt)}` : "Never run yet"}
                    {s.lastOutcome ? ` · ${s.lastOutcome}` : ""}
                  </div>
                  <div className="kw-card-acts">
                    <button
                      type="button"
                      className="kw-btn sm"
                      disabled={runningScheduleId === s.scheduleId}
                      onClick={() => void handleRunScheduleNow(s)}
                    >
                      <Play size={12} />
                      {runningScheduleId === s.scheduleId ? "Running…" : "Run Now"}
                    </button>
                    <button
                      type="button"
                      className="kw-btn ghost sm danger"
                      onClick={() => void handleDeleteSchedule(s.scheduleId)}
                    >
                      <Trash2 size={12} /> Delete
                    </button>
                  </div>
                </article>
              ))}
              {schedules.length === 0 && (
                <p className="kw-muted">
                  No routines configured yet. Create a Morning Brief or recurring specialist check-in above.
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
