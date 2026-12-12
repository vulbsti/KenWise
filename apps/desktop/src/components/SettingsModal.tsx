import React, { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  FolderLock,
  KeyRound,
  Laptop,
  Moon,
  Palette,
  RefreshCw,
  Server,
  Sun,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { shortWhen } from "../lib/format";
import type {
  ClientPairingCode,
  DesktopEngineStatus,
  FilesSettingsView,
  HarnessesView,
  LimitPolicyView,
  LookSettings,
  PairedClient,
  SetupConnection,
  SetupProvider,
} from "../types/api";

export type SettingsTab = "accounts" | "files" | "engine" | "look";

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  initialAddMode?: "none" | "sub" | "key" | "own" | "cli";
  providers: SetupProvider[];
  connections: SetupConnection[];
  harnesses: HarnessesView;
  desktopStatus: DesktopEngineStatus | null;
  look: LookSettings;
  onUpdateLook: (patch: Partial<LookSettings>) => void;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}

const COMMON_KEYS = ["openai", "anthropic", "google", "openrouter", "deepseek", "mistral", "opencode-go"];
const ACCENTS: Array<{ id: LookSettings["accent"]; label: string; color: string }> = [
  { id: "sky", label: "Sky", color: "#5cb8ff" },
  { id: "iris", label: "Iris", color: "#9b87f5" },
  { id: "mint", label: "Mint", color: "#3cd48f" },
  { id: "amber", label: "Amber", color: "#f0b35e" },
  { id: "rose", label: "Rose", color: "#f472b6" },
  { id: "mono", label: "Mono", color: "#a1a8b8" },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialTab = "accounts",
  initialAddMode = "none",
  providers,
  connections,
  harnesses,
  desktopStatus,
  look,
  onUpdateLook,
  onRefresh,
  onClose,
}) => {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [addMode, setAddMode] = useState<"none" | "sub" | "key" | "own">(
    initialAddMode === "cli" ? "none" : initialAddMode,
  );
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  // Key & Custom Endpoint forms
  const [keyProvider, setKeyProvider] = useState("openai");
  const [keyValue, setKeyValue] = useState("");
  const [keyLabel, setKeyLabel] = useState("");
  const [savingKey, setSavingKey] = useState(false);

  const [ownName, setOwnName] = useState("");
  const [ownUrl, setOwnUrl] = useState("http://127.0.0.1:11434/v1");
  const [ownApi, setOwnApi] = useState("openai-completions");
  const [ownModel, setOwnModel] = useState("");
  const [ownKey, setOwnKey] = useState("");
  const [savingOwn, setSavingOwn] = useState(false);

  // OAuth sign-in flow
  const [signInAttempt, setSignInAttempt] = useState<Record<string, unknown> | null>(null);
  const [signInCode, setSignInCode] = useState("");

  // Limits
  const [limitPolicy, setLimitPolicy] = useState<LimitPolicyView | null>(null);
  const [capInput, setCapInput] = useState("");

  // Files
  const [filesView, setFilesView] = useState<FilesSettingsView | null>(null);
  const [grantInput, setGrantInput] = useState("");
  const [readInput, setReadInput] = useState("");
  const [hideInput, setHideInput] = useState("");

  // Engine & Paired Clients
  const [clients, setClients] = useState<PairedClient[]>([]);
  const [pairCode, setPairCode] = useState<ClientPairingCode | null>(null);
  const [copiedKey, setCopiedKey] = useState<string>("");
  const [localDesktopStatus, setLocalDesktopStatus] = useState<DesktopEngineStatus | null>(desktopStatus);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setAddMode(initialAddMode === "cli" ? "none" : initialAddMode);
      setStatusMsg("");
      setErrorMsg("");
    }
  }, [open, initialTab, initialAddMode]);

  useEffect(() => {
    setLocalDesktopStatus(desktopStatus);
  }, [desktopStatus]);

  const loadTabDetails = useCallback(async (targetTab: SettingsTab) => {
    try {
      if (targetTab === "accounts") {
        const lim = await api.getLimit().catch(() => null);
        if (lim) {
          setLimitPolicy(lim);
          setCapInput(lim.monthlyCapUsd != null ? String(lim.monthlyCapUsd) : "");
        }
      } else if (targetTab === "files") {
        const f = await api.getFiles();
        setFilesView(f);
      } else if (targetTab === "engine") {
        const [cl, ds] = await Promise.all([
          api.listClients().catch(() => ({ clients: [] })),
          window.kenwiseDesktop?.engineStatus?.().catch(() => null) ?? Promise.resolve(null),
        ]);
        setClients(cl.clients ?? []);
        if (ds) setLocalDesktopStatus(ds);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (open) void loadTabDetails(tab);
  }, [open, tab, loadTabDetails]);

  // Poll active OAuth sign-in attempt
  useEffect(() => {
    const id = typeof signInAttempt?.id === "string" ? signInAttempt.id : null;
    const st = typeof signInAttempt?.state === "string" ? signInAttempt.state : "";
    if (!id || ["saved", "failed", "expired", "cancelled"].includes(st)) return;
    const timer = window.setInterval(() => {
      void api
        .pollSignIn(id)
        .then((next) => {
          setSignInAttempt(next);
          if (next.state === "saved") {
            setStatusMsg("Subscription signed in and connected.");
            void onRefresh();
          }
        })
        .catch((err) => {
          setErrorMsg(err instanceof Error ? err.message : String(err));
          setSignInAttempt(null);
        });
    }, 1500);
    return () => window.clearInterval(timer);
  }, [signInAttempt, onRefresh]);

  if (!open) return null;

  const keyProviders = providers.filter((p) => p.key).sort((a, b) => a.name.localeCompare(b.name));
  const commonProviders = COMMON_KEYS.map((id) => keyProviders.find((p) => p.id === id)).filter(
    (p): p is SetupProvider => Boolean(p),
  );
  const signInProviders = providers.filter((p) => p.signIn);

  const handleSaveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyValue.trim()) return setErrorMsg("Paste an API key first.");
    setSavingKey(true);
    setErrorMsg("");
    setStatusMsg("Verifying key…");
    try {
      const res = await api.addApiKey({ provider: keyProvider, key: keyValue.trim(), label: keyLabel.trim() || null });
      setKeyValue("");
      setKeyLabel("");
      setAddMode("none");
      setStatusMsg(`${res.connection.providerName} connected.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setStatusMsg("");
    } finally {
      setSavingKey(false);
    }
  };

  const handleSaveOwn = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingOwn(true);
    setErrorMsg("");
    setStatusMsg("Testing endpoint…");
    try {
      const res = await api.addEndpoint({
        name: ownName.trim(),
        baseUrl: ownUrl.trim(),
        api: ownApi,
        model: ownModel.trim(),
        key: ownKey.trim(),
      });
      setOwnName("");
      setOwnModel("");
      setOwnKey("");
      setAddMode("none");
      setStatusMsg(`${res.connection.providerName} endpoint connected.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setStatusMsg("");
    } finally {
      setSavingOwn(false);
    }
  };

  const handleStartOAuth = async (providerId: string) => {
    setErrorMsg("");
    try {
      const attempt = await api.startSignIn(providerId);
      setSignInAttempt(attempt);
      if (typeof attempt.url === "string") window.open(attempt.url, "_blank", "noopener,noreferrer");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopy = (label: string, value: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopiedKey(label);
      window.setTimeout(() => setCopiedKey(""), 1600);
    });
  };

  return (
    <div className="kw-modal-backdrop" onClick={onClose}>
      <div className="kw-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Settings">
        <div className="kw-modal-hdr">
          <div className="kw-tabs">
            <button type="button" className={`kw-tab${tab === "accounts" ? " active" : ""}`} onClick={() => setTab("accounts")}>
              <KeyRound size={13} /> Accounts &amp; CLIs
            </button>
            <button type="button" className={`kw-tab${tab === "files" ? " active" : ""}`} onClick={() => setTab("files")}>
              <FolderLock size={13} /> Files &amp; Sandbox
            </button>
            <button type="button" className={`kw-tab${tab === "engine" ? " active" : ""}`} onClick={() => setTab("engine")}>
              <Server size={13} /> Engine &amp; Devices
            </button>
            <button type="button" className={`kw-tab${tab === "look" ? " active" : ""}`} onClick={() => setTab("look")}>
              <Palette size={13} /> Appearance
            </button>
          </div>
          <button type="button" className="kw-icon-btn" onClick={onClose} aria-label="Close settings">
            <X size={16} />
          </button>
        </div>

        <div className="kw-modal-body">
          {statusMsg && <div className="kw-badge ok">{statusMsg}</div>}
          {errorMsg && <div className="kw-badge err">{errorMsg}</div>}

          {/* ================= ACCOUNTS + CLI SUBSCRIPTIONS ================= */}
          {tab === "accounts" && (
            <>
              <section>
                <div className="kw-section-title">
                  <span>Connected Model Accounts ({connections.length})</span>
                  <div className="kw-inline">
                    <button type="button" className="kw-btn sm" onClick={() => setAddMode(addMode === "key" ? "none" : "key")}>
                      + API Key
                    </button>
                    <button type="button" className="kw-btn sm" onClick={() => setAddMode(addMode === "sub" ? "none" : "sub")}>
                      + OAuth
                    </button>
                    <button type="button" className="kw-btn sm" onClick={() => setAddMode(addMode === "own" ? "none" : "own")}>
                      + Local Endpoint
                    </button>
                  </div>
                </div>

                {addMode === "key" && (
                  <form className="kw-card" style={{ marginBottom: 12 }} onSubmit={handleSaveKey}>
                    <div className="kw-grid-2">
                      <div className="kw-field">
                        <label>Provider</label>
                        <select className="kw-select" value={keyProvider} onChange={(e) => setKeyProvider(e.target.value)}>
                          {commonProviders.length > 0 && (
                            <optgroup label="Common">
                              {commonProviders.map((p) => (
                                <option key={p.id} value={p.id}>{p.name}</option>
                              ))}
                            </optgroup>
                          )}
                          <optgroup label="All Providers">
                            {keyProviders.map((p) => (
                              <option key={p.id} value={p.id}>{p.name}</option>
                            ))}
                          </optgroup>
                        </select>
                      </div>
                      <div className="kw-field">
                        <label>Label (optional)</label>
                        <input className="kw-input" value={keyLabel} onChange={(e) => setKeyLabel(e.target.value)} placeholder="Personal / Work" />
                      </div>
                    </div>
                    <div className="kw-field">
                      <label>API Key</label>
                      <input
                        className="kw-input mono"
                        type="password"
                        value={keyValue}
                        onChange={(e) => setKeyValue(e.target.value)}
                        placeholder="sk-…"
                        autoFocus
                      />
                    </div>
                    <div className="kw-card-acts">
                      <button type="submit" className="kw-btn primary sm" disabled={savingKey}>
                        {savingKey ? "Testing…" : "Test & Save"}
                      </button>
                      <button type="button" className="kw-btn ghost sm" onClick={() => setAddMode("none")}>
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {addMode === "sub" && (
                  <div className="kw-card" style={{ marginBottom: 12 }}>
                    <div className="kw-section-title">OAuth Subscription Sign-In</div>
                    {!signInAttempt ? (
                      <div className="kw-row-list">
                        {signInProviders.map((p) => (
                          <div key={p.id} className="kw-row">
                            <span className="kw-row-title">{p.name}</span>
                            <button type="button" className="kw-btn sm" onClick={() => void handleStartOAuth(p.id)}>
                              {p.connected ? "Add another" : "Sign in"}
                            </button>
                          </div>
                        ))}
                        {signInProviders.length === 0 && (
                          <div className="kw-row">
                            <span className="kw-row-sub">No OAuth providers configured.</span>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="kw-stack">
                        <div className="kw-card-sub">
                          {typeof signInAttempt.deviceCode === "string"
                            ? `Enter code ${signInAttempt.deviceCode} in your browser.`
                            : "Approve KenWise in the browser tab that opened."}
                        </div>
                        {typeof signInAttempt.url === "string" && (
                          <a className="kw-btn sm" href={signInAttempt.url} target="_blank" rel="noopener noreferrer">
                            Open sign-in page
                          </a>
                        )}
                        {Boolean(signInAttempt.paste) && (
                          <form
                            className="kw-inline"
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (!signInCode.trim() || typeof signInAttempt.id !== "string") return;
                              void api
                                .submitSignInCode(signInAttempt.id, signInCode.trim())
                                .then(() => setSignInCode(""))
                                .catch((err) => setErrorMsg(err instanceof Error ? err.message : String(err)));
                            }}
                          >
                            <input
                              className="kw-input mono"
                              style={{ flex: 1 }}
                              value={signInCode}
                              onChange={(e) => setSignInCode(e.target.value)}
                              placeholder="Paste callback URL or code"
                            />
                            <button type="submit" className="kw-btn primary sm">Submit</button>
                          </form>
                        )}
                        <button
                          type="button"
                          className="kw-btn ghost sm"
                          onClick={() => {
                            if (typeof signInAttempt.id === "string") void api.cancelSignIn(signInAttempt.id).catch(() => {});
                            setSignInAttempt(null);
                          }}
                        >
                          Cancel sign-in
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {addMode === "own" && (
                  <form className="kw-card" style={{ marginBottom: 12 }} onSubmit={handleSaveOwn}>
                    <div className="kw-grid-2">
                      <div className="kw-field">
                        <label>Name</label>
                        <input className="kw-input" value={ownName} onChange={(e) => setOwnName(e.target.value)} placeholder="Local Ollama" required />
                      </div>
                      <div className="kw-field">
                        <label>Base URL</label>
                        <input className="kw-input mono" value={ownUrl} onChange={(e) => setOwnUrl(e.target.value)} required />
                      </div>
                    </div>
                    <div className="kw-grid-2">
                      <div className="kw-field">
                        <label>Model ID</label>
                        <input className="kw-input mono" value={ownModel} onChange={(e) => setOwnModel(e.target.value)} placeholder="qwen3:32b" required />
                      </div>
                      <div className="kw-field">
                        <label>Protocol</label>
                        <select className="kw-select" value={ownApi} onChange={(e) => setOwnApi(e.target.value)}>
                          <option value="openai-completions">OpenAI Chat Completions</option>
                          <option value="openai-responses">OpenAI Responses</option>
                          <option value="anthropic-messages">Anthropic Messages</option>
                        </select>
                      </div>
                    </div>
                    <div className="kw-field">
                      <label>API Key (optional)</label>
                      <input className="kw-input mono" type="password" value={ownKey} onChange={(e) => setOwnKey(e.target.value)} />
                    </div>
                    <div className="kw-card-acts">
                      <button type="submit" className="kw-btn primary sm" disabled={savingOwn}>
                        {savingOwn ? "Testing…" : "Test & Save"}
                      </button>
                      <button type="button" className="kw-btn ghost sm" onClick={() => setAddMode("none")}>
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                <div className="kw-row-list">
                  {connections.map((c) => (
                    <div key={c.id} className="kw-row">
                      <div className="kw-row-main">
                        <span className="kw-row-title">
                          {c.providerName}{c.label ? ` (${c.label})` : ""}
                        </span>
                        <span className="kw-row-sub">
                          {c.endpoint
                            ? `${c.endpoint.baseUrl} · ${c.endpoint.model}`
                            : `${c.method}${c.hint ? ` · ${c.hint}` : ""}${c.source ? ` · ${c.source}` : ""}`}
                        </span>
                      </div>
                      <div className="kw-inline">
                        <span className={`kw-badge ${c.status === "ready" ? "ok" : "warn"}`}>{c.status}</span>
                        {!c.source && c.method !== "env" && (
                          <button
                            type="button"
                            className="kw-icon-btn"
                            title="Remove connection"
                            onClick={() => {
                              void api.deleteConnection(c.id).then(() => onRefresh()).catch((err) => setErrorMsg(err.message));
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {connections.length === 0 && (
                    <div className="kw-row">
                      <span className="kw-row-sub">No API or OAuth model accounts connected yet.</span>
                    </div>
                  )}
                </div>
              </section>

              <section>
                <div className="kw-section-title">
                  <span className="kw-inline">
                    <Terminal size={13} /> CLI Subscriptions (Claude Code, Codex, Gemini)
                  </span>
                  <button
                    type="button"
                    className="kw-btn ghost sm"
                    onClick={() => {
                      void api.rescanHarnesses().then(() => onRefresh()).catch((err) => setErrorMsg(err.message));
                    }}
                  >
                    <RefreshCw size={12} /> Rescan
                  </button>
                </div>
                <div className="kw-row-list" style={{ marginBottom: 10 }}>
                  {harnesses.harnesses.map((h) => (
                    <div key={h.id} className="kw-row">
                      <div className="kw-row-main">
                        <span className="kw-row-title">{h.name}</span>
                        <span className="kw-row-sub">
                          {h.available
                            ? `${h.version || "Installed"}${h.authHint ? ` · ${h.authHint}` : ""}`
                            : `Not found on PATH (${h.binary})`}
                        </span>
                      </div>
                      {h.available ? (
                        <button
                          type="button"
                          role="switch"
                          aria-checked={h.enabled}
                          className={`kw-switch${h.enabled ? " on" : ""}`}
                          onClick={() => {
                            void api
                              .updateHarnesses({ enabled: { [h.id]: !h.enabled } })
                              .then(() => onRefresh())
                              .catch((err) => setErrorMsg(err.message));
                          }}
                        />
                      ) : (
                        <span className="kw-muted">Unavailable</span>
                      )}
                    </div>
                  ))}
                </div>
                <div className="kw-grid-2">
                  <div className="kw-field">
                    <label>Preferred Worker Runner</label>
                    <select
                      className="kw-select"
                      value={harnesses.preferredWorker}
                      onChange={(e) => {
                        void api
                          .updateHarnesses({ preferredWorker: e.target.value })
                          .then(() => onRefresh())
                          .catch((err) => setErrorMsg(err.message));
                      }}
                    >
                      <option value="auto">Auto (OpenClaw default, CLI fallback)</option>
                      <option value="openclaw">OpenClaw container</option>
                      {harnesses.harnesses
                        .filter((h) => h.available && h.enabled)
                        .map((h) => (
                          <option key={h.id} value={h.id}>
                            {h.name} (CLI subscription)
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className="kw-field">
                    <label>Brain Fallback (when no API key is connected)</label>
                    <select
                      className="kw-select"
                      value={harnesses.brainFallback || ""}
                      onChange={(e) => {
                        void api
                          .updateHarnesses({ brainFallback: e.target.value || null })
                          .then(() => onRefresh())
                          .catch((err) => setErrorMsg(err.message));
                      }}
                    >
                      <option value="">Off (recommended)</option>
                      <option value="claude">Claude Code</option>
                      <option value="codex">OpenAI Codex CLI</option>
                    </select>
                  </div>
                </div>
              </section>

              {limitPolicy && (
                <section>
                  <div className="kw-section-title">When a Subscription Hits Its Limit</div>
                  <div className="kw-card">
                    <div className="kw-seg">
                      {(["switch", "wait", "ask"] as const).map((choice) => (
                        <button
                          key={choice}
                          type="button"
                          className={limitPolicy.choice === choice ? "active" : ""}
                          onClick={() => {
                            void api
                              .saveLimit({ choice })
                              .then((next) => setLimitPolicy(next))
                              .catch((err) => setErrorMsg(err.message));
                          }}
                        >
                          {choice === "switch" ? "Switch to paid" : choice === "wait" ? "Wait for reset" : "Ask me first"}
                        </button>
                      ))}
                    </div>
                    <div className="kw-inline" style={{ justifyContent: "space-between" }}>
                      <label style={{ fontSize: 13 }}>Monthly paid spend cap (USD)</label>
                      <input
                        className="kw-input mono"
                        style={{ width: 120 }}
                        type="number"
                        min={0}
                        step={1}
                        value={capInput}
                        placeholder="No cap"
                        onChange={(e) => setCapInput(e.target.value)}
                        onBlur={() => {
                          const val = capInput.trim() === "" ? null : Number(capInput);
                          void api
                            .saveLimit({ monthlyCapUsd: val })
                            .then((next) => setLimitPolicy(next))
                            .catch((err) => setErrorMsg(err.message));
                        }}
                      />
                    </div>
                    <div className="kw-muted">
                      ${Number(limitPolicy.spentThisMonthUsd ?? 0).toFixed(2)} spent this month
                      {limitPolicy.monthlyCapUsd != null ? ` of $${limitPolicy.monthlyCapUsd} cap` : ""}.
                    </div>
                  </div>
                </section>
              )}
            </>
          )}

          {/* ================= FILES & SANDBOX ================= */}
          {tab === "files" && filesView && (
            <>
              <p className="kw-muted" style={{ margin: 0 }}>
                {filesView.contained
                  ? `Host mode: ${filesView.place}. Sensitive directories (.ssh, .aws, .env*, browser profiles) are always masked.`
                  : "Uncontained host mode active (EV_OPENCLAW_SANDBOX=host)."}
              </p>

              <section>
                <div className="kw-section-title">Writable Folder Grants</div>
                <div className="kw-row-list" style={{ marginBottom: 8 }}>
                  {filesView.grants.map((g) => (
                    <div key={g.id} className="kw-row">
                      <div className="kw-row-main">
                        <span className="kw-row-title kw-mono">{g.shown}</span>
                        <span className="kw-row-sub">Scope: {g.scope}</span>
                      </div>
                      <button
                        type="button"
                        className="kw-btn ghost sm danger"
                        onClick={() => void api.revokeGrant(g.id).then(setFilesView).catch((e) => setErrorMsg(e.message))}
                      >
                        Revoke
                      </button>
                    </div>
                  ))}
                  {filesView.grants.length === 0 && (
                    <div className="kw-row"><span className="kw-row-sub">No writable folder grants yet.</span></div>
                  )}
                </div>
                <form
                  className="kw-inline"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!grantInput.trim()) return;
                    void api
                      .grantFolder(grantInput.trim())
                      .then((next) => {
                        setFilesView(next);
                        setGrantInput("");
                      })
                      .catch((err) => setErrorMsg(err.message));
                  }}
                >
                  <input
                    className="kw-input mono"
                    style={{ flex: 1 }}
                    value={grantInput}
                    onChange={(e) => setGrantInput(e.target.value)}
                    placeholder="Grant writable folder, e.g. ~/proj/app"
                  />
                  <button type="submit" className="kw-btn sm">Grant</button>
                </form>
              </section>

              <section>
                <div className="kw-section-title">Read-Only Roots</div>
                <div className="kw-row-list" style={{ marginBottom: 8 }}>
                  {filesView.readRoots.map((root, idx) => (
                    <div key={root} className="kw-row">
                      <span className="kw-row-title kw-mono">{root}</span>
                      {idx > 0 && (
                        <button
                          type="button"
                          className="kw-btn ghost sm"
                          onClick={() =>
                            void api
                              .updateFiles({ readRoots: filesView.readRoots.slice(1).filter((r) => r !== root) })
                              .then(setFilesView)
                          }
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                <form
                  className="kw-inline"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!readInput.trim()) return;
                    void api
                      .updateFiles({ readRoots: [...filesView.readRoots.slice(1), readInput.trim()] })
                      .then((next) => {
                        setFilesView(next);
                        setReadInput("");
                      })
                      .catch((err) => setErrorMsg(err.message));
                  }}
                >
                  <input
                    className="kw-input mono"
                    style={{ flex: 1 }}
                    value={readInput}
                    onChange={(e) => setReadInput(e.target.value)}
                    placeholder="Add read-only folder…"
                  />
                  <button type="submit" className="kw-btn sm">Add</button>
                </form>
              </section>

              <section>
                <div className="kw-section-title">Additional Hidden Paths</div>
                <div className="kw-row-list" style={{ marginBottom: 8 }}>
                  {filesView.hidden.map((p) => (
                    <div key={p} className="kw-row">
                      <span className="kw-row-title kw-mono">{p}</span>
                      <button
                        type="button"
                        className="kw-btn ghost sm"
                        onClick={() =>
                          void api
                            .updateFiles({ hidden: filesView.hidden.filter((item) => item !== p) })
                            .then(setFilesView)
                        }
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
                <form
                  className="kw-inline"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!hideInput.trim()) return;
                    void api
                      .updateFiles({ hidden: [...filesView.hidden, hideInput.trim()] })
                      .then((next) => {
                        setFilesView(next);
                        setHideInput("");
                      })
                      .catch((err) => setErrorMsg(err.message));
                  }}
                >
                  <input
                    className="kw-input mono"
                    style={{ flex: 1 }}
                    value={hideInput}
                    onChange={(e) => setHideInput(e.target.value)}
                    placeholder="Hide extra folder, e.g. ~/finance"
                  />
                  <button type="submit" className="kw-btn sm">Hide</button>
                </form>
              </section>
            </>
          )}

          {/* ================= ENGINE & PAIRED DEVICES ================= */}
          {tab === "engine" && (
            <>
              <section>
                <div className="kw-section-title">Engine Connection</div>
                <div className="kw-row-list" style={{ marginBottom: 10 }}>
                  <div className="kw-row">
                    <div className="kw-row-main">
                      <span className="kw-row-title">
                        {localDesktopStatus?.mode === "remote" ? "Remote KenWise Engine" : "Local KenWise Engine"}
                      </span>
                      <span className="kw-row-sub kw-mono">
                        {localDesktopStatus?.url || window.location.origin}
                      </span>
                    </div>
                    <span className="kw-badge ok">
                      <span className="kw-dot ok" /> Connected
                    </span>
                  </div>
                  {localDesktopStatus?.mode === "local" && localDesktopStatus.dataDir && (
                    <div className="kw-row">
                      <div className="kw-row-main">
                        <span className="kw-row-title">Local Data Directory</span>
                        <span className="kw-row-sub kw-mono">{localDesktopStatus.dataDir}</span>
                      </div>
                    </div>
                  )}
                  {localDesktopStatus?.mode === "remote" && (
                    <div className="kw-row">
                      <div className="kw-row-main">
                        <span className="kw-row-title">Auto-Paired Local PC Node</span>
                        <span className="kw-row-sub">
                          {localDesktopStatus.nodeActive
                            ? `Active (${localDesktopStatus.nodeId || "personal_sandbox"})`
                            : "Disabled"}
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={localDesktopStatus.nodeActive}
                        className={`kw-switch${localDesktopStatus.nodeActive ? " on" : ""}`}
                        onClick={() => {
                          void window.kenwiseDesktop
                            ?.toggleLocalNode({ enabled: !localDesktopStatus.nodeActive })
                            .then(() => loadTabDetails("engine"))
                            .catch((err) => setErrorMsg(err instanceof Error ? err.message : String(err)));
                        }}
                      />
                    </div>
                  )}
                  {localDesktopStatus?.mode === "local" && localDesktopStatus.backgroundService?.supported && (
                    <div className="kw-row">
                      <div className="kw-row-main">
                        <span className="kw-row-title">Keep running in background (systemd --user)</span>
                        <span className="kw-row-sub">
                          Keeps routines, proactive briefs, and Active Memory consolidation running when closed.
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={localDesktopStatus.backgroundService.enabled}
                        className={`kw-switch${localDesktopStatus.backgroundService.enabled ? " on" : ""}`}
                        onClick={() => {
                          void window.kenwiseDesktop
                            ?.toggleBackgroundService(!localDesktopStatus.backgroundService.enabled)
                            .then(() => loadTabDetails("engine"))
                            .catch((err) => setErrorMsg(err instanceof Error ? err.message : String(err)));
                        }}
                      />
                    </div>
                  )}
                </div>

                {window.kenwiseDesktop && (
                  <button
                    type="button"
                    className="kw-btn primary"
                    onClick={() => void window.kenwiseDesktop?.openConnectScreen()}
                  >
                    <Laptop size={14} /> Switch / Connect Engine…
                  </button>
                )}
              </section>

              <section>
                <div className="kw-section-title">
                  <span>Pair Another Device</span>
                  <button
                    type="button"
                    className="kw-btn sm"
                    onClick={() => {
                      void api
                        .createPairCode(window.location.origin)
                        .then((code) => setPairCode(code))
                        .catch((err) => setErrorMsg(err instanceof Error ? err.message : String(err)));
                    }}
                  >
                    Generate Pairing Code
                  </button>
                </div>

                {pairCode && (
                  <div className="kw-card highlight" style={{ marginBottom: 10 }}>
                    <div className="kw-card-hdr">
                      <span className="kw-mono" style={{ fontSize: 18, fontWeight: 700, letterSpacing: "0.06em" }}>
                        {pairCode.code}
                      </span>
                      <span className="kw-muted">Expires {shortWhen(pairCode.expiresAt)}</span>
                    </div>
                    {pairCode.connectUri && (
                      <code className="kw-mono" style={{ fontSize: 12, wordBreak: "break-all", color: "var(--accent)" }}>
                        {pairCode.connectUri}
                      </code>
                    )}
                    <div className="kw-card-acts">
                      <button type="button" className="kw-btn sm" onClick={() => handleCopy("code", pairCode.code)}>
                        {copiedKey === "code" ? <Check size={12} /> : <Copy size={12} />}
                        {copiedKey === "code" ? "Copied" : "Copy Code"}
                      </button>
                      {pairCode.connectUri && (
                        <button
                          type="button"
                          className="kw-btn sm"
                          onClick={() => handleCopy("uri", pairCode.connectUri!)}
                        >
                          {copiedKey === "uri" ? <Check size={12} /> : <Copy size={12} />}
                          {copiedKey === "uri" ? "Copied" : "Copy kenwise:// Link"}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                <div className="kw-section-title">Paired Clients ({clients.length})</div>
                <div className="kw-row-list">
                  {clients.map((cl) => (
                    <div key={cl.clientId} className="kw-row">
                      <div className="kw-row-main">
                        <span className="kw-row-title">{cl.name}</span>
                        <span className="kw-row-sub kw-mono">
                          {cl.platform || "client"} · {cl.clientId}
                          {cl.lastSeenAt ? ` · seen ${shortWhen(cl.lastSeenAt)}` : ""}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="kw-btn ghost sm danger"
                        onClick={() => {
                          void api
                            .revokeClient(cl.clientId)
                            .then(() => loadTabDetails("engine"))
                            .catch((err) => setErrorMsg(err.message));
                        }}
                      >
                        Revoke
                      </button>
                    </div>
                  ))}
                  {clients.length === 0 && (
                    <div className="kw-row">
                      <span className="kw-row-sub">No remote desktop or mobile clients paired yet.</span>
                    </div>
                  )}
                </div>
              </section>
            </>
          )}

          {/* ================= APPEARANCE ================= */}
          {tab === "look" && (
            <div className="kw-stack">
              <div className="kw-card">
                <div className="kw-card-hdr">
                  <div>
                    <div className="kw-card-title">Theme</div>
                    <div className="kw-card-sub">Switch between dark charcoal and crisp light mode</div>
                  </div>
                  <div className="kw-seg">
                    <button
                      type="button"
                      className={look.theme === "dark" ? "active" : ""}
                      onClick={() => onUpdateLook({ theme: "dark" })}
                    >
                      <Moon size={13} /> Dark
                    </button>
                    <button
                      type="button"
                      className={look.theme === "light" ? "active" : ""}
                      onClick={() => onUpdateLook({ theme: "light" })}
                    >
                      <Sun size={13} /> Light
                    </button>
                  </div>
                </div>
              </div>

              <div className="kw-card">
                <div className="kw-card-title">Accent</div>
                <div className="kw-inline">
                  {ACCENTS.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      className={`kw-btn sm${look.accent === a.id ? " primary" : ""}`}
                      onClick={() => onUpdateLook({ accent: a.id })}
                    >
                      <span
                        style={{
                          width: 10,
                          height: 10,
                          borderRadius: "50%",
                          background: a.color,
                          display: "inline-block",
                        }}
                      />
                      {a.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="kw-card">
                <div className="kw-card-hdr">
                  <span className="kw-card-title">Spacing Density</span>
                  <div className="kw-seg">
                    <button
                      type="button"
                      className={look.density === "cosy" ? "active" : ""}
                      onClick={() => onUpdateLook({ density: "cosy" })}
                    >
                      Cosy
                    </button>
                    <button
                      type="button"
                      className={look.density === "compact" ? "active" : ""}
                      onClick={() => onUpdateLook({ density: "compact" })}
                    >
                      Compact
                    </button>
                  </div>
                </div>
              </div>

              <div className="kw-card">
                <div className="kw-card-hdr">
                  <span className="kw-card-title">Typography</span>
                  <div className="kw-seg">
                    {(["sans", "serif", "mono"] as const).map((font) => (
                      <button
                        key={font}
                        type="button"
                        className={look.font === font ? "active" : ""}
                        onClick={() => onUpdateLook({ font })}
                      >
                        {font.charAt(0).toUpperCase() + font.slice(1)}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
