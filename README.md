# home-ir-remote（おうちリモコン）

iPhone から三菱電機エアコンと天井照明を操作する個人プロジェクト。
iPhone → Cloudflare Worker / Durable Object → WebSocket (TLS) → ESP32 → 赤外線 → エアコン。

![IR driver circuit](docs/circuit/ir_driver.png)

## 何ができるか

- iPhone アプリから電源・モード・温度・風量・風向を設定して即時送信
- 「この時刻にこの設定で」の一発予約を 2 件まで（Durable Object の Alarm で発火。ADR-024）
- 照明（オーデリック）を全灯・ECO・常夜灯・消灯の 4 ボタンで操作（ADR-022）
- アプリを開かずに操作: ショートカット、Siri、Spotlight、アクションボタン、ホーム / ロック画面のウィジェット、コントロールセンター（App Intents。ADR-023）
- ESP32 は常時 WebSocket 接続。Wi-Fi が生きたまま切れた時は約 3 秒でつなぎ直し、それ以外は 30 秒周期で再接続する。10 分戻れなければ自動で再起動（ADR-017, 021, 026）
- ESP32 は赤外線を送ったら応答を返し、アプリの「送信しました」は ESP32 が実際に送ったことを示す（ADR-025）
- ESP32 の状態と診断記録を Cloudflare のログで読める。遠隔で再起動でき、ファームは `wrangler deploy` だけで更新される（OTA、失敗時は自動で前のファームへ戻る。ADR-027）
- 外出先からも同じ操作（LAN 直通経路は作らず、クラウド経由のみ。ADR-002）

## 構成

```
 iPhone (SwiftUI)
    │  HTTPS + Bearer(APP_TOKEN)
    ▼
 Cloudflare Worker ── 認証・API (/command, /light, /schedule)
    │  RPC
    ▼
 Durable Object "home" ── エアコンの 18 バイト / 照明の NEC コードを生成、予約 2 件まで保持、Alarm、ファーム配布
    │  WebSocket over TLS (Hibernation)、Bearer(DEVICE_TOKEN)
    ▼
 ESP32-WROOM-32 ── 36 文字（エアコン）/ 8 文字（照明）の HEX を受けて IRremoteESP8266 で送信し、結果を返す
    │  GPIO4 → S8050 → IR LED ×3 (940nm)
    ▼
 三菱電機 エアコン (MITSUBISHI_AC, 144 bit) / オーデリック 照明 (NEC, 32 bit)
```

設計の要点は「ESP32 を最小にし、判断はすべてクラウドに置く」（ADR-001, 008）。
機器プロトコルは、Durable Object → ESP32 に `<id>:<HEX>`（HEX は 36 文字のエアコンか 8 文字の照明）を 1 フレーム送り、ESP32 が赤外線を送ったあと `ok <id>` を返すだけ（ADR-010, 022, 025）。応答がなければ失敗として返し、再送はしない（ADR-005）。

## ボタンから赤外線送信までの流れ

「つける」を押した場合の例。左が命令の行き、右が結果の帰り。

![ボタンから赤外線送信までの流れ](docs/send-flow.svg)

照明も同じ道を通る（送り先が `/light`、HEX が 8 文字になる）。予約は Durable Object に保存され、指定の時刻に Alarm から ESP32 へ送られる。

## 技術スタック

| 層 | 主な技術 |
|---|---|
| iOS | SwiftUI, App Intents, WidgetKit（ウィジェット・コントロール）, Keychain（トークン保管・拡張との共有）, XCTest, xcodegen |
| クラウド | Cloudflare Workers, Durable Objects (SQLite, WebSocket Hibernation, Alarm), TypeScript, wrangler, vitest + `@cloudflare/vitest-pool-workers` |
| ファーム | arduino-esp32 3.3.11, IRremoteESP8266, arduinoWebSockets, Mozilla CA bundle (`gen_crt_bundle.py`) |
| ハード | ESP32-WROOM-32, S8050 + 100Ω ×3 で IR LED 駆動（約 36 mA/個）, 回路図は CircuiTikZ |
| ドキュメント | 設計書, ADR ×27, レビュー記録, 試験記録, 振り返り |

テスト: Cloudflare 73 件（純粋関数 + workerd 上の統合）, iOS 34 件, ファームは host 側で `ir_frame.h` の単体テスト。

## リポジトリ構成

| 場所 | 内容 |
|---|---|
| [`cloudflare/`](cloudflare/) | Worker と Durable Object。`encoder.ts` が三菱フレーム生成の中心 |
| [`firmware/aircon_bridge/`](firmware/aircon_bridge/) | 本番ファーム（状態機械、TLS、Task WDT） |
| [`firmware/ir_serial_test/`](firmware/ir_serial_test/) | Wi-Fi なしでシリアルから赤外線を出す試験スケッチ |
| [`ios/AirconRemote/`](ios/AirconRemote/) | SwiftUI アプリ（設定・操作・予約）とウィジェット拡張、ショートカット |
| [`tools/`](tools/) | 赤外線の採取・解析、照明の送信試験、回路電圧の測定、Wi-Fi スキャン用スケッチ |
| [`docs/`](docs/) | 下記 |

## ドキュメント

| 文書 | 内容 |
|---|---|
| [docs/design.md](docs/design.md) | 現行仕様（API、機器プロトコル、フレーム規則、ログ、障害判断表） |
| [docs/adr.md](docs/adr.md) | 設計判断 ADR-001〜023。なぜその構成にしたか |
| [docs/review-2026-09-13.md](docs/review-2026-09-13.md) | 実装前の設計レビュー 2 往復（17 件） |
| [docs/implementation-plan.md](docs/implementation-plan.md) | 8 段階の実装計画と通過条件、進行表 |
| [docs/ir-captures.md](docs/ir-captures.md) | 実機リモコンの赤外線採取と規則の導出 |
| [docs/test-log.md](docs/test-log.md) | 各段階の試験記録とつまずき一覧 |
| [docs/dev-retrospective.md](docs/dev-retrospective.md) | 開発の振り返り。つまずき・原因・解決 |
| [docs/stage5-procedure.md](docs/stage5-procedure.md) | 障害系試験の手順（診断用） |
| [docs/circuit/](docs/circuit/) | 赤外線送信回路図（`.tex` / `.pdf` / `.png`） |
| [docs/circuit/calculation.md](docs/circuit/calculation.md) | 赤外線送信回路の計算（LED 電流、飽和条件、消費電力、電源、実測との比較） |

## 自分で動かす

各ディレクトリの README を参照。おおまかには

1. `cloudflare/`: `npm install` → `npx wrangler secret put DEVICE_TOKEN` / `APP_TOKEN` → `npm run deploy`
2. `firmware/aircon_bridge/`: `secrets.example.h` を `secrets.h` にコピーして SSID・パスワード・ホスト・トークンを記入（2.4GHz のみ）→ Arduino IDE で書き込み
3. `ios/AirconRemote/`: `xcodegen generate` → Xcode で実行 → 設定画面に Worker の URL と APP_TOKEN を入力

`secrets.h` と Worker のシークレットはご自身の環境に合わせてください。