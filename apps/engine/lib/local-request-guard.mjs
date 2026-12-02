import { isIP } from "node:net";

const TAILSCALE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.ts\.net$/i;

function isLoopbackName(hostname) {
  const name = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (name === "localhost" || name === "::1") return true;
  return isIP(name) === 4 && name.startsWith("127.");
}

function isTailscaleName(hostname) {
  return TAILSCALE_HOST.test(hostname);
}

function splitHost(value) {
  const match = /^(\[[^\]]+\]|[^:\s/]+)(?::(\d+))?$/.exec(value);
  if (!match) return null;
  const port = match[2] ? Number(match[2]) : null;
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
  return { hostname: match[1], port };
}

function normalizeOrigin(value) {
  let url;
  try { url = new URL(String(value).trim()); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const defaultPort = url.protocol === "https:" ? 443 : 80;
  return {
    origin: url.origin,
    protocol: url.protocol,
    hostname: url.hostname.toLowerCase(),
    port: Number(url.port || defaultPort),
    defaultPort
  };
}

function hostMatchesOrigin(parsed, origin) {
  if (!parsed) return false;
  return parsed.hostname.toLowerCase() === origin.hostname
    && (parsed.port ?? origin.defaultPort) === origin.port;
}

export function allowedOriginsFromEnv(env = process.env) {
  const raw = String(env.EV_ALLOWED_ORIGINS ?? "").trim();
  if (!raw) return [];
  return raw.split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
    const parsed = normalizeOrigin(item);
    if (!parsed) throw Object.assign(new Error(`EV_ALLOWED_ORIGINS entry must be an http(s) origin, not "${item}"`), { code: "INVALID_ALLOWED_ORIGIN" });
    return parsed.origin;
  });
}

export function localRequestRejection({ host, origin, forwardedHost, forwardedProto, port, place = "local", allowedOrigins = [] }) {
  const parsedHost = splitHost(String(host ?? "").trim());
  if (!parsedHost) return "Host is not this local EV daemon";

  const allowed = (Array.isArray(allowedOrigins) ? allowedOrigins : []).map(normalizeOrigin).filter(Boolean);
  const isLocalHost = isLoopbackName(parsedHost.hostname) && parsedHost.port === port;
  const isAllowedHost = allowed.some((entry) => hostMatchesOrigin(parsedHost, entry));
  const isCloudTailscaleHost = place === "cloud" && isTailscaleName(parsedHost.hostname);

  if (!isLocalHost && !isAllowedHost && !isCloudTailscaleHost) return "Host is not this local EV daemon";
  if (origin === undefined) return null;

  const parsedOrigin = normalizeOrigin(origin);
  if (!parsedOrigin) return "Origin is not this local EV daemon";

  if (parsedOrigin.protocol === "http:" && isLoopbackName(parsedOrigin.hostname) && parsedOrigin.port === port && isLocalHost) {
    return null;
  }

  const hasForwardedHost = forwardedHost !== undefined && String(forwardedHost).trim() !== "";
  const parsedForwardedHost = hasForwardedHost ? splitHost(String(forwardedHost).trim()) : null;
  const protoOk = forwardedProto === undefined || String(forwardedProto).trim().toLowerCase() === parsedOrigin.protocol.slice(0, -1);

  if (allowed.some((entry) => entry.origin === parsedOrigin.origin)) {
    if (!isLocalHost && !hostMatchesOrigin(parsedHost, parsedOrigin)) return "Origin is not this local EV daemon";
    if (hasForwardedHost && !hostMatchesOrigin(parsedForwardedHost, parsedOrigin)) return "Origin is not this local EV daemon";
    return null;
  }

  if (place === "cloud" && parsedOrigin.protocol === "https:" && isTailscaleName(parsedOrigin.hostname) && protoOk) {
    if (isLocalHost) {
      if (hasForwardedHost && hostMatchesOrigin(parsedForwardedHost, parsedOrigin)) return null;
    } else if (hostMatchesOrigin(parsedHost, parsedOrigin) && (!hasForwardedHost || hostMatchesOrigin(parsedForwardedHost, parsedOrigin))) {
      return null;
    }
  }

  return "Origin is not this local EV daemon";
}
