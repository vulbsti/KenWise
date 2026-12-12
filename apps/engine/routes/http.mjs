export function json(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(value));
}

export async function readBody(request, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) {
      throw Object.assign(new Error("Request body is too large"), { statusCode: 413, code: "PAYLOAD_TOO_LARGE" });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(request, limit = 1024 * 1024) {
  const body = await readBody(request, limit);
  if (!body.length) return {};
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400, code: "INVALID_JSON" });
  }
}

export function safeConversation(url) {
  const conversationId = url.searchParams.get("conversationId") ?? "default";
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(conversationId)) {
    throw Object.assign(new Error("A safe conversationId is required"), { statusCode: 400 });
  }
  return conversationId;
}

export function bearerToken(request) {
  return /^Bearer\s+(\S+)$/i.exec(String(request.headers.authorization ?? ""))?.[1] ?? null;
}
