import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, FileText, Image as ImageIcon, Loader2, Paperclip, X } from "lucide-react";
import { api } from "../lib/api";
import { formatBytes } from "../lib/format";
import type { AttachmentRecord } from "../types/api";

interface ComposerProps {
  conversationId: string;
  disabled?: boolean;
  onSend: (text: string, attachments: AttachmentRecord[]) => Promise<void> | void;
  onError: (msg: string) => void;
}

export const Composer: React.FC<ComposerProps> = ({ conversationId, disabled, onSend, onError }) => {
  const draftKey = `kenwise.draft.${conversationId}`;
  const [text, setText] = useState<string>(() => {
    try {
      return localStorage.getItem(draftKey) ?? "";
    } catch {
      return "";
    }
  });
  const [attachments, setAttachments] = useState<AttachmentRecord[]>([]);
  const [uploading, setUploading] = useState(0);
  const [dragging, setDragging] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    try {
      setText(localStorage.getItem(draftKey) ?? "");
    } catch {
      setText("");
    }
  }, [draftKey]);

  useEffect(() => {
    try {
      if (text) localStorage.setItem(draftKey, text);
      else localStorage.removeItem(draftKey);
    } catch {
      // ignore
    }
    const ta = textareaRef.current;
    if (ta) {
      ta.style.height = "auto";
      ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 26), 180)}px`;
    }
  }, [text, draftKey]);

  const uploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (!list.length) return;
    setUploading((n) => n + list.length);
    for (const file of list) {
      try {
        const res = await api.uploadAttachment(file, conversationId);
        const record: AttachmentRecord = {
          ...res.attachment,
          url: res.url || `/api/v1/attachments/${encodeURIComponent(res.attachment.attachmentId)}`,
        };
        setAttachments((prev) => [...prev, record]);
      } catch (err) {
        onError(`Upload failed (${file.name}): ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setUploading((n) => Math.max(0, n - 1));
      }
    }
  };

  const removeAttachment = (attachmentId: string) => {
    setAttachments((prev) => prev.filter((a) => a.attachmentId !== attachmentId));
    void api.deleteAttachment(attachmentId).catch(() => {});
  };

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (disabled || uploading > 0) return;
    const trimmed = text.trim();
    if (!trimmed && !attachments.length) return;
    const toSendAttachments = [...attachments];
    setText("");
    setAttachments([]);
    try {
      localStorage.removeItem(draftKey);
    } catch {
      // ignore
    }
    void onSend(trimmed, toSendAttachments);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedFiles: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length) {
      e.preventDefault();
      void uploadFiles(pastedFiles);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLFormElement>) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer?.files?.length) {
      void uploadFiles(e.dataTransfer.files);
    }
  };

  return (
    <div className="kw-composer-wrap">
      <form
        className={`kw-composer-box${dragging ? " dragging" : ""}`}
        onSubmit={handleSubmit}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        {(attachments.length > 0 || uploading > 0) && (
          <div className="kw-attach-chips">
            {attachments.map((att) => {
              const isImg = att.kind === "image" || att.mimeType.startsWith("image/");
              const src = att.url || `/api/v1/attachments/${encodeURIComponent(att.attachmentId)}`;
              return (
                <div key={att.attachmentId} className="kw-attach-chip" title={`${att.filename} (${formatBytes(att.bytes)})`}>
                  {isImg ? <img src={src} alt={att.filename} /> : <FileText size={14} />}
                  <span>{att.filename}</span>
                  <button
                    type="button"
                    className="kw-icon-btn"
                    style={{ width: 18, height: 18 }}
                    onClick={() => removeAttachment(att.attachmentId)}
                    aria-label={`Remove ${att.filename}`}
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
            {uploading > 0 && (
              <div className="kw-attach-chip">
                <Loader2 size={13} className="spin" />
                <span>Uploading {uploading} file{uploading > 1 ? "s" : ""}…</span>
              </div>
            )}
          </div>
        )}

        <div className="kw-composer-row">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) void uploadFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            className="kw-icon-btn"
            onClick={() => fileInputRef.current?.click()}
            title="Attach files or images (or drag & drop / paste)"
            aria-label="Attach files"
          >
            <Paperclip size={16} />
          </button>

          <textarea
            ref={textareaRef}
            className="kw-composer-textarea"
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={
              dragging
                ? "Drop files or images to attach…"
                : "Message KenWise… (paste images, drop files, or press Enter)"
            }
            aria-label="Message KenWise"
          />

          <button
            type="submit"
            className="kw-btn primary"
            style={{ width: 34, height: 34, padding: 0, borderRadius: 10 }}
            disabled={disabled || uploading > 0 || (!text.trim() && attachments.length === 0)}
            aria-label="Send message"
          >
            <ArrowUp size={16} />
          </button>
        </div>

        {dragging && (
          <div className="kw-inline kw-muted" style={{ fontSize: 12 }}>
            <ImageIcon size={13} /> Drop files to upload to KenWise Deep Archive & attach to this turn
          </div>
        )}
      </form>
    </div>
  );
};
