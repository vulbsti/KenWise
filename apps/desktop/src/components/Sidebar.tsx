import React, { useEffect, useState } from "react";
import {
  Bot,
  Brain,
  CalendarClock,
  FolderKanban,
  MessageSquare,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import type { ControlTab } from "./ControlPanel";
import type { ConversationEntry } from "../store/useKenWiseStore";
import type { ProjectRecord } from "../types/api";

interface SidebarProps {
  collapsed: boolean;
  conversationId: string;
  conversations: ConversationEntry[];
  projects: ProjectRecord[];
  activeTab: ControlTab | null;
  pendingCount: number;
  runningTaskCount: number;
  onSelectConversation: (id: string, title?: string, projectId?: string | null) => void;
  onNewConversation: () => void;
  onOpenNewProject: () => void;
  onOpenTab: (tab: ControlTab) => void;
  onOpenSettings: () => void;
  onOpenMemoryFile: (path: string) => void;
}

interface SearchHit {
  id?: string;
  kind?: string;
  excerpt?: string;
  title?: string;
  conversation?: string;
}

export const Sidebar: React.FC<SidebarProps> = ({
  collapsed,
  conversationId,
  conversations,
  projects,
  activeTab,
  pendingCount,
  runningTaskCount,
  onSelectConversation,
  onNewConversation,
  onOpenNewProject,
  onOpenTab,
  onOpenSettings,
  onOpenMemoryFile,
}) => {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits([]);
      return;
    }
    const timer = window.setTimeout(() => {
      setSearching(true);
      void api
        .searchAll(q)
        .then((res) => setHits((res.hits ?? []) as SearchHit[]))
        .catch(() => setHits([]))
        .finally(() => setSearching(false));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  const filteredProjects = query.trim()
    ? projects.filter(
        (p) =>
          p.title.toLowerCase().includes(query.toLowerCase()) ||
          p.slug.toLowerCase().includes(query.toLowerCase()) ||
          (p.description || "").toLowerCase().includes(query.toLowerCase()),
      )
    : projects;

  const filteredConversations = query.trim()
    ? conversations.filter((c) => c.title.toLowerCase().includes(query.toLowerCase()))
    : conversations;

  return (
    <aside className={`kw-sidebar${collapsed ? " collapsed" : ""}`} aria-label="Navigation">
      <div className="kw-sidebar-top">
        <div className="kw-brand">
          <svg className="kw-mark" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="8.5" />
            <circle className="pupil" cx="14.6" cy="9.4" r="2.3" />
          </svg>
          <span>KenWise</span>
        </div>
        <button
          type="button"
          className="kw-icon-btn"
          onClick={onNewConversation}
          title="New conversation"
          aria-label="New conversation"
        >
          <Plus size={16} />
        </button>
      </div>

      <div className="kw-sidebar-search">
        <div className="kw-search-box">
          <Search size={14} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search projects, chat, memory…"
            aria-label="Instant search"
          />
          {query && (
            <button type="button" onClick={() => setQuery("")} aria-label="Clear search">
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="kw-sidebar-scroll">
        {query.trim() && (
          <div>
            <div className="kw-nav-section-hdr">
              <span>Search Results</span>
              <span>{searching ? "…" : hits.length}</span>
            </div>
            <div className="kw-nav-list">
              {hits.slice(0, 8).map((h, i) => (
                <button
                  key={h.id || i}
                  type="button"
                  className="kw-nav-item"
                  onClick={() => {
                    if (h.conversation) onSelectConversation(h.conversation);
                    else if (h.kind === "memory") onOpenTab("memory");
                    setQuery("");
                  }}
                >
                  <Search size={13} style={{ flexShrink: 0, opacity: 0.7 }} />
                  <span className="kw-nav-title">
                    {String(h.excerpt || h.title || h.kind || "Match").replace(/[\u0002\u0003]/g, "")}
                  </span>
                </button>
              ))}
              {!searching && hits.length === 0 && (
                <div className="kw-muted" style={{ padding: "4px 10px", fontSize: 12 }}>
                  No engine matches yet.
                </div>
              )}
            </div>
          </div>
        )}

        <div>
          <div className="kw-nav-section-hdr">
            <span>Projects</span>
            <button
              type="button"
              className="kw-icon-btn"
              style={{ width: 22, height: 22 }}
              onClick={onOpenNewProject}
              title="New Project"
              aria-label="New Project"
            >
              <Plus size={13} />
            </button>
          </div>
          <div className="kw-nav-list">
            {filteredProjects.map((project) => {
              const targetConv = project.conversationId || `project:${project.slug}`;
              const active = conversationId === targetConv;
              return (
                <div key={project.projectId} style={{ display: "flex", alignItems: "center", gap: 2 }}>
                  <button
                    type="button"
                    className={`kw-nav-item${active ? " active" : ""}`}
                    onClick={() => onSelectConversation(targetConv, project.title, project.projectId)}
                    title={project.folderPath ? `${project.title} (${project.folderPath})` : project.title}
                  >
                    <FolderKanban size={15} style={{ flexShrink: 0, color: active ? "var(--accent)" : undefined }} />
                    <span className="kw-nav-title">{project.title}</span>
                    {project.specialistId && <span className="kw-nav-meta">@{project.specialistId}</span>}
                  </button>
                  <button
                    type="button"
                    className="kw-icon-btn"
                    style={{ width: 24, height: 24, flexShrink: 0 }}
                    title={`Open ${project.memoryPath}`}
                    onClick={() => onOpenMemoryFile(project.memoryPath)}
                  >
                    <Brain size={12} />
                  </button>
                </div>
              );
            })}
            {filteredProjects.length === 0 && (
              <button type="button" className="kw-nav-item" onClick={onOpenNewProject}>
                <Plus size={14} />
                <span className="kw-nav-title" style={{ color: "var(--ink-3)" }}>
                  Create your first project…
                </span>
              </button>
            )}
          </div>
        </div>

        <div>
          <div className="kw-nav-section-hdr">
            <span>Conversations</span>
          </div>
          <div className="kw-nav-list">
            {filteredConversations.map((conv) => (
              <button
                key={conv.id}
                type="button"
                className={`kw-nav-item${conversationId === conv.id ? " active" : ""}`}
                onClick={() => onSelectConversation(conv.id, conv.title, conv.projectId)}
              >
                <MessageSquare size={14} style={{ flexShrink: 0 }} />
                <span className="kw-nav-title">{conv.title}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="kw-sidebar-footer">
        <button
          type="button"
          className={`kw-nav-item${activeTab === "workforce" ? " active" : ""}`}
          onClick={() => onOpenTab("workforce")}
        >
          <Bot size={15} />
          <span className="kw-nav-title">Workforce &amp; Specialists</span>
          {runningTaskCount > 0 && <span className="kw-badge accent">{runningTaskCount}</span>}
        </button>

        <button
          type="button"
          className={`kw-nav-item${activeTab === "approvals" ? " active" : ""}`}
          onClick={() => onOpenTab("approvals")}
        >
          <ShieldCheck size={15} />
          <span className="kw-nav-title">Approvals &amp; Nodes</span>
          {pendingCount > 0 && <span className="kw-count-pill">{pendingCount}</span>}
        </button>

        <button
          type="button"
          className={`kw-nav-item${activeTab === "memory" ? " active" : ""}`}
          onClick={() => onOpenTab("memory")}
        >
          <Brain size={15} />
          <span className="kw-nav-title">Active Memory</span>
        </button>

        <button
          type="button"
          className={`kw-nav-item${activeTab === "routines" ? " active" : ""}`}
          onClick={() => onOpenTab("routines")}
        >
          <CalendarClock size={15} />
          <span className="kw-nav-title">Routines &amp; Schedules</span>
        </button>

        <button type="button" className="kw-nav-item" onClick={onOpenSettings}>
          <Settings size={15} />
          <span className="kw-nav-title">Settings</span>
        </button>
      </div>
    </aside>
  );
};
