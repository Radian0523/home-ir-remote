// 運用ログ（design.md §5.6）。各行を JSON にし、time と event だけを必須にする。
// Bearer token、36文字・8文字 payload、エアコン設定は絶対に渡さない。

export type LogEvent =
  | "device_connected"
  | "device_disconnected"
  | "device_hello"
  | "device_diag"
  | "device_restart_sent"
  | "device_update_sent"
  | "device_update_skipped"
  | "command_failed"
  | "light_failed"
  | "schedule_fired_failed"
  | "command_sent"
  | "command_offline"
  | "light_sent"
  | "light_offline"
  | "schedule_set"
  | "schedule_full"
  | "schedule_deleted"
  | "schedule_fired_sent"
  | "schedule_fired_offline"
  | "server_error";

export function log(event: LogEvent, extra: Record<string, string | number | boolean> = {}): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...extra }));
}
