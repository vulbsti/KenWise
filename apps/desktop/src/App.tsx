import React, { useEffect, useMemo, useState } from "react";
import {
  Bot,
  Brain,
  CalendarClock,
  Moon,
  PanelLeft,
  Settings,
  ShieldCheck,
  Sun,
  WifiOff,
  Zap,
} from "lucide-react";
import { api } from "./lib/api";
import { useKenWiseStore } from "./store/useKenWiseStore";
import { Sidebar } from "./components/Sidebar";
import { ChatStream } from "./components/ChatStream";
import { Composer } from "./components/Composer";
import { ControlPanel, type ControlTab } from "./components/ControlPanel";
import { LiveTaskPane } from "./components/LiveTaskPane";
import { ArtifactDrawer } from "./components/ArtifactDrawer";
import { ProjectModal } from "./components/ProjectModal";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import type { ArtifactPreview } from "./types/api";

export const App: React.FC = () => {
  const store = useKenWiseStore();

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [controlTab, setControlTab] = useState<ControlTab | null>(null);
  const [initialMemPath, setInitialMemPath] = useState<string | null>(null);
  const [poppedTaskId, setPoppedTaskId] = useState<string | null>(null);
  const [artifactPreview, setArtifactPreview] = useState<ArtifactPreview | null>(null);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("accounts");
  const [settingsAddMode, setSettingsAddMode] = useState<"none" | "sub" | "key" | "own" | "cli">("none");

  // Listen for Electron native notification / tray focus commands
  useEffect(() => {
    const offApproval = window.kenwiseDesktop?.onFocusApproval?.(() => {
      setPoppedTaskId(null);
      setArtifactPreview(null);
      setControlTab("approvals");
    });
    const offSurface = window.kenwiseDesktop?.onFocusSurface?.((payload) => {
      if (payload?.surface === "settings") {
        setSettingsOpen(true);
        return;
      }
      if (
        payload?.surface === "workforce" ||
        payload?.surface === "approvals" ||
        payload?.surface === "memory" ||
        payload?.surface === "routines"
      ) {
        setPoppedTaskId(null);
        setArtifactPreview(null);
        setControlTab(payload.surface);
      }
    });
    return () => {
      offApproval?.();
      offSurface?.();
    };
  }, []);

  // Keyboard shortcuts (Escape closes overlays, Cmd/Ctrl+, opens settings)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setSettingsOpen(true);
      } else if (e.key === "Escape") {
        if (settingsOpen) setSettingsOpen(false);
        else if (projectModalOpen) setProjectModalOpen(false);
        else if (artifactPreview) setArtifactPreview(null);
        else if (poppedTaskId) setPoppedTaskId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen, projectModalOpen, artifactPreview, poppedTaskId]);

  const activeProject = useMemo(
    () =>
      store.projects.find(
        (p) => (p.conversationId || `project:${p.slug}`) === store.conversationId,
      ) ?? null,
    [store.projects, store.conversationId],
  );

  const activeConversationTitle = useMemo(() => {
    if (activeProject) return activeProject.title;
    const conv = store.conversations.find((c) => c.id === store.conversationId);
    return conv?.title || "General";
  }, [activeProject, store.conversations, store.conversationId]);

  const runningTaskCount = useMemo(
    () => store.tasks.filter((t) => ["queued", "leased", "running", "verifying", "waiting"].includes(t.status)).length,
    [store.tasks],
  );

  const pendingTotal = store.pendingApprovalCount + store.pendingActionCardCount;
  const poppedTask = poppedTaskId ? store.tasksMap.get(poppedTaskId) ?? null : null;

  const openControlTab = (tab: ControlTab) => {
    setPoppedTaskId(null);
    setArtifactPreview(null);
    setControlTab((curr) => (curr === tab ? null : tab));
  };

  const openMemoryFile = (relPath: string) => {
    setPoppedTaskId(null);
    setArtifactPreview(null);
    setInitialMemPath(relPath);
    setControlTab("memory");
  };

  const openSettings = (tab: SettingsTab = "accounts", addMode: "none" | "sub" | "key" | "own" | "cli" = "none") => {
    setSettingsTab(tab);
    setSettingsAddMode(addMode);
    setSettingsOpen(true);
  };

  return (
    <div className="kw-shell">
      <Sidebar
        collapsed={sidebarCollapsed}
        conversationId={store.conversationId}
        conversations={store.conversations}
        projects={store.projects}
        activeTab={controlTab}
        pendingCount={pendingTotal}
        runningTaskCount={runningTaskCount}
        onSelectConversation={(id, title, projectId) => store.switchConversation(id, title, projectId)}
        onNewConversation={() => store.createConversation()}
        onOpenNewProject={() => setProjectModalOpen(true)}
        onOpenTab={openControlTab}
        onOpenSettings={() => openSettings("accounts")}
        onOpenMemoryFile={openMemoryFile}
      />

      <main className="kw-main">
        <header className="kw-topbar">
          <div className="kw-topbar-left">
            <button
              type="button"
              className="kw-icon-btn"
              onClick={() => setSidebarCollapsed((c) => !c)}
              title={sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
              aria-label="Toggle sidebar"
            >
              <PanelLeft size={16} />
            </button>

            <div style={{ minWidth: 0 }}>
              <div className="kw-inline" style={{ gap: 8 }}>
                <span className="kw-conv-title">{activeConversationTitle}</span>
                {activeProject?.folderPath && (
                  <span className="kw-cap-pill">{activeProject.folderPath}</span>
                )}
              </div>
              {activeProject?.description && (
                <div className="kw-conv-subtitle">{activeProject.description}</div>
              )}
            </div>
          </div>

          <div className="kw-topbar-right">
            <span
              className={`kw-badge ${store.connectionState === "live" ? "ok" : store.connectionState === "lost" ? "err" : ""}`}
              title={store.desktopStatus?.url || window.location.origin}
            >
              <span className={`kw-dot ${store.connectionState === "live" ? "ok" : store.connectionState === "lost" ? "err" : "warn"}`} />
              {store.desktopStatus?.mode === "remote" ? "Remote Engine" : "Local Engine"}
            </span>

            {window.kenwiseDesktop?.openQuickCapture && (
              <button
                type="button"
                className="kw-icon-btn"
                title="Quick Capture (Ctrl/Cmd+Shift+K)"
                onClick={() => void window.kenwiseDesktop?.openQuickCapture?.()}
              >
                <Zap size={15} />
              </button>
            )}

            <button
              type="button"
              className={`kw-icon-btn${controlTab === "workforce" ? " active" : ""}`}
              title="Workforce & Specialists"
              onClick={() => openControlTab("workforce")}
            >
              <Bot size={16} />
            </button>

            <button
              type="button"
              className={`kw-icon-btn${controlTab === "approvals" ? " active" : ""}`}
              title="Approvals & Paired Nodes"
              onClick={() => openControlTab("approvals")}
            >
              <ShieldCheck size={16} />
              {pendingTotal > 0 && (
                <span
                  className="kw-count-pill"
                  style={{ position: "absolute", top: -2, right: -3, transform: "scale(0.82)" }}
                >
                  {pendingTotal}
                </span>
              )}
            </button>

            <button
              type="button"
              className={`kw-icon-btn${controlTab === "memory" ? " active" : ""}`}
              title="Active Memory Inspector"
              onClick={() => openControlTab("memory")}
            >
              <Brain size={16} />
            </button>

            <button
              type="button"
              className={`kw-icon-btn${controlTab === "routines" ? " active" : ""}`}
              title="Routines & Schedules"
              onClick={() => openControlTab("routines")}
            >
              <CalendarClock size={16} />
            </button>

            <button
              type="button"
              className="kw-icon-btn"
              title={`Switch to ${store.look.theme === "dark" ? "light" : "dark"} theme`}
              aria-label="Toggle theme"
              onClick={() => store.updateLook({ theme: store.look.theme === "dark" ? "light" : "dark" })}
            >
              {store.look.theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </button>

            <button
              type="button"
              className="kw-icon-btn"
              title="Settings (Ctrl/Cmd+,)"
              aria-label="Settings"
              onClick={() => openSettings("accounts")}
            >
              <Settings size={16} />
            </button>
          </div>
        </header>

        {store.authMissing && (
          <div className="kw-banner err" role="alert">
            <span>Session token missing or expired. Reconnect via KenWise Desktop or open the Engine startup link.</span>
            {window.kenwiseDesktop && (
              <button
                type="button"
                className="kw-btn sm"
                onClick={() => void window.kenwiseDesktop?.openConnectScreen()}
              >
                Connect Engine
              </button>
            )}
          </div>
        )}

        {!store.authMissing && store.connectionState === "lost" && (
          <div className="kw-banner" role="status">
            <span className="kw-inline">
              <WifiOff size={14} /> Connection to KenWise Engine interrupted. Reconnecting automatically…
            </span>
            {window.kenwiseDesktop && (
              <button
                type="button"
                className="kw-btn sm"
                onClick={() => void window.kenwiseDesktop?.openConnectScreen({ reason: "offline" })}
              >
                Switch Engine
              </button>
            )}
          </div>
        )}

        {store.held && (
          <div className="kw-banner" role="status">
            <span>
              Message held ({store.held.reason}
              {store.held.account ? ` · ${store.held.account}` : ""}).
            </span>
            <div className="kw-inline">
              {(store.held.paid || store.held.reason === "cap") && (
                <button
                  type="button"
                  className="kw-btn sm"
                  onClick={() => void api.allowPaidNow().catch((e) => store.flashStatus(e.message))}
                >
                  {store.held.reason === "cap" ? "Allow past cap" : `Use ${store.held.paid}`}
                </button>
              )}
              <button type="button" className="kw-btn ghost sm" onClick={() => openSettings("accounts")}>
                Accounts
              </button>
            </div>
          </div>
        )}

        {store.statusMessage && (
          <div className="kw-banner info" role="status">
            <span>{store.statusMessage}</span>
          </div>
        )}

        <ChatStream
          loaded={store.loaded}
          hasModelConfigured={store.hasModelConfigured}
          setupLoaded={store.setupLoaded}
          messages={store.messages}
          tasksMap={store.tasksMap}
          stepsMap={store.stepsMap}
          attachmentsById={store.attachmentsById}
          actionCards={store.actionCards}
          thinking={store.thinking}
          earlier={store.earlier}
          streaming={store.streaming}
          toolStatuses={store.toolStatuses}
          onLoadEarlier={() => void store.loadEarlier()}
          onHoldOrResume={(task, type) => void store.holdOrResumeTask(task, type)}
          onLoadSteps={(taskId) => void store.loadTaskSteps(taskId)}
          onPopOutTask={(taskId) => {
            setControlTab(null);
            setArtifactPreview(null);
            setPoppedTaskId(taskId);
          }}
          onResolveActionCard={(id, decision) => void store.resolveActionCard(id, decision)}
          onPreviewArtifact={(art) => {
            setControlTab(null);
            setPoppedTaskId(null);
            setArtifactPreview(art);
          }}
          onOpenSettings={(t, mode) => openSettings(t ?? "accounts", mode ?? "none")}
          onOpenConnect={() => void window.kenwiseDesktop?.openConnectScreen({ mode: "remote" })}
          onRevokeGrant={(grantId) => void api.revokeGrant(grantId).catch((e) => store.flashStatus(e.message))}
        />

        <Composer
          conversationId={store.conversationId}
          disabled={store.authMissing}
          onSend={(text, atts) => store.sendMessage(text, atts)}
          onError={(msg) => store.flashStatus(msg)}
        />
      </main>

      {artifactPreview && (
        <ArtifactDrawer artifact={artifactPreview} onClose={() => setArtifactPreview(null)} />
      )}

      {!artifactPreview && poppedTask && (
        <LiveTaskPane
          task={poppedTask}
          steps={store.stepsMap.get(poppedTask.taskId) ?? []}
          onLoadSteps={(id) => void store.loadTaskSteps(id)}
          onHoldOrResume={(task, type) => void store.holdOrResumeTask(task, type)}
          onClose={() => setPoppedTaskId(null)}
          onError={(msg) => store.flashStatus(msg)}
        />
      )}

      {!artifactPreview && !poppedTask && controlTab && (
        <ControlPanel
          tab={controlTab}
          initialMemoryPath={initialMemPath}
          tasks={store.tasks}
          agents={store.agents}
          approvals={store.approvals}
          actionCards={store.actionCards}
          nodes={store.nodes}
          schedules={store.schedules}
          projects={store.projects}
          onTabChange={setControlTab}
          onClose={() => setControlTab(null)}
          onPopOutTask={(id) => {
            setControlTab(null);
            setPoppedTaskId(id);
          }}
          onHoldOrResume={(task, type) => void store.holdOrResumeTask(task, type)}
          onDecideApproval={(id, decision) => void store.decideApproval(id, decision)}
          onResolveActionCard={(id, decision) => void store.resolveActionCard(id, decision)}
          onSchedulesChange={store.setSchedules}
          onAgentsChange={store.setAgents}
          onStatus={store.flashStatus}
        />
      )}

      <ProjectModal
        open={projectModalOpen}
        specialists={store.agents}
        onClose={() => setProjectModalOpen(false)}
        onCreated={(project) => {
          store.setProjects((prev) => [project, ...prev.filter((p) => p.projectId !== project.projectId)]);
          const convId = project.conversationId || `project:${project.slug}`;
          store.switchConversation(convId, project.title, project.projectId);
          store.flashStatus(`Project "${project.title}" created and seeded ${project.memoryPath}.`);
        }}
      />

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        initialAddMode={settingsAddMode}
        providers={store.providers}
        connections={store.connections}
        harnesses={store.harnesses}
        desktopStatus={store.desktopStatus}
        look={store.look}
        onUpdateLook={store.updateLook}
        onRefresh={store.refreshAuxData}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
};
