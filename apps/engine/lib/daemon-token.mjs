import { randomBytes, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateFileSync } from "./file-permissions.mjs";

export const COOKIE = "ev_session";

export function createDaemonToken({ dataRoot, env = process.env }) {
  const token = env.EV_API_TOKEN || randomBytes(32).toString("base64url");
  const path = join(dataRoot, "api-token");
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  ensurePrivateFileSync(path);
  return { token, path };
}

function same(expected, given) {
  if (typeof given !== "string" || !given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieValue(header, name) {
  for (const part of String(header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

export function extractRequestToken(request) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(request.headers.authorization ?? ""))?.[1];
  return bearer || cookieValue(request.headers.cookie, COOKIE) || null;
}

export function carriesToken(request, token) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(request.headers.authorization ?? ""))?.[1];
  return same(token, bearer) || same(token, cookieValue(request.headers.cookie, COOKIE));
}

export function sessionCookie(token, { secure = false } = {}) {
  return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/${secure ? "; Secure" : ""}`;
}

export { same as tokenMatches };
