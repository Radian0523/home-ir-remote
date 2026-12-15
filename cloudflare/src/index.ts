// Worker 入口（design.md §5.5）。認証境界とルーティングだけを持つ。
// 入口（§5.5）: GET /device/ws、GET /device/firmware、POST /device/restart、
//               POST /command、POST /light、GET/POST/DELETE /schedule、DELETE /schedule/{id}

import { bearerMatches } from "./auth";
import { Home, type DeliveryResult, type Env } from "./home";
import { log } from "./log";
import { validateExecuteAt, validateLight, validateSetting } from "./validate";

export { Home };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** 命令の結果を HTTP へ写す（§5.5、ADR-025）。202 は「ESP32 が赤外線を出した」 */
function deliveryResponse(result: DeliveryResult): Response {
  if (result.ok) return json(202, { ok: true });
  const status = result.error === "device_offline" ? 503 : result.error === "device_timeout" ? 504 : 500;
  return json(status, { error: result.error });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/device/ws") {
        if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
        if (!(await bearerMatches(request.headers.get("Authorization"), env.DEVICE_TOKEN))) {
          return json(401, { error: "unauthorized" });
        }
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return json(426, { error: "upgrade_required" });
        }
        const stub = env.HOME.get(env.HOME.idFromName("home"));
        return stub.fetch(request);
      }
      if (url.pathname === "/device/firmware") {
        // ADR-027: ESP32 だけが取得できる。ファームには Wi-Fi パスワードと DEVICE_TOKEN が入っている
        if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
        if (!(await bearerMatches(request.headers.get("Authorization"), env.DEVICE_TOKEN))) {
          return json(401, { error: "unauthorized" });
        }
        const asset = await env.ASSETS.fetch("https://assets.invalid/firmware.bin");
        if (!asset.ok) return json(404, { error: "not_found" });
        // 全体を読んでから返す（Content-Length を付けるため。ESP32 は chunked を解釈しない）
        const body = await asset.arrayBuffer();
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/octet-stream", "content-length": String(body.byteLength), "cache-control": "no-store" },
        });
      }
      if (url.pathname === "/device/restart") {
        if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
        if (!(await bearerMatches(request.headers.get("Authorization"), env.APP_TOKEN))) {
          return json(401, { error: "unauthorized" });
        }
        const stub = env.HOME.get(env.HOME.idFromName("home"));
        const result = await stub.restart();
        return result.ok ? json(202, { ok: true }) : json(503, { error: result.error });
      }
      if (url.pathname === "/command") {
        if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
        if (!(await bearerMatches(request.headers.get("Authorization"), env.APP_TOKEN))) {
          return json(401, { error: "unauthorized" });
        }
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return json(400, { error: "bad_request" });
        }
        const v = validateSetting(body);
        if (!v.ok) return json(400, { error: "bad_request" });
        const stub = env.HOME.get(env.HOME.idFromName("home"));
        const result = await stub.command(v.value);
        return deliveryResponse(result);
      }
      if (url.pathname === "/light") {
        if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
        if (!(await bearerMatches(request.headers.get("Authorization"), env.APP_TOKEN))) {
          return json(401, { error: "unauthorized" });
        }
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return json(400, { error: "bad_request" });
        }
        const v = validateLight(body);
        if (!v.ok) return json(400, { error: "bad_request" });
        const stub = env.HOME.get(env.HOME.idFromName("home"));
        const result = await stub.light(v.value);
        return deliveryResponse(result);
      }
      if (url.pathname === "/schedule" || url.pathname.startsWith("/schedule/")) {
        if (!(await bearerMatches(request.headers.get("Authorization"), env.APP_TOKEN))) {
          return json(401, { error: "unauthorized" });
        }
        const stub = env.HOME.get(env.HOME.idFromName("home"));
        // DELETE /schedule/{id}: 1件だけ取り消す
        if (url.pathname !== "/schedule") {
          const id = decodeURIComponent(url.pathname.slice("/schedule/".length));
          if (!id || id.includes("/")) return json(404, { error: "not_found" });
          if (request.method !== "DELETE") return json(405, { error: "method_not_allowed" });
          await stub.deleteSchedule(id);
          return json(200, { ok: true });
        }
        switch (request.method) {
          case "GET":
            return json(200, await stub.getSchedules());
          case "DELETE":
            await stub.deleteAllSchedules();
            return json(200, { ok: true });
          case "POST": {
            let body: unknown;
            try {
              body = await request.json();
            } catch {
              return json(400, { error: "bad_request" });
            }
            if (typeof body !== "object" || body === null) return json(400, { error: "bad_request" });
            const { executeAt, setting } = body as { executeAt?: unknown; setting?: unknown };
            const t = validateExecuteAt(executeAt, new Date());
            if (!t.ok) return json(400, { error: "bad_request" });
            const v = validateSetting(setting);
            if (!v.ok) return json(400, { error: "bad_request" });
            const result = await stub.addSchedule(v.value, t.value.executeAt);
            return result.ok ? json(200, result.value) : json(409, { error: result.error });
          }
          default:
            return json(405, { error: "method_not_allowed" });
        }
      }
      return json(404, { error: "not_found" });
    } catch (e) {
      log("server_error", { message: e instanceof Error ? e.message : String(e) });
      return json(500, { error: "server_error" });
    }
  },
} satisfies ExportedHandler<Env>;
