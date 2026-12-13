import React, { useMemo, useState } from "react";
import { Check, Code2, Copy, Eye, X } from "lucide-react";
import type { ArtifactPreview } from "../types/api";

interface ArtifactDrawerProps {
  artifact: ArtifactPreview | null;
  onClose: () => void;
}

function buildSandboxedDocument(artifact: ArtifactPreview): string {
  const trimmed = artifact.code.trim();
  if (/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    return trimmed;
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  body { margin: 0; padding: 16px; font-family: system-ui, -apple-system, sans-serif; color: #111827; background: #ffffff; }
  svg { max-width: 100%; height: auto; }
</style>
</head>
<body>${trimmed}</body>
</html>`;
}

export const ArtifactDrawer: React.FC<ArtifactDrawerProps> = ({ artifact, onClose }) => {
  const [view, setView] = useState<"preview" | "code">("preview");
  const [copied, setCopied] = useState(false);

  const srcDoc = useMemo(() => (artifact ? buildSandboxedDocument(artifact) : ""), [artifact]);

  if (!artifact) return null;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(artifact.code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <aside className="kw-drawer" aria-label="Artifact Preview">
      <div className="kw-drawer-hdr">
        <span className="kw-conv-title" style={{ minWidth: 0, flex: 1 }}>
          {artifact.title}
        </span>
        <div className="kw-inline" style={{ flexWrap: "nowrap", flexShrink: 0, gap: 6 }}>
          <div className="kw-seg">
            <button type="button" className={view === "preview" ? "active" : ""} onClick={() => setView("preview")}>
              <Eye size={13} /> Preview
            </button>
            <button type="button" className={view === "code" ? "active" : ""} onClick={() => setView("code")}>
              <Code2 size={13} /> Source
            </button>
          </div>
          <button type="button" className="kw-icon-btn" onClick={handleCopy} title="Copy source">
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
          <button type="button" className="kw-icon-btn" onClick={onClose} aria-label="Close artifact preview">
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="kw-drawer-body" style={{ display: "flex", flexDirection: "column" }}>
        {view === "preview" ? (
          <iframe
            className="kw-iframe-box"
            title={artifact.title}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
          />
        ) : (
          <pre className="kw-diff" style={{ maxHeight: "none", flex: 1 }}>
            {artifact.code}
          </pre>
        )}
        <p className="kw-muted">
          Rendered inside a sandboxed iframe (<code>sandbox="allow-scripts"</code>, isolated from KenWise origin and tokens).
        </p>
      </div>
    </aside>
  );
};
