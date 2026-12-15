// ir_frame.h — 機器向けテキストを赤外線データへ変換する（design.md §4.3）
//   36文字 → エアコンの18バイト / 8文字 → 照明の NEC 32bit（ADR-022）
//   "<id>:<HEX>" の id の切り出し（ADR-025）
//
// 本番ファーム aircon_bridge でも同じ内容を使う。Arduino IDE はスケッチ外の
// ヘッダを参照できないため、段階3で aircon_bridge/ へコピーし、両方を同一に保つ。
// 変更するときは必ず両方を更新すること。
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace ir_frame {

constexpr size_t kTextLength = 36;
constexpr size_t kStateLength = 18;
constexpr size_t kLightTextLength = 8;

// '0'〜'9'、'A'〜'F' だけを受理する。小文字は不正入力（§4.3）。
inline bool hexValue(char c, uint8_t &out) {
  if (c >= '0' && c <= '9') { out = static_cast<uint8_t>(c - '0'); return true; }
  if (c >= 'A' && c <= 'F') { out = static_cast<uint8_t>(c - 'A' + 10); return true; }
  return false;
}

// text[0..len) を検査し、正しい36文字なら state[18] に書き込んで true を返す。
// 長さ違い、小文字、空白、改行、その他の文字はすべて false（送信しない）。
// state は失敗時に部分的に書き換わることがあるので、成功時だけ使うこと。
inline bool parse(const char *text, size_t len, uint8_t state[kStateLength]) {
  if (text == nullptr || len != kTextLength) return false;
  for (size_t i = 0; i < kStateLength; i++) {
    uint8_t hi, lo;
    if (!hexValue(text[2 * i], hi) || !hexValue(text[2 * i + 1], lo)) return false;
    state[i] = static_cast<uint8_t>((hi << 4) | lo);
  }
  return true;
}

// text[0..len) が正しい8文字なら NEC の32bit値を code に書き込んで true を返す（ADR-022）。
// 文字の規則は36文字と同じ。どのボタンかの判断はクラウドが持ち、ここでは値を検査しない。
inline bool parseLight(const char *text, size_t len, uint32_t &code) {
  if (text == nullptr || len != kLightTextLength) return false;
  uint32_t v = 0;
  for (size_t i = 0; i < kLightTextLength; i++) {
    uint8_t d;
    if (!hexValue(text[i], d)) return false;
    v = (v << 4) | d;
  }
  code = v;
  return true;
}

// "<id>:<HEX>" から id を切り出す（ADR-025）。先頭4文字が大文字16進で5文字目が ':' なら true を返し、
// id（終端 NUL 付き）と、':' の後ろの位置・長さを返す。HEX 部分の検査は parse / parseLight が行う。
constexpr size_t kIdLength = 4;

inline bool splitId(const char *text, size_t len, char id[kIdLength + 1], const char *&body, size_t &bodyLen) {
  if (text == nullptr || len <= kIdLength || text[kIdLength] != ':') return false;
  for (size_t i = 0; i < kIdLength; i++) {
    uint8_t d;
    if (!hexValue(text[i], d)) return false;
    id[i] = text[i];
  }
  id[kIdLength] = '\0';
  body = text + kIdLength + 1;
  bodyLen = len - kIdLength - 1;
  return true;
}

}  // namespace ir_frame
