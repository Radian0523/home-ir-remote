// Durable Object "home"（design.md §5.1、§5.2、ADR-018）。
// ESP32 の device WebSocket を最大1本、Hibernation API で保持する。
// device WebSocket の受け入れと置換、即時操作（エアコン・照明）、一発予約（最大2件、ADR-024）と Alarm を持つ。
// 命令には id を付けて ESP32 の応答を待つ（ADR-025）。ESP32 の状態報告を記録し、再起動と OTA を指示する（ADR-027）。

import { DurableObject } from "cloudflare:workers";
import { encode, type Setting } from "./encoder";
import { encodeLight, type LightButton } from "./light";
import { parseFields } from "./fields";
import { log } from "./log";

export interface Env {
  HOME: DurableObjectNamespace<Home>;
  DEVICE_TOKEN: string;
  APP_TOKEN: string;
  /** ファームと manifest を置く静的アセット（ADR-027）。公開せず、Worker 経由でだけ読む */
  ASSETS: Fetcher;
}

const DEVICE_TAG = "device";
/** 予約の一覧（ADR-024） */
const SCHEDULES_KEY = "schedules";
/** 1件だけ持っていた頃（ADR-011）のキー。残っていれば一覧の1件として読む */
const LEGACY_SCHEDULE_KEY = "schedule";
/** 同時に持てる予約の数 */
export const MAX_SCHEDULES = 2;

/** ESP32 の応答を待つ時間（ADR-025）。赤外線の送信は1秒かからない */
export const ACK_TIMEOUT_MS = 3000;

/** device socket に付ける情報。複数残っているとき最新の接続を選ぶために使う */
interface DeviceAttachment {
  connectedAt: number; // ms
  /** hello を送ってきた接続だけ true。応答を返すファームである（ADR-025） */
  acks?: boolean;
}

/** デプロイ済みファームの情報（ADR-027）。fw は ESP32 が hello で名乗る値と同じ形式 */
interface FirmwareManifest {
  fw: string;
  sha256: string;
  size: number;
}

/** 命令を送った結果。ok: ESP32 が赤外線を出した / rejected: ESP32 が形式不正と答えた / timeout: 応答なし / offline: 送れる接続なし */
export type Delivery = "ok" | "rejected" | "timeout" | "offline";

export type DeliveryResult = { ok: true } | { ok: false; error: "device_offline" | "device_timeout" | "device_rejected" };

function toResult(d: Delivery): DeliveryResult {
  switch (d) {
    case "ok":
      return { ok: true };
    case "rejected":
      return { ok: false, error: "device_rejected" };
    case "timeout":
      return { ok: false, error: "device_timeout" };
    case "offline":
      return { ok: false, error: "device_offline" };
  }
}

/** 永続化する業務データ。予約1件分（§5.2）。最大 MAX_SCHEDULES 件を executeAt の早い順で持つ */
interface ScheduleRecord {
  id: string;
  executeAt: string; // UTC 正規形
  setting: Setting;
  payload: string; // 受付時に生成した36文字。後日のコード変更で予約内容が変わらないため
}

/** API が返す形。payload は返さない（§5.5） */
export interface ScheduleView {
  id: string;
  executeAt: string;
  setting: Setting;
}

export class Home extends DurableObject<Env> {
  /** 応答待ちの命令（id → 結果を受け取る関数）。待っている間は要求が進行中なので、メモリだけに置く */
  private pending = new Map<string, (r: "ok" | "rejected") => void>();

