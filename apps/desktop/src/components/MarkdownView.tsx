import React, { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { Check, Copy, Eye } from "lucide-react";
import type { ArtifactPreview } from "../types/api";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("shell", bash);
hljs.registerLanguage("css", css);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("go", go);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("js", javascript);
hljs.registerLanguage("jsx", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("md", markdown);
hljs.registerLanguage("python", python);
hljs.registerLanguage("py", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("tsx", typescript);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("svg", xml);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("yml", yaml);

interface MarkdownViewProps {
  content: string;
  onPreviewArtifact?: (artifact: ArtifactPreview) => void;
}

const PREVIEWABLE_LANGS = new Set(["html", "svg", "chart", "html-artifact"]);

function CodeBlock({
  language,
  code,
  onPreview,
}: {
  language: string;
  code: string;
  onPreview?: (artifact: ArtifactPreview) => void;
}) {
  const [copied, setCopied] = useState(false);

  const highlighted = useMemo(() => {
    try {
      const lang = language.toLowerCase();
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(code, { language: lang }).value;
      }
      if (code.length < 10_000) {
        return hljs.highlightAuto(code).value;
      }
    } catch {
      // fall through to plain text
    }
    return null;
  }, [code, language]);

  const canPreview =
    Boolean(onPreview) &&
    (PREVIEWABLE_LANGS.has(language.toLowerCase()) ||
      (!language && /^\s*<(?:!doctype|html|svg)\b/i.test(code)));

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="kw-code-block">
      <div className="kw-code-hdr">
        <span className="kw-code-lang">{language || "code"}</span>
        <div className="kw-code-acts">
          {canPreview && (
            <button
              type="button"
              className="kw-btn ghost sm"
              onClick={() =>
                onPreview?.({
                  title: `${(language || "html").toUpperCase()} Preview`,
                  language: language || "html",
                  code,
                })
              }
            >
              <Eye size={13} />
              Preview
            </button>
          )}
          <button type="button" className="kw-btn ghost sm" onClick={handleCopy}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>
      <pre>
        {highlighted ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />
        ) : (
          <code>{code}</code>
        )}
      </pre>
    </div>
  );
}

export const MarkdownView: React.FC<MarkdownViewProps> = React.memo(({ content, onPreviewArtifact }) => {
  return (
    <div className="kw-md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
          pre: ({ children }) => <>{children}</>,
          code: ({ className, children, ...props }) => {
            const match = /language-([A-Za-z0-9_-]+)/.exec(className || "");
            const raw = String(children ?? "").replace(/\n$/, "");
            const isBlock = Boolean(match) || raw.includes("\n");
            if (!isBlock) {
              return <code {...props}>{children}</code>;
            }
            return (
              <CodeBlock
                language={match ? match[1] : ""}
                code={raw}
                onPreview={onPreviewArtifact}
              />
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});

MarkdownView.displayName = "MarkdownView";
