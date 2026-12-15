// hello / diag の key=value 解析（ADR-027）
import { describe, expect, it } from "vitest";
import { parseFields } from "../../src/fields";

describe("parseFields", () => {
  it("key=value を取り出す", () => {
    expect(parseFields("fw=0123456789abcdef reset=1 rssi=-55")).toEqual({ fw: "0123456789abcdef", reset: "1", rssi: "-55" });
  });
  it("想定外の文字を含む項目と、多すぎる項目は捨てる", () => {
    expect(parseFields('fw=a"b up=3 KEY=1 x= =y note={"a":1}')).toEqual({ up: "3" });
    const many = Array.from({ length: 30 }, (_, i) => `k${"abcdefghijklmnopqrstuvwxyzabcd"[i]}=1`).join(" ");
    expect(Object.keys(parseFields(many)).length).toBeLessThanOrEqual(16);
  });
});