  /**
   * Worker から転送された、認証済みの WebSocket upgrade リクエストを受け入れる。
   * 新しい接続が来たら古い接続を閉じ、新しい接続だけを正とする。
   */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }

    for (const old of this.ctx.getWebSockets(DEVICE_TAG)) {
      try {
        old.close(1000, "replaced");
      } catch {
        // すでに閉じている場合は無視
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [DEVICE_TAG]);
    // Hibernation から戻っても残るよう、接続順を attachment に持たせる（送信先は最新を選ぶ）
    const attachment: DeviceAttachment = { connectedAt: Date.now() };
    server.serializeAttachment(attachment);
    log("device_connected");

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * ESP32 から届くのは4種類だけ（ADR-025、ADR-027）。それ以外は捨てる。
   *   `ok <id>` / `ng <id>`: 命令の結果
   *   `hello key=value ...`: 接続直後の状態報告。ここで更新が要るかも判断する
   *   `diag key=value ...`: 診断記録1件
   */
  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string" || message.length > 256) return;
    const ack = /^(ok|ng) ([0-9A-F]{4})$/.exec(message);
    if (ack) {
      this.pending.get(ack[2]!)?.(ack[1] === "ok" ? "ok" : "rejected");
      return;
    }
    if (message.startsWith("hello ")) {
      const fields = parseFields(message.slice(6));
      const att = (ws.deserializeAttachment() as DeviceAttachment | null) ?? { connectedAt: Date.now() };
      ws.serializeAttachment({ ...att, acks: true } satisfies DeviceAttachment);
      log("device_hello", fields);
      await this.offerUpdate(ws, fields);
      return;
    }
    if (message.startsWith("diag ")) {
      log("device_diag", parseFields(message.slice(5)));
    }
  }

  /** デプロイ済みのファーム情報。置かれていなければ null（更新しない） */
  private async manifest(): Promise<FirmwareManifest | null> {
    try {
      const res = await this.env.ASSETS.fetch("https://assets.invalid/manifest.json");
      if (!res.ok) return null;
      const m = (await res.json()) as Partial<FirmwareManifest>;
      if (typeof m.fw !== "string" || typeof m.sha256 !== "string" || typeof m.size !== "number") return null;
      if (!/^[0-9a-f]{16}$/.test(m.fw) || !/^[0-9a-f]{64}$/.test(m.sha256) || !Number.isInteger(m.size) || m.size <= 0) return null;
      return { fw: m.fw, sha256: m.sha256, size: m.size };
    } catch {
      return null;
    }
  }

  /**
   * ESP32 のファームがデプロイ済みのものと違えば更新を指示する（ADR-027）。
   * ESP32 が「これは起動に失敗して戻した」と報告したファーム（bad）は送らない。
   */
  private async offerUpdate(ws: WebSocket, hello: Record<string, string>): Promise<void> {
    const m = await this.manifest();
    if (!m || !hello.fw || hello.fw === m.fw) return;
    if (hello.bad === m.fw) {
      log("device_update_skipped", { fw: m.fw });
      return;
    }
    try {
      ws.send(`update ${m.sha256} ${m.size}`);
      log("device_update_sent", { from: hello.fw, to: m.fw });
    } catch {
      // 閉じかけていた。次の接続の hello でもう一度判断する
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, _reason: string, wasClean: boolean): Promise<void> {
    log("device_disconnected", { code, wasClean });
    try {
      ws.close(code, "closed");
    } catch {
      // 相手側が先に閉じた場合は無視
    }
  }

  override async webSocketError(_ws: WebSocket, _error: unknown): Promise<void> {
    log("device_disconnected", { error: true });
  }

  /**
   * 開いている device socket を新しい順に返す。
   * 置き換えで close した古い接続は、相手（ESP32）がすでに捨てていると close の応答が来ず、
   * 1006 で切れるまで（実測で約17分）getWebSockets() に残る。これを選ぶと send() が例外になり 503 を返してしまう
   * （2026-11-12 の障害）。そのため OPEN のものだけを、接続が新しい順に並べる。
   */
  private deviceSockets(): WebSocket[] {
    const connectedAt = (ws: WebSocket): number =>
      (ws.deserializeAttachment() as DeviceAttachment | null)?.connectedAt ?? 0;
    return this.ctx
      .getWebSockets(DEVICE_TAG)
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .sort((a, b) => connectedAt(b) - connectedAt(a));
  }

  /**
   * 36文字または8文字を device socket へ1回だけ送り、ESP32 の応答を待つ（§5.5、ADR-025）。
   * 最新の接続から順に試し、最初に send() できた1本で終える（同じ命令を2本へ送らない。再送もしない）。
   * 応答が ACK_TIMEOUT_MS 以内に来なければ、その接続は死んでいるとみなして閉じる。
   * hello を送ってこなかった接続（応答を返さない旧ファーム）へは従来の形式で送り、送れたら ok とする。
   * エアコンが受理したかは確認しない（ADR-012）。
   */
  private async deliver(payload: string): Promise<Delivery> {
    for (const ws of this.deviceSockets()) {
      const acks = (ws.deserializeAttachment() as DeviceAttachment | null)?.acks === true;
      if (!acks) {
        try {
          ws.send(payload);
          return "ok";
        } catch {
          continue; // 閉じかけていた。次に新しい接続を試す
        }
      }
      let id: string;
      do {
        id = Math.floor(Math.random() * 0x10000).toString(16).toUpperCase().padStart(4, "0");
      } while (this.pending.has(id));
      try {
        ws.send(`${id}:${payload}`);
      } catch {
        continue;
      }
      const result = await new Promise<"ok" | "rejected" | "timeout">((resolve) => {
        const timer = setTimeout(() => resolve("timeout"), ACK_TIMEOUT_MS);
        this.pending.set(id, (r) => {
          clearTimeout(timer);
          resolve(r);
        });
      });
      this.pending.delete(id);
      if (result === "timeout") {
        try {
          ws.close(1011, "ack timeout");
        } catch {
          // すでに閉じている場合は無視
        }
      }
      return result;
    }
    return "offline";
  }

  /** POST /device/restart（ADR-027）。応答は待たない（ESP32 はすぐ再起動する） */
  async restart(): Promise<{ ok: true } | { ok: false; error: "device_offline" }> {
    for (const ws of this.deviceSockets()) {
      try {
        ws.send("restart");
        log("device_restart_sent");
        return { ok: true };
      } catch {
        // 閉じかけていた。次に新しい接続を試す
      }
    }
    return { ok: false, error: "device_offline" };
  }

  // ---- 一発予約（§5.2、ADR-024）-----------------------------------------------

  /** 保存されている予約を早い順で返す。旧形式（1件）が残っていれば id を付けて含める */
  private async loadSchedules(): Promise<ScheduleRecord[]> {
    const map = await this.ctx.storage.get<ScheduleRecord[] | Omit<ScheduleRecord, "id">>([SCHEDULES_KEY, LEGACY_SCHEDULE_KEY]);
    const list = [...((map.get(SCHEDULES_KEY) as ScheduleRecord[] | undefined) ?? [])];
    const legacy = map.get(LEGACY_SCHEDULE_KEY) as Omit<ScheduleRecord, "id"> | undefined;
    if (legacy) list.push({ id: "legacy", ...legacy });
    return list.sort((a, b) => Date.parse(a.executeAt) - Date.parse(b.executeAt));
  }

  /**
   * 一覧を保存し、Alarm を一番早い予約に合わせる。旧形式のキーはここで消す。
   * トランザクションでまとめて書き、一覧と Alarm がずれた状態を残さない。
   */
  private async saveSchedules(list: ScheduleRecord[]): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      await txn.delete(LEGACY_SCHEDULE_KEY);
      if (list.length === 0) {
        await txn.delete(SCHEDULES_KEY);
        await txn.deleteAlarm();
      } else {
        await txn.put(SCHEDULES_KEY, list);
        await txn.setAlarm(Date.parse(list[0]!.executeAt));
      }
    });
  }

  private static view(rec: ScheduleRecord): ScheduleView {
    return { id: rec.id, executeAt: rec.executeAt, setting: rec.setting };
  }

  /** GET /schedule。予約を早い順に並べた配列（なければ空配列） */
  async getSchedules(): Promise<ScheduleView[]> {
    return (await this.loadSchedules()).map(Home.view);
  }

  /** POST /schedule。予約を1件足す。すでに MAX_SCHEDULES 件あれば足さずに full を返す */
  async addSchedule(setting: Setting, executeAt: string): Promise<{ ok: true; value: ScheduleView } | { ok: false; error: "schedule_full" }> {
    const list = await this.loadSchedules();
    if (list.length >= MAX_SCHEDULES) {
      log("schedule_full");
      return { ok: false, error: "schedule_full" };
    }
    const rec: ScheduleRecord = { id: crypto.randomUUID(), executeAt, setting, payload: encode(setting) };
    list.push(rec);
    list.sort((a, b) => Date.parse(a.executeAt) - Date.parse(b.executeAt));
    await this.saveSchedules(list);
    log("schedule_set", { executeAt });
    return { ok: true, value: Home.view(rec) };
  }

  /** DELETE /schedule/{id}。無い id でもエラーにしない（取り消し済みと区別しない） */
  async deleteSchedule(id: string): Promise<void> {
    const list = await this.loadSchedules();
    const rest = list.filter((r) => r.id !== id);
    if (rest.length === list.length) return;
    await this.saveSchedules(rest);
    log("schedule_deleted");
  }

  /** DELETE /schedule。予約をすべて消し、Alarm も消す */
  async deleteAllSchedules(): Promise<void> {
    await this.saveSchedules([]);
    log("schedule_deleted", { all: true });
  }

  /**
   * Alarm handler。順序は §5.2 に固定する。
   *   読む → 時刻が来たものがなければ Alarm を張り直して終了
   *   → 来たものを一覧から削除し、残りに Alarm を合わせて完了を待つ
   *   → 来たものを早い順に1回ずつ送って応答を待つ → 失敗は記録して正常終了（再送しない）
   * 削除までに失敗した場合はまだ送っていないので、例外をそのまま投げて Alarm の再試行に任せる。
   * 削除が完了した後は何があっても例外を投げない（再試行で二重送信しないため、ADR-005）。
   */
  override async alarm(): Promise<void> {
    const list = await this.loadSchedules();
    const now = Date.now();
    const due = list.filter((r) => Date.parse(r.executeAt) <= now);
    const rest = list.filter((r) => Date.parse(r.executeAt) > now);
    if (due.length === 0) {
      if (rest.length > 0) await this.saveSchedules(rest);
      return;
    }
    await this.saveSchedules(rest);

    for (const rec of due) {
      try {
        const d = await this.deliver(rec.payload);
        if (d === "ok") {
          log("schedule_fired_sent", { executeAt: rec.executeAt });
        } else if (d === "offline") {
          log("schedule_fired_offline", { executeAt: rec.executeAt });
        } else {
          log("schedule_fired_failed", { executeAt: rec.executeAt, result: d });
        }
      } catch (e) {
        log("server_error", { where: "alarm", message: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  /** POST /command（§5.5）。検証済みの設定を受け取り、encode して送る。RPC で Worker から呼ばれる */
  async command(setting: Setting): Promise<DeliveryResult> {
    const d = await this.deliver(encode(setting));
    log(d === "ok" ? "command_sent" : d === "offline" ? "command_offline" : "command_failed", d === "ok" || d === "offline" ? {} : { result: d });
    return toResult(d);
  }

  /** POST /light（§5.5、ADR-022）。検証済みのボタンを8文字へ変換して送る */
  async light(button: LightButton): Promise<DeliveryResult> {
    const d = await this.deliver(encodeLight(button));
    log(d === "ok" ? "light_sent" : d === "offline" ? "light_offline" : "light_failed", d === "ok" || d === "offline" ? { button } : { button, result: d });
    return toResult(d);
  }
}
