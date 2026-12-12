import React from "react";

interface DiffViewerProps {
  diff: string;
  maxHeight?: number;
}

export const DiffViewer: React.FC<DiffViewerProps> = ({ diff, maxHeight = 260 }) => {
  const lines = String(diff || "").split("\n");
  return (
    <pre className="kw-diff" style={{ maxHeight }}>
      {lines.map((line, index) => {
        const cls =
          line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") || line.startsWith("diff ")
            ? "hdr"
            : line.startsWith("+")
              ? "add"
              : line.startsWith("-")
                ? "del"
                : "";
        return (
          <span key={index} className={`kw-diff-line ${cls}`.trim()}>
            {line || " "}
          </span>
        );
      })}
    </pre>
  );
};
