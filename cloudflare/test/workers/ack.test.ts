// 応答つきの機器プロトコル（ADR-025）と、状態報告・再起動・OTA の指示（ADR-027）の統合テスト。
// 既存の command / light / schedule のテストは hello を送らない旧ファームの経路を確かめている。
import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

const WS_URL = "https://example.com/device/ws";
const good = { power: true, mode: "cool", temp: 26, fan: "auto", vane: "middle" };
const PAYLOAD = "23CB26010020180A365800000000001000F5";
// test/fixtures/firmware-assets/manifest.json の fw
const DEPLOYED_FW = "aaaaaaaaaaaaaaaa";

const app = { "content-type": "application/json", Authorization: `Bearer ${env.APP_TOKEN}` };
const post = (path: string, body?: unknown): Promise<Response> =>
  SELF.fetch(`https://example.com${path}`, { method: "POST", headers: app, body: body === undefined ? undefined : JSON.stringify(body) });

interface Device {
  ws: WebSocket;
  received: string[];
}

const open: WebSocket[] = [];

/** ESP32 の代役。hello を送り、命令には reply で決めた応答を返す（none は応答しない＝死んだ接続） */
async function connectDevice(reply: "ok" | "ng" | "none", hello = `hello fw=${DEPLOYED_FW} reset=1 up=3 heap=180000 rssi=-55`): Promise<Device> {
  const res = await SELF.fetch(WS_URL, { headers: { Upgrade: "websocket", Authorization: `Bearer ${env.DEVICE_TOKEN}` } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  open.push(ws);
  const received: string[] = [];
  ws.addEventListener("message", (ev) => {
    const text = String(ev.data);
    received.push(text);
    const m = /^([0-9A-F]{4}):/.exec(text);
    if (m && reply !== "none") ws.send(`${reply} ${m[1]}`);
  });
  ws.send(hello);
  // hello が DO へ届くのを待つ
  await new Promise((r) => setTimeout(r, 50));
  return { ws, received };
}

afterEach(async () => {
  for (const ws of open.splice(0)) {
    try {
      ws.close(1000, "test done");
    } catch {
      // すでに閉じている
    }
  }
  await new Promise((r) => setTimeout(r, 50));
});

describe("応答つきの命令（ADR-025）", () => {
  it("ESP32 が ok を返せば 202。命令は <id>:<HEX> で届く", async () => {
    const dev = await connectDevice("ok");
    const res = await post("/command", good);
    expect(res.status).toBe(202);
    expect(dev.received).toHaveLength(1);
    expect(dev.received[0]).toMatch(new RegExp(`^[0-9A-F]{4}:${PAYLOAD}$`));

    const light = await post("/light", { button: "mame" });
    expect(light.status).toBe(202);
    expect(dev.received[1]).toMatch(/^[0-9A-F]{4}:01A354AB$/);
  });

  it("ESP32 が ng を返せば 500 device_rejected", async () => {
    await connectDevice("ng");
    const res = await post("/command", good);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "device_rejected" });
  });

  it("応答がなければ 504 device_timeout。再送せず、その接続は閉じられ、次は 503", async () => {
    const dev = await connectDevice("none");
    const closed = new Promise<CloseEvent>((resolve) => dev.ws.addEventListener("close", resolve));
    const res = await post("/command", good);
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ error: "device_timeout" });
    expect(dev.received).toHaveLength(1);
    expect((await closed).code).toBe(1011);

    const next = await post("/command", good);
    expect(next.status).toBe(503);
    expect(dev.received).toHaveLength(1);
  });

  it("応答しない古い接続が残っていても、新しい接続へ送って 202", async () => {
    const stale = await connectDevice("none");
    // ESP32 が再接続した。古い接続は replaced で閉じられる
    const fresh = await connectDevice("ok");
    const res = await post("/command", good);
    expect(res.status).toBe(202);
    expect(stale.received).toHaveLength(0);
    expect(fresh.received).toHaveLength(1);
  });

  it("別の id や形式外の応答では成功にならない", async () => {
    const dev = await connectDevice("none");
    dev.ws.addEventListener("message", () => {
      dev.ws.send("ok ZZZZ");
      dev.ws.send("ok 0000 extra");
      dev.ws.send("OK");
    });
    const res = await post("/command", good);
    expect(res.status).toBe(504);
  });

  it("予約の発火も応答を待ち、応答がなくても例外にせず再送しない", async () => {
    const stub = env.HOME.get(env.HOME.idFromName("home"));
    const dev = await connectDevice("none");
    const executeAt = new Date(Date.now() + 600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    expect((await post("/schedule", { executeAt, setting: good })).status).toBe(200);
    await runInDurableObject(stub, async (_i, state) => {
      const list = (await state.storage.get<{ executeAt: string }[]>("schedules"))!;
      list[0]!.executeAt = new Date(Date.now() - 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      await state.storage.put("schedules", list);
    });
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    expect(dev.received).toHaveLength(1);
    const list = await SELF.fetch("https://example.com/schedule", { headers: app });
    expect(await list.json()).toEqual([]);
  });
});

describe("遠隔再起動（ADR-027）", () => {
  it("APP_TOKEN が必要で、接続中なら restart が届く。未接続は 503", async () => {
    expect((await SELF.fetch("https://example.com/device/restart", { method: "POST" })).status).toBe(401);
    expect((await SELF.fetch("https://example.com/device/restart", { headers: app })).status).toBe(405);
    expect((await post("/device/restart")).status).toBe(503);

    const dev = await connectDevice("ok");
    expect((await post("/device/restart")).status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    expect(dev.received).toEqual(["restart"]);
  });
});

describe("OTA（ADR-027）", () => {
  it("ファームがデプロイ済みと同じなら何も送らない", async () => {
    const dev = await connectDevice("ok");
    expect(dev.received).toEqual([]);
  });

  it("ファームが違えば update <sha256> <size> を送る", async () => {
    const dev = await connectDevice("ok", "hello fw=0123456789abcdef reset=1 up=3 heap=180000 rssi=-55");
    expect(dev.received).toHaveLength(1);
    expect(dev.received[0]).toMatch(/^update [0-9a-f]{64} 13$/);
  });

  it("ESP32 が起動に失敗して戻したファームは送らない", async () => {
    const dev = await connectDevice("ok", `hello fw=0123456789abcdef reset=3 up=3 heap=180000 rssi=-55 bad=${DEPLOYED_FW}`);
    expect(dev.received).toEqual([]);
  });

  it("GET /device/firmware は DEVICE_TOKEN でだけ取得でき、update の sha256 と一致する", async () => {
    const url = "https://example.com/device/firmware";
    expect((await SELF.fetch(url)).status).toBe(401);
    expect((await SELF.fetch(url, { headers: { Authorization: `Bearer ${env.APP_TOKEN}` } })).status).toBe(401);
    // 静的アセットとして直接は取れない
    expect((await SELF.fetch("https://example.com/firmware.bin")).status).toBe(404);
    expect((await SELF.fetch("https://example.com/manifest.json")).status).toBe(404);

    const res = await SELF.fetch(url, { headers: { Authorization: `Bearer ${env.DEVICE_TOKEN}` } });
    expect(res.status).toBe(200);
    const body = await res.arrayBuffer();
    expect(body.byteLength).toBe(13);
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", body))].map((b) => b.toString(16).padStart(2, "0")).join("");

    const dev = await connectDevice("ok", "hello fw=0123456789abcdef reset=1 up=3 heap=180000 rssi=-55");
    expect(dev.received[0]).toBe(`update ${digest} 13`);
  });
});
