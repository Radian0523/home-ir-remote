// ESP32 の状態報告（hello / diag）の解析（design.md §5.6、ADR-027）

/** `hello` / `diag` の `key=value` を取り出す。想定外の文字を含む項目は捨てる（ログへ任意の文字列を流さない） */
export function parseFields(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const token of text.split(" ").slice(0, 16)) {
    const m = /^([a-z_]{1,16})=([A-Za-z0-9_.-]{1,64})$/.exec(token);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}
