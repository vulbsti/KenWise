import { useClock, useTimeZone } from "../lib/local-time.mjs";
import { currentRoutes, tryKey } from "../lib/ev-model.mjs";
import { json, readJson } from "./http.mjs";

export function createAccountsRoutes({ store, connections, signIns }) {
  return async function handleAccountsRoutes(request, response, url) {
    if (!url.pathname.startsWith("/api/assistant/setup")) return false;
    const path = url.pathname.slice("/api/assistant/setup".length);
    const { method } = request;
    const routes = currentRoutes();

    if (method === "GET" && path === "") {
      return json(response, 200, {
        providers: connections.providers(),
        connections: connections.list(),
      });
    }

    if (method === "GET" && path === "/guide") {
      return json(response, 200, routes?.guideView ? routes.guideView() : { models: [], off: [] });
    }

    if (method === "POST" && path === "/guide/off") {
      const body = await readJson(request);
      return json(response, 200, routes?.setOff ? routes.setOff(String(body.model ?? ""), body.off !== false) : { off: [] });
    }

    if (method === "POST" && path === "/time-zone") {
      const body = await readJson(request);
      const timeZone = useTimeZone(body.timeZone);
      if (timeZone) store.saveSetting("timeZone", timeZone);
      if (typeof body.hour12 === "boolean") store.saveSetting("hour12", useClock(body.hour12));
      return json(response, 200, { timeZone, hour12: store.setting("hour12") ?? false });
    }

    if (method === "GET" && path === "/limit") {
      return json(response, 200, routes?.limitView ? routes.limitView() : { choice: "wait", monthlyCapUsd: null });
    }

    if (method === "POST" && path === "/limit") {
      const body = await readJson(request);
      const saved = routes?.saveLimitPolicy
        ? routes.saveLimitPolicy({
            choice: body.choice,
            monthlyCapUsd: body.monthlyCapUsd,
            brainModel: body.brainModel,
            workerModel: body.workerModel,
          })
        : {};
      return json(response, 200, saved);
    }

    if (method === "POST" && path === "/limit/allow") {
      return json(response, 200, routes?.allowLimitOverride ? routes.allowLimitOverride() : { allowed: true });
    }

    if (method === "POST" && path === "/connections") {
      const body = await readJson(request);
      const provider = String(body.provider ?? "");
      const key = String(body.key ?? "").trim();
      if (!connections.models.getProvider(provider)) {
        throw Object.assign(new Error(`Unknown provider: ${provider}`), { statusCode: 400, code: "UNKNOWN_PROVIDER" });
      }
      if (!key || key.length > 4_096) {
        throw Object.assign(new Error("Paste the key to add"), { statusCode: 400, code: "KEY_MISSING" });
      }
      const tried = await tryKey(provider, key);
      if (!tried.ok && tried.status !== 429) {
        const why = tried.status === 401 || tried.status === 403
          ? `${connections.providerName(provider)} refused this key (HTTP ${tried.status})`
          : `The key could not be checked: ${tried.error}`;
        throw Object.assign(new Error(why), { statusCode: 400, code: "KEY_REFUSED" });
      }
      let connection = connections.save({
        provider,
        method: "key",
        credential: { type: "api_key", key },
        label: typeof body.label === "string" ? body.label.trim().slice(0, 80) || null : null,
      });
      if (tried.status === 429) connection = connections.limited(connection);
      return json(response, 201, { connection });
    }

    if (method === "POST" && path === "/endpoints") {
      const body = await readJson(request);
      const key = String(body.key ?? "").trim().slice(0, 4_096);
      const endpoint = connections.addEndpoint({ name: body.name, baseUrl: body.baseUrl, api: body.api, model: body.model });
      const tried = await tryKey(endpoint.id, key);
      if (!tried.ok && tried.status !== 429) {
        connections.removeEndpoint(endpoint.id);
        throw Object.assign(
          new Error(`${endpoint.name} did not answer: ${tried.status ? `HTTP ${tried.status}, ` : ""}${tried.error}`),
          { statusCode: 400, code: "ENDPOINT_REFUSED" }
        );
      }
      let connection = connections.save({ provider: endpoint.id, method: "key", credential: { type: "api_key", key }, label: null });
      if (tried.status === 429) connection = connections.limited(connection);
      return json(response, 201, { connection: connections.list().find((one) => one.id === connection.id) ?? connection });
    }

    const one = /^\/connections\/([^/]+)$/.exec(path);
    if (one && method === "DELETE") {
      connections.remove(decodeURIComponent(one[1]));
      return json(response, 200, { removed: true });
    }
    if (one && (method === "PATCH" || method === "POST")) {
      const body = await readJson(request);
      return json(response, 200, {
        connection: connections.update(decodeURIComponent(one[1]), { active: body.active === true, label: body.label }),
      });
    }

    if (method === "POST" && path === "/signin") {
      const body = await readJson(request);
      return json(response, 201, signIns.start({
        provider: String(body.provider ?? ""),
        label: typeof body.label === "string" ? body.label.trim().slice(0, 80) || null : null,
      }));
    }
    const attempt = /^\/signin\/([^/]+)(\/code)?$/.exec(path);
    if (attempt && method === "GET" && !attempt[2]) {
      return json(response, 200, signIns.get(decodeURIComponent(attempt[1])));
    }
    if (attempt && method === "DELETE" && !attempt[2]) {
      return json(response, 200, signIns.cancel(decodeURIComponent(attempt[1])));
    }
    if (attempt && method === "POST" && attempt[2]) {
      return json(response, 200, signIns.answer(decodeURIComponent(attempt[1]), (await readJson(request)).code));
    }

    return false;
  };
}
