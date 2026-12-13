export function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function dayKey(iso?: string | null): string {
  if (!iso) return "unknown";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` : "unknown";
}

export function dayLabel(iso?: string | null): string {
  if (!iso) return "Earlier";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "Earlier";
  const days = Math.round((startOfDay(new Date()).getTime() - startOfDay(d).getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: "long" });
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

export function clockTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function shortWhen(iso?: string | null): string {
  if (!iso) return "";
  const label = dayLabel(iso);
  const time = clockTime(iso);
  return label === "Today" ? time : `${label}, ${time}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseCapabilities(node: { capabilities?: string[]; capabilitiesJson?: string }): string[] {
  if (Array.isArray(node.capabilities)) return node.capabilities;
  if (typeof node.capabilitiesJson === "string") {
    try {
      const parsed = JSON.parse(node.capabilitiesJson);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // ignore invalid json
    }
  }
  return [];
}

export function taskStatusInfo(status: string, outcome?: string | null): { label: string; tone: "accent" | "ok" | "warn" | "err" | "" } {
  if (status === "completed") {
    if (outcome === "blocked") return { label: "Blocked", tone: "warn" };
    if (outcome === "partial") return { label: "Partial", tone: "warn" };
    return { label: "Delivered", tone: "ok" };
  }
  if (status === "running" || status === "leased") return { label: "Working", tone: "accent" };
  if (status === "verifying" || status === "reviewing") return { label: "Reviewing", tone: "accent" };
  if (status === "waiting") return { label: "Needs you", tone: "warn" };
  if (status === "paused_offline") return { label: "Waiting for node", tone: "warn" };
  if (status === "held") return { label: "On hold", tone: "" };
  if (status === "failed") return { label: "Failed", tone: "err" };
  return { label: "Queued", tone: "" };
}
