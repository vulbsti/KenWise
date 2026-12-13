import React, { useState } from "react";
import { X } from "lucide-react";
import { api } from "../lib/api";
import type { ProjectRecord, SpecialistView } from "../types/api";

interface ProjectModalProps {
  open: boolean;
  specialists: SpecialistView[];
  onClose: () => void;
  onCreated: (project: ProjectRecord) => void;
}

export const ProjectModal: React.FC<ProjectModalProps> = ({ open, specialists, onClose, onCreated }) => {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [specialistId, setSpecialistId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return setError("Project title is required.");
    setSubmitting(true);
    setError("");
    try {
      const res = await api.createProject({
        title: title.trim(),
        description: description.trim() || undefined,
        folderPath: folderPath.trim() || undefined,
        specialistId: specialistId || undefined,
      });
      setTitle("");
      setDescription("");
      setFolderPath("");
      setSpecialistId("");
      onCreated(res.project);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="kw-modal-backdrop" onClick={onClose}>
      <div className="kw-modal sm" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="New Project">
        <div className="kw-modal-hdr">
          <h2>New Project</h2>
          <button type="button" className="kw-icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <form onSubmit={handleSubmit}>
          <div className="kw-modal-body">
            <p className="kw-muted" style={{ margin: 0 }}>
              Creates a dedicated conversation, binds an optional folder &amp; persistent specialist, and seeds{" "}
              <code className="kw-mono">memory/projects/&lt;slug&gt;.md</code> in Active Memory.
            </p>
            <div className="kw-field">
              <label htmlFor="proj-title">Project title</label>
              <input
                id="proj-title"
                className="kw-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Q3 Product Launch"
                autoFocus
                required
              />
            </div>
            <div className="kw-field">
              <label htmlFor="proj-desc">Description (optional)</label>
              <textarea
                id="proj-desc"
                className="kw-textarea"
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Goals, constraints, or deliverables for this project"
              />
            </div>
            <div className="kw-field">
              <label htmlFor="proj-folder">Local folder path (optional)</label>
              <input
                id="proj-folder"
                className="kw-input mono"
                value={folderPath}
                onChange={(e) => setFolderPath(e.target.value)}
                placeholder="~/proj/my-app"
              />
            </div>
            <div className="kw-field">
              <label htmlFor="proj-spec">Default specialist (optional)</label>
              <select
                id="proj-spec"
                className="kw-select"
                value={specialistId}
                onChange={(e) => setSpecialistId(e.target.value)}
              >
                <option value="">None (Coordinator chooses)</option>
                {specialists.map((a) => (
                  <option key={a.agentId} value={a.agentId}>
                    {a.name} ({a.agentId})
                  </option>
                ))}
              </select>
            </div>
            {error && <div style={{ color: "var(--err)", fontSize: 13 }}>{error}</div>}
          </div>
          <div className="kw-modal-ftr">
            <button type="button" className="kw-btn ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="kw-btn primary" disabled={submitting}>
              {submitting ? "Creating…" : "Create Project"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
