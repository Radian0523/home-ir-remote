# エアコン遠隔操作 — 設計

状態: 運用中（2026-09-18 設置完了）  
基準日: 2026-09-13  
原本: [Notionエクスポート](./notion-design-export.md)  
設計判断: [ADR](./adr.md)

この文書は、実装が従う現在の仕様だけを記載する。判断理由や不採用案はADRに分離する。

## 1. 目的とスコープ

### 実装するもの

- iPhoneからエアコンを即時操作する
- 外出先から操作する
- 電源、モード、温度、風量、風向を指定する
- 一発予約を最大2件まで設定・確認・取消する（ADR-024）
- 照明（オーデリック NRL-3321 のリモコンで動く天井照明）を全灯・ECO・常夜灯・消灯の4ボタンで即時操作する（ADR-022）
- ショートカット、Siri、Spotlight、アクションボタン、ウィジェット、コントロールセンターから同じ操作を呼ぶ（ADR-023）
- ESP32の状態をCloudflareのログで読み、遠隔で再起動・ファーム更新する（ADR-027）

### 実装しないもの

- 通知、Live Activity、Apple Watch アプリ（Watch からはショートカット経由で操作する）
- LAN直通経路、ポート開放、VPN
- 繰り返し予約
- エアコンが命令を受理したことの検出
- 命令の自動再送（ADR-005）
- Wi-Fi再設定画面やAPフォールバック
- 照明の予約、調光、状態表示

## 2. 制約

- 家に常設する機器はESP32だけとする
- エアコンの赤外線通信は片方向で、エアコンは状態を返さない
- 赤外線を送信できるのはESP32だけとする
- ファームウェア変更時はUSBでESP32を書き換える
- 設置後もESP32のUSBポートへ手が届くようにする

## 3. 全体構成

```text
iPhone（SwiftUI）
   │ HTTPS
   ▼
Cloudflare Worker（認証・API）
   │
   ▼
Durable Object "home"（1個）
   ├ 18バイトの赤外線データを生成
   ├ 一発予約を1件保持
   └ ESP32のWebSocketを1本保持
   │ WebSocket over TLS
   │ 36文字の大文字16進テキスト
   ▼
ESP32
   │ GPIO4から赤外線送信
   ▼
三菱電機エアコン
```

家庭のルーターには受信用ポートを開けない。ESP32からCloudflareへ外向きの接続を張る。

### 責務

| 要素 | 持つもの | 持たないもの |
|---|---|---|
| ESP32 | 接続維持、入力検証、赤外線送信、TLS検証用の概算UTC | エアコン状態、予約、設定の意味 |
| Durable Object | WebSocket、エンコード、一発予約、時刻 | エアコンの現在状態 |
| Worker | 認証境界、外部API | エアコン状態 |
| iOSアプリ | UI、設定値の正本 | 赤外線形式 |

## 4. ESP32

### 4.1 動作

```text
BOOT
  → gpio_set_level(GPIO4, 0) で出力レジスタをLOWにしてからOUTPUT化
  → enableCore1WDT() と core 1 の idle hook 登録
  → WiFi.persistent(false)
  → CONNECTING（Wi-Fi → 必要時だけNTP → WebSocket）
  → ONLINE（状態を報告。命令を受信したら同期的に赤外線送信し、結果を返す）

ONLINEで切断し、Wi-Fiは接続中（ADR-026）
  → WebSocketだけ後始末し、直ちに1回だけ接続を試す
  → 成功ならONLINE、失敗なら下へ

接続失敗 / 上の1回が失敗 / Wi-Fi切断
  → TEARDOWN
  → Wi-Fi OFF
  → 30秒待機
  → CONNECTING

ONLINEへ10分戻れない / loop()が5分進まない
  → 診断記録をNVSへ残す
  → 再起動（ADR-021）
```

ESP32の責務は次の4つだけとする。

1. Wi-Fiへ接続する
2. CloudflareとのWebSocket over TLS接続を維持する
3. 正しい36文字（エアコン）または8文字（照明）を赤外線で送信し、結果を返す（ADR-025）
4. 接続のたびに自分の状態を報告し、指示されたら再起動・ファーム更新をする（ADR-027）

### 4.2 持たない機能

- アプリ独自のNVS永続データ（§4.10の診断記録だけは例外。業務データは置かない）
- JSONパーサー
- エラーコード（応答は`ok` / `ng`の2種類だけ。§4.3）
- アプリケーションキュー、再送、busyフラグ
- 独自FreeRTOSタスク、タスク間キュー（loop()停止の見張りにesp_timerを1つだけ使う。ADR-021）
- タイマー、タイムゾーン、繰り返し規則
- HTTPサーバー、mDNS（HTTPクライアントはファーム取得にだけ使う。§4.11）
- 更新するかどうかの判断、URLの指定、版の比較（Cloudflareが決める。§4.11）

Wi-Fi資格情報、Cloudflare接続先、DEVICE_TOKEN、CA bundleはファームウェア定数とする。`WiFi.mode()`または`WiFi.begin()`を初めて呼ぶ前に`WiFi.persistent(false)`を1回呼び、Wi-Fiドライバによる資格情報のNVS保存を無効にする。

### 4.3 機器向けメッセージ

アプリケーションメッセージはWebSocketのテキストフレームだけとする。

CloudflareからESP32へ（ADR-010、ADR-022、ADR-025、ADR-027）:

```text
0A1F:23CB260100201008325800000000001000E7   エアコン（id 4文字 + ':' + 36文字）
0A1F:01A359A6                               照明（id 4文字 + ':' + 8文字）
restart                                     再起動
update <sha256 64文字> <size>               ファーム更新（§4.11）
```

| 規則 | エアコン | 照明 |
|---|---|---|
| 本体の長さ | 36文字ちょうど（18バイト） | 8文字ちょうど（32bit） |
| 文字 | ASCII `0`〜`9`、`A`〜`F`のみ（`id`も同じ） | 同じ |
| 赤外線方式 | `MITSUBISHI_AC`固定 | `NEC` 32bit固定 |
| 応答 | 送信後に`ok <id>` | 同じ |
| 本体が不正 | 赤外線送信せず`ng <id>` | 同じ |

小文字、空白、改行、上記以外の長さ、binary frameは不正入力とする。36文字は固定長`uint8_t state[18]`へ変換し、`IRsend::send(MITSUBISHI_AC, state, 18)`を呼ぶ。8文字は`uint32_t`へ変換し、`IRsend::sendNEC(code, 32)`を呼ぶ。8文字がどのボタンかをESP32は判断しない。

`id`のない36文字・8文字（旧形式）も受け付けて送信するが、応答は返さない。Cloudflareは`hello`を送ってこない接続（応答を返さない旧ファーム）にだけ旧形式を使う。どの形式にも当たらないフレームは黙って捨てる。

ESP32からCloudflareへ:

```text
ok 0A1F                                                  赤外線を送った
ng 0A1F                                                  本体が不正で送らなかった
hello fw=<16桁> reset=<数値> up=<秒> heap=<バイト> rssi=<dBm> [bad=<16桁>]   接続直後に1回
diag epoch=<UTC秒> up=<秒> ev=<種類> rssi=.. a=.. b=.. c=.. d=.. e=..        未送信の診断記録（§4.10）を1件ずつ
```

`fw`は動いているファームの識別子で、イメージ末尾に付くSHA-256の先頭16桁である。`bad`は、OTAで入れたが起動に失敗して戻されたファームがある時だけ付ける。秘密情報とpayloadは送らない。

WebSocketプロトコルのpongはライブラリへ任せる。これはアプリケーションメッセージには数えない。

### 4.4 赤外線送信

- Arduinoの通常の`loop()`から呼ばれたWebSocket受信コールバック内で同期送信する
- 送信中は約0.5秒`webSocket.loop()`が進まないことを許容する
- 独自タスクや独自キューへ渡さない
- 複数フレームは1フレームの処理完了後に次を処理する
- 割り込みを禁止しない
- 歪みや未達を検知せず、命令を自動再送しない
- 起動時にTask WDTを次の3点セットで有効にする。どれか1つ欠けると5秒で再起動する
  1. `enableCore1WDT()` でIDLE1を監視対象に追加する
  2. `esp_register_freertos_idle_hook_for_cpu(hook, 1)` で、IDLE1が走るたびに`esp_task_wdt_reset()`を呼ぶhookを登録する
  3. `loop()`の末尾で`delay(1)`を呼び、IDLE1へCPUを譲る

core 3.3.11は`CONFIG_ESP_TASK_WDT_PANIC=y`、timeout 5秒、`CONFIG_ESP_TASK_WDT_CHECK_IDLE_TASK_CPU1`無効である。このため`enableCore1WDT()`はIDLE1を監視対象に追加するだけで、ESP-IDFが本来IDLEタスクへ仕込むidle hookを登録しない。hookがないとIDLE1は永久にリセットできない。またArduinoの`loopTask`は`loop()`を休みなく呼び続けるため、`loop()`が譲らないとIDLE1自体が走れない。赤外線送信の約0.5秒とTLS handshakeのソケット待ちはこの5秒に収まる。

core 3.xの`digitalWrite()`は`pinMode()`より前に呼ぶと周辺管理に未登録のため何もしない。起動時の出力ラッチ初期化にはIDFの`gpio_set_level()`を使う。

赤外線送信中にWebSocketが切れた場合は送信を完了し、その後TEARDOWNへ進む。

### 4.5 ネットワーク

接続順序とアプリ側の期限は次のとおり。

1. Wi-Fi接続: 15秒
2. システム時刻が2024-01-01 UTC未満の場合だけNTP同期: 10秒
3. WebSocket over TLS接続: 15秒

NTPサーバーは次の3つを使う。

- `time.cloudflare.com`
- `time.google.com`
- `pool.ntp.org`

arduino-esp32 3.3.11のTLS handshakeは同期処理で、内部呼び出しが既定120秒まで停止しうる。この間は上記15秒を強制できないため、実機で停止時間を測る。

ONLINEでWebSocketが切れた時（closeまたはheartbeat不応答）にWi-Fiが接続中なら、`webSocket.disconnect()`のあと直ちに1回だけWebSocket接続を試す（ADR-026）。Cloudflare側からの切断はWi-Fiが生きたまま起き、この1回（約3秒）で戻る。成功したらONLINEへ戻り、`hello`を送る。

接続失敗、上の1回の失敗、Wi-Fiが切れた状態での切断は、すべて次の処理とする。

1. `webSocket.disconnect()`とクライアントの後始末
2. `WiFi.mode(WIFI_OFF)`
3. 30秒待機
4. Wi-Fi接続から再実行

`CONNECTING`と`ONLINE`の間だけ`webSocket.loop()`を呼び、`OFF_WAIT`中は呼ばない。TEARDOWNでは`webSocket.disconnect()`を先に呼んでからWi-FiをOFFにする。これにより、arduinoWebSockets自身の再接続処理はOFF_WAIT中に動かない。1回ごとの通信失敗ではESP32を再起動しない。

ただし、次の2つの場合は自力で戻れない状態とみなし、診断記録（§4.10）を残してから`ESP.restart()`する（ADR-021）。

- ONLINEを離れてから10分たってもONLINEへ戻れない。OFF_WAIT中に判定する。起動直後もオフライン扱いとする
- `loop()`が5分間一度も回らない。esp_timerで10秒ごとに確認する。CONNECTINGの最悪値（Wi-Fi 15秒＋NTP 10秒＋TLS内部最大120秒＋WebSocket 15秒の約160秒）より長くする。Task WDTの5秒はIDLE1用のまま変えない

WebSocket接続は1回の`CONNECTING`につき1回だけ試す。`CONNECTING`へ入ったら`setReconnectInterval(0)`として最初の`webSocket.loop()`を1回呼び、接続試行を直ちに開始する。その直後に`setReconnectInterval(30000)`へ変更し、以後も`webSocket.loop()`を呼んで開始済みのhandshakeを進める。最初の試行が失敗しても、15秒の`CONNECTING`中にライブラリ内部の再接続は起こさない。接続完了前に15秒を過ぎたらTEARDOWNへ移る。ただし、TLS内部呼び出しがブロックしている間は15秒を超えうる。

ONLINEでは`enableHeartbeat(30000, 10000, 2)`を使う。30秒ごとにpingし、pongを10秒待ち、2回連続で応答がなければ切断処理へ進む。

### 4.6 TLSと認証

- WebSocket接続時に`Authorization: Bearer <DEVICE_TOKEN>`を送る
- `beginSslWithBundle()`へCA bundleの非nullポインタと実サイズを渡す
- CA bundleがnullまたはsize 0なら初期化失敗として接続しない
- 正しいホスト名は成功し、誤ったホスト名と未信頼証明書は失敗することを実機試験する

CA bundleは、単一CAやcommon CAだけへ絞らず、Mozilla NSS root store由来のfull bundleを使う。arduinoWebSocketsの説明上はFlash約77.2KBを使用するが、現在の3MB app領域では許容する。Cloudflareの証明書発行元変更へ追従するため、ファームを書き換える時はbundleも再生成する。

生成手順:

1. [curlが配布するMozilla由来の`cacert.pem`](https://curl.se/ca/cacert.pem)を取得し、取得日とSHA-256を記録する
2. esp32 core 3.3.11付属の`tools/gen_crt_bundle.py --input cacert.pem`を実行し、`x509_crt_bundle`を生成する。`--filter`は指定しない
3. `xxd -i x509_crt_bundle`でC配列へ変換し、配列を`const`としてファームへ組み込む
4. 配列ポインタと生成された実サイズを`beginSslWithBundle()`へ渡す

生成元PEM、取得日、SHA-256、生成済みheaderはファーム実装と一緒にリポジトリへ保存する。秘密情報は含まれない。

### 4.7 パーティションと依存バージョン

- Arduino IDE 2.x
- `esp32:esp32` 3.3.11
- IRremoteESP8266 2.9.0
- arduinoWebSockets 2.7.2
- パーティション: `Minimal SPIFFS (1.9MB APP with OTA/128KB SPIFFS)`（ADR-027）
- ビルドとOTA用の配置は`firmware/release.sh`で行う
- Upload Speed: 115200
- シリアルモニタ: 115200 bps

### 4.8 USBシリアルログ

状態変化だけを出力する。

- `boot reset_reason=<esp_reset_reason()の数値> fw=<識別子> bad=<戻されたファームの識別子、なければ空>`
- `diag ...`（起動時に診断記録を古い順に出す。§4.10）
- `wifi_connected` / `wifi_failed status=<WiFi.status()の数値> reason=<Wi-Fi切断理由>`
- `wifi_lost reason=<Wi-Fi切断理由>`（ONLINE中にWi-Fiが切れた時）
- `time_synced` / `time_failed`
- `ws_connected` / `ws_failed` / `ws_disconnected reason="<ライブラリの理由文字列>" wifi=<WiFi.status()> uptime_s=<秒>`
- `offline_restart wifi_fails=<回数> ws_fails=<回数> time_fails=<回数>`
- `ir_sent` / `invalid_frame`
- `remote_restart`
- `update_start size=<バイト>` / `update_done` / `update_failed stage=<段階>`

SSID、パスワード、Bearer token、36文字payload、heartbeat成功、待機中の繰り返しログは出力しない。

### 4.9 メモリ目安

| 項目 | 見積もり |
|---|---:|
| Flash | 約1.19MB / 1.9MB |
| RAM静的 | 約49KB |
| TLS handshake一時ピーク | 30〜45KB |
| RAMピーク | 約100KB / 320KB |

TLS接続中のRAMピークは実測する。

2026-11-03の実測（AIRCON_DEBUG_HEAP）: ONLINE中のfree heapは約182KBで1.7時間減らず、最小値は約169KB。TLS接続は2.5〜3秒。

### 4.10 診断記録

USBアダプタで運用している間はシリアルログが見えない。自力で戻れなかった時に何が起きたかを後から読むため、次の4種類の出来事だけをNVSの固定長リング（直近16件、namespace `diag`）へ残す。

| 種類 | 記録する時 | 主な値 |
|---|---|---|
| `boot` | 起動ごと | `a`=esp_reset_reason（1 電源投入、3 ソフトウェア再起動、4 panic、6 Task WDT、9 brownout） |
| `ws_lost` | ONLINEで切断を検知した時 | `a`=WiFi.status()、`b`=理由の種類（0 なし、1 Connection lost、2 その他）、`rssi` |
| `offline_restart` | 10分戻れず再起動する直前 | `a`=最後のWiFi.status()、`b`=最後のWi-Fi切断理由、`c`/`d`/`e`=Wi-Fi/WebSocket/NTPの失敗回数、`rssi`=最後のWebSocket失敗時の値 |
| `loop_stall` | `loop()`停止で再起動した後の起動時 | `a`=停止した時の状態（0 CONNECTING、1 ONLINE、2 TEARDOWN、3 OFF_WAIT） |

`epoch`は時刻同期済みならUTC秒、未同期なら0。`up`は起動からの秒数。書き込みは状態が変わる時だけなので、通常運用では1日に数十回程度に収まる。`loop_stall`はesp_timerのコールバックからNVSを書かず、RTCメモリに印を残して次の起動時に記録する。

読み方: 接続のたびに、まだ送っていない記録が`diag`フレームでCloudflareへ送られ、運用ログの`device_diag`に残る（ADR-027）。送った記録には印を付け、二度は送らない。Wi-Fiに一度もつながらない時は、ESP32をMacへUSB接続し、115200 bpsでシリアルモニタを開く。接続時のリセットで起動し、`diag ...`行が出る。

### 4.11 ファーム更新（OTA、ADR-027）

更新するかどうかはCloudflareが決める。ESP32が判断するのは「SHA-256が合うか」と「ONLINEに戻れたか」だけである。

1. ESP32が`hello`で`fw`を名乗る
2. デプロイ済みのファームと違えば、Cloudflareが`update <sha256> <size>`を送る
3. ESP32はWebSocketを閉じ、焼き込み済みの`WS_HOST`の`/device/firmware`からDEVICE_TOKENを付けてHTTPSで取得する。URLは指示に含まれない
4. 受信しながら空いているapp slotへ書き、SHA-256を計算する。大きさかSHA-256が違えば捨てて、今のファームのまま接続し直す
5. 一致したら起動先を切り替えて再起動する
6. 新しいファームはONLINEに到達した時に自分を有効と確定する。確定前に再起動した場合（電源断、§4.5の10分の再起動を含む）は、ブートローダーが前のファームへ戻す
7. 戻されたESP32は`hello`に`bad=<戻されたファームの識別子>`を付け、Cloudflareは同じファームを再び送らない

同じ起動中の更新の試行は3回までとする。受信が15秒止まったら中止する。

2026-12-15の実測: 取得と書き込みに約20〜35秒、指示から新しいファームでONLINEに戻るまで約30〜45秒。デプロイ直後の1回目は古いファイルが返ってSHA-256不一致になることがあり、次の接続で成功した。

Wi-Fiの設定を変えた時と、パーティションを変える時はUSBで書き込む（`firmware/release.sh --usb <port>`）。

## 5. Cloudflare

### 5.1 構成

- Worker入口とDurable Objectクラスを1つのWorkerプロジェクトへ置く
- Durable Objectは`"home"`という名前の1個だけとする
- Durable ObjectはESP32のdevice WebSocketを最大1本持つ
- 新しいdevice接続が来たら古い接続を閉じ、新しい接続だけを正とする
- WebSocket Hibernation APIで接続を受け入れ、タグ`"device"`を付ける
- 操作時は`ctx.getWebSockets("device")`で接続を取得する。そのうち`readyState`がOPENのものを、接続時刻（`serializeAttachment`の`connectedAt`）が新しい順に試し、最初に送れた1本で終える
- 置き換えで閉じた古い接続は、ESP32がすでに捨てているとcloseの応答が来ず、1006で切れるまで（2026-11-12の実測で約17分）一覧に残る。これを送信先に選ばない
- 命令には4文字の`id`を付けて送り、ESP32の`ok <id>` / `ng <id>`を3秒待つ（ADR-025）。応答がなければその接続を閉じる。再送はしない（ADR-005）。応答待ちの対応表はメモリだけに置く
- `hello`を送ってきた接続には印（`serializeAttachment`の`acks`）を付ける。印のない接続は応答を返さない旧ファームとみなし、旧形式で送って待たない
- 通常のJavaScript変数へ接続を保存した前提にしない
- `webSocketMessage()`が扱うのは`ok` / `ng` / `hello` / `diag`だけとする（§4.3）。`hello`を受けた時に、ファーム更新が要るかを判断する（§4.11）
- ファームと`manifest.json`（`fw`、`sha256`、`size`）はWorkerの静的アセットとして一緒にデプロイする。`run_worker_first`で直接の公開を止め、`/device/firmware`だけが返す
- WebSocketプロトコルpingへのpongはCloudflare runtimeへ任せる

### 5.2 永続データと一発予約

永続化する業務データは予約の一覧（最大2件、executeAtの早い順、ADR-024）だけとする。1件の形は次のとおり。

```json
{
  "id": "0b6c2f5e-3c1a-4f7e-9d0a-5b7f3e2a1c9d",
  "executeAt": "2026-09-13T18:00:00Z",
  "setting": {
    "power": true,
    "mode": "cool",
    "temp": 26,
    "fan": "auto",
    "vane": "auto"
  },
  "payload": "23CB26010020180A364000000000001000DD"
}
```

- `executeAt`はUTCの絶対時刻とする
- `id`はWorkerが受付時にUUIDで付ける
- `payload`は予約受付時に生成して保存する
- すでに2件あれば新しい予約は受け付けない（409 `schedule_full`）。古い予約を置き換えない
- Alarmは1本だけなので、常に一番早い予約の時刻に合わせる。一覧の保存とAlarmの設定・削除は1つのトランザクションで行う
- 1件の取消は一覧から外してAlarmを残りに合わせる。全取消は一覧とAlarmを削除する
- エアコンの現在状態、命令履歴、キューは保存しない

`POST /schedule`の`executeAt`は、UTCの正規形`YYYY-MM-DDTHH:mm:ssZ`だけを受理する。形式一致後に日時としてパースし、各UTC成分が入力と一致することを確認する。形式不一致、パース不能、存在しない日時、または検証時点のCloudflare時刻以下ならHTTP 400 `bad_request`とし、Alarmを作成・変更しない。未来側の独自上限は設けない。

Alarm handlerの順序を次に固定する。

```text
予約の一覧を読む
→ 時刻が来た予約がなければ、Alarmを一番早い予約に張り直して終了
→ 時刻が来た予約を一覧から削除し、Alarmを残りの一番早い予約に合わせ、完了を待つ
→ ESP32が接続中なら、時刻が来た予約のpayloadを早い順に1回ずつsend()
→ 未接続またはsend()例外はログに記録し、例外を外へ投げず終了
```

読み込みまたは削除が失敗し、まだ送信していない場合だけ例外を投げてAlarmの再試行に任せる。削除完了後は送信に失敗しても再試行させない。削除後・送信前に処理が停止して命令が失われる可能性は許容する。

### 5.3 認証

| 区間 | 方式 |
|---|---|
| ESP32 → Worker | `Authorization: Bearer <DEVICE_TOKEN>` |
| iPhone → Worker | `Authorization: Bearer <APP_TOKEN>` |

`DEVICE_TOKEN`と`APP_TOKEN`はWorker secretとして保存する。Bearer tokenをログへ出力しない。Workerでは入力値とsecretをそれぞれSHA-256へ変換し、同じ長さのdigest同士を`crypto.subtle.timingSafeEqual`で比較する。

### 5.4 エアコン設定

iOSアプリは操作ごとに全項目を送る。

```json
{
  "power": true,
  "mode": "cool",
  "temp": 26,
  "fan": "auto",
  "vane": "auto"
}
```

| 項目 | 受理する値 |
|---|---|
| `power` | `true` / `false` |
| `mode` | `auto` / `cool` / `dry` / `heat` / `fan` |
| `temp` | 16〜31の整数。電源OFFでも必須 |
| `fan` | `auto` / `1` / `2` / `3` |
| `vane` | `auto` / `highest` / `high` / `middle` / `low` / `lowest` / `swing` |

未知フィールドは無視する。必須項目、型、範囲、列挙値が不正ならHTTP 400を返す。

### 5.5 API

| 入口 | 呼出元 | 動作 |
|---|---|---|
| `GET /device/ws` | ESP32 | WebSocket upgrade。認証成功で101。新接続を正とする |
| `GET /device/firmware` | ESP32 | デプロイ済みのファームを返す。DEVICE_TOKENが必要（§4.11） |
| `POST /device/restart` | iPhone / curl | ESP32へ`restart`を送る。APP_TOKENが必要。202、未接続なら503 |
| `POST /command` | iPhone | 即時操作。設定を36文字へ変換してdevice socketへ書き、ESP32の応答を待つ |
| `POST /light` | iPhone | 照明の即時操作。`{ "button": "on" \| "off" \| "eco" \| "mame" }`を8文字へ変換してdevice socketへ書き、ESP32の応答を待つ |
| `GET /schedule` | iPhone | 予約を早い順の配列で返す（なければ`[]`） |
| `POST /schedule` | iPhone | 予約を1件追加する。2件あれば409 `schedule_full` |
| `DELETE /schedule/{id}` | iPhone | 予約を1件取り消す。無い`id`も200 |
| `DELETE /schedule` | iPhone | 全予約とAlarmを削除する |

`GET /schedule`の200 responseは次の形式の配列とする。`POST /schedule`は追加した1件を同じ形で返す。内部送信用の`payload`は返さない。

```json
[
  {
    "id": "0b6c2f5e-3c1a-4f7e-9d0a-5b7f3e2a1c9d",
    "executeAt": "2026-09-13T18:00:00Z",
    "setting": {
      "power": true,
      "mode": "cool",
      "temp": 26,
      "fan": "auto",
      "vane": "auto"
    }
  }
]
```

予約がなければ200 `[]`を返す。発火済みとキャンセル済みは区別しない。予約履歴は保存しない。

`POST /command`と`POST /light`の結果は次のとおり。`/light`の400は`button`が4値以外の場合。

| HTTP | 意味 |
|---|---|
| 202 `{ "ok": true }` | ESP32が赤外線を送り、`ok`を返した（ADR-025） |
| 400 `bad_request` | エアコン設定が不正 |
| 401 `unauthorized` | APP_TOKENが不一致 |
| 503 `device_offline` | device socketがない、切断済みと判定された、または`send()`が同期的に例外 |
| 504 `device_timeout` | 送ったが、ESP32の応答が3秒以内に来なかった。その接続は閉じる |
| 500 `device_rejected` | ESP32が`ng`を返した（Cloudflareの生成した本体が不正） |
| 500 `server_error` | Cloudflareコードまたはストレージの予期しない失敗 |

HTTP 202は「ESP32が赤外線を出した」ことを意味する。エアコンや照明が受理したかは分からない（ADR-012）。504の命令は再送しない。応答が3秒より遅れただけの場合は、504でも赤外線は出ている。

応答を返さない旧ファームの接続では、202は従来どおり「`send()`が例外にならなかった」だけを意味する。

### 5.6 運用ログ

各行をJSONとし、`time`と`event`だけを必須にする。

- `device_connected` / `device_disconnected`
- `device_hello`（`fw`、`reset`、`up`、`heap`、`rssi`、あれば`bad`）/ `device_diag`（§4.10の1件）
- `device_restart_sent` / `device_update_sent`（`from`、`to`）/ `device_update_skipped`（`fw`）
- `command_sent` / `command_offline` / `command_failed`（`result`は`timeout`か`rejected`）
- `light_sent` / `light_offline` / `light_failed`（`button`を付ける）
- `schedule_set` / `schedule_full` / `schedule_deleted`
- `schedule_fired_sent` / `schedule_fired_offline` / `schedule_fired_failed`
- `server_error`

Bearer token、36文字・8文字payload、エアコン設定、heartbeat成功、通常待機は記録しない。

## 6. iOSアプリ

- SwiftとSwiftUIを使う
- URLSessionでCloudflareのHTTPS APIだけを呼ぶ
- 設定値の正本を端末へローカル保存する
- 操作ごとに全設定を送る
- 202は「赤外線を送信しました」と表示し、「エアコンが動きました」と表示しない
- 予約は一覧取得・1件追加・1件取消・全取消だけとし、操作画面の中に置く（別画面は設定だけ）
- 照明は操作画面の先頭に4ボタン（全灯、ECO、常夜灯、消灯）を置き、押したボタンを`POST /light`で1回だけ送る。照明の状態は保存も表示もしない
- 予約は最大2件。予約中のものは操作画面上部に並べ、1件ずつ取り消せる。2件あるときの追加はエラーとして伝える
- 操作画面は、よく使う操作（照明4ボタン、エアコンの「つける」「けす」、「7:20にON」「7時間20分後にON」「10分後にOFF」の予約）を上に置き、細かい設定と時刻を選ぶ予約は「その他の操作」に折りたたむ
- `executeAt`はUTCへ変換し、小数秒なしの`YYYY-MM-DDTHH:mm:ssZ`で送る
- LAN探索、Bonjour、ローカルネットワーク権限を使わない
- APP_TOKENはアプリの設定画面で一度入力し、Keychain（ウィジェット拡張と共有するアクセスグループ）へ保存する。UserDefaults、ソースコード、リポジトリへ保存しない

### 6.1 iOS の各所からの操作（ADR-023）

App Intents（`Shared/Intents.swift`）を iOS 側の操作 API とし、アプリ本体とウィジェット拡張の両方に入れる。

| インテント | 送る API | 内容 |
|---|---|---|
| 照明を操作 | `POST /light` | `button` を1回送る |
| エアコンを運転 | `POST /command` | モード・温度・風量・風向は省略可。省略は前回の設定で補い、`power: true` |
| エアコンを停止 | `POST /command` | 前回の設定で `power: false` |
| エアコンを予約 | `POST /schedule` | 時刻と設定（省略は前回の設定）。2件あればエラー |
| おやすみタイマー | `POST /schedule` | n 分後（1〜720）に前回の設定で `power: false` |
| 予約を取り消す | `DELETE /schedule` | すべて取り消す |
| 予約を確認 | `GET /schedule` | 1件1行の文章で返す（予約なしは「予約なし」） |

入口:

| 入口 | 中身 |
|---|---|
| ショートカット App・オートメーション | 上の全インテント |
| Siri・Spotlight・アクションボタン | App Shortcuts（照明、運転、停止、おやすみタイマー、予約確認、予約取消） |
| ホーム画面・StandBy | 照明ウィジェット（4ボタン）、エアコンウィジェット（運転・停止・予約表示・60分タイマー）、1ボタンウィジェット |
| ロック画面 | 1ボタンウィジェット（円形・長方形）、コントロール |
| コントロールセンター・アクションボタン | 1ボタンコントロール（操作を選ぶ）、おやすみタイマー60分 |

- アプリと拡張の共有は Keychain の共有アクセスグループだけ（APP_TOKEN、Worker URL、前回の設定、最後の送信結果）。App Groups は使わない
- エアコンの即時操作が 202 になったら、その設定を前回の設定として保存する
- 失敗はインテントのエラーとし、文言は下の表と同じにする
- 照明・エアコンの状態は表示しない。ウィジェットに出すのは前回の設定、予約、最後の送信結果だけ
- ウィジェット拡張は iOS 18 以上。アプリ本体は iOS 17 以上

エラーの扱い:

| HTTP | アプリでの扱い |
|---|---|
| 400 | アプリの入力生成の不具合 |
| 401 | APP_TOKEN設定不一致 |
| 409 | 予約が2件ある。どれかを取り消してから入れる |
| 503 | ESP32の電源、家庭Wi-Fi、接続を確認 |
| 504 | ESP32から応答がなかった。数秒待って、もう一度操作する |
| 500 | Cloudflareログを確認 |

## 7. 赤外線データ生成

Cloudflare側に、外部状態を参照しない純粋関数`encode(setting) -> 36文字`として実装する。

### 7.1 18バイト形式

| byte | 値または生成規則 |
|---:|---|
| 0〜4 | `23 CB 26 01 00` |
| 5 | `power=true`なら`20`、falseなら`00` |
| 6 | `auto=20`、`cool=18`、`dry=10`、`heat=08`、`fan=38` |
| 7 | `temp - 16`。16℃=`00`、31℃=`0F` |
| 8 | `auto=30`、`cool=36`、`dry=32`、`heat=30`、`fan=37` |
| 9 | `40 OR (vane値 << 3) OR fan値` |
| 10〜14 | `00 00 00 00 00` |
| 15〜16 | `10 00` |
| 17 | byte 0〜16の合計の下位8bit |

byte 8の上位4bitは`3`とし、水平風向を中央へ固定する。

`fan値`:

| 設定 | 値 |
|---|---:|
| `auto` | 0 |
| `1` | 1 |
| `2` | 2 |
| `3` | 3 |

対象リモコンの風量は自動と3段のみで、静音と4段目は存在しない（ADR-019）。

`vane値`:

| 設定 | 値 |
|---|---:|
| `auto` | 0 |
| `highest` | 1 |
| `high` | 2 |
| `middle` | 3 |
| `low` | 4 |
| `lowest` | 5 |
| `swing` | 7 |

実機リモコンに合わせ、byte 9のbit 7（IRremoteESP8266の`FanAuto`）は常に0、bit 6は常に1とする。リモコンは風量ボタンや風向ボタンで「自動」を選んだ直後のフレームだけ bit 7=1、bit 6=0 の形（`98`、`81`）を送るが、電源ボタンのフルステートフレームでは自動も `40 | vane<<3 | fan` の形（`40`、`41`、`58`）になる。encoder は後者に従う（[採取記録](./ir-captures.md)）。

byte 15はリモコンでは電源ボタンのフレームで `10`、他のボタンでは `00` になる。power の値とは独立で、エアコンは両方を受理する。encoder は `10` に固定する。

### 7.2 必須テストベクトル

| 設定 | 根拠 | 期待する36文字 |
|---|---|---|
| ON / dry / 24℃ / auto / middle | 実機リモコン採取 | `23CB260100201008325800000000001000E7` |
| ON / cool / 26℃ / auto / middle | 実機リモコン採取（電源ボタン） | `23CB26010020180A365800000000001000F5` |
| OFF / cool / 26℃ / auto / middle | 実機リモコン採取（電源ボタン） | `23CB26010000180A365800000000001000D5` |
| ON / cool / 26℃ / 1 / auto | 実機リモコン採取（電源ボタン） | `23CB26010020180A364100000000001000DE` |
| ON / heat / 26℃ / 1 / lowest | 採取値の byte 15 を `10` に正規化 | `23CB26010020080A306900000000001000F0` |

5件が一致するまでネットワーク処理へ組み込まない。5件目は温度ボタン直後の採取値（byte 15=`00`）を電源ボタン形式へ正規化したもので、mode=heat と vane=lowest の値は採取で確認済みである。

採取の経過と規則との照合は[採取記録](./ir-captures.md)に残す。cool・dry・heat の byte 6/8、temp、vane 0〜5 と 7、fan 0〜3、byte 10〜14 と 16 の固定部、チェックサムは採取で確認済み。mode の `auto` と `fan` はリモコンに存在せず未採取のため、IRremoteESP8266 の値を採用する。

## 8. ハードウェア

### 8.1 使用機器とピン

- ideaspark ESP32開発ボード、ESP32-WROOM-32、4MB Flash、Micro-USB
- 赤外線送信: GPIO4（D4）
- 赤外線受信モジュール: GPIO15（D15、解析時だけ）。GPIO15は起動時のU0TXD出力を決めるstrapping pinなので、受信モジュールは通常運用では外し、解析時もアイドルHIGHであることを確認する
- GPIO21とGPIO22はオンボードOLEDが使うため使用しない

### 8.2 赤外線送信回路

NPNトランジスタS8050のローサイドスイッチとし、IR LEDの電流はUSB由来のVIN 5Vから取る。

```text
VIN 5V ──┬──▶| LED1 ──[100Ω]──┐
         ├──▶| LED2 ──[100Ω]──┤── Collector
         └──▶| LED3 ──[100Ω]──┘   S8050

GPIO4 ──[220Ω]── Base
                    │
                  [10kΩ]
                    │
                   GND
Emitter ─────────── GND
```

- 各LEDへ専用の100Ω直列抵抗を1本ずつ入れる
- GPIO4とBaseの間に220Ωを入れる
- BaseとGNDの間に10kΩのプルダウンを入れる
- ESP32、VIN電源、トランジスタのGNDを共通にする
- S8050のピン順は手元部品のデータシートまたはテスターで確認する
- 透明な940nm送信用IR LEDを使う
- 100Ωで到達しない場合だけLEDの許容パルス電流を確認し、各68Ωを試す
- 47Ωから開始しない

100Ω時の目安は、IR LEDの順方向電圧1.2V、トランジスタ降下0.2Vとして約36mA/本、合計約108mA。実測値を優先する。

### 8.3 設置前の電気試験

| 試験 | 合格条件 |
|---|---|
| 待機中 | IR LEDが消灯し、BaseがLOW |
| リセット中 | IR LEDが点灯し続けず、10kΩプルダウンが働く |
| 送信中のLED電流 | 各枝がLEDの許容パルス電流以下 |
| 送信中の3.3V | 大きく降下せず、再起動・文字化け・Wi-Fi切断がない |
| 到達 | 予定設置位置からエアコンが安定して反応する |

100Ωで届かなければ、LEDの向き、S8050のピン順、スマホカメラでの発光、設置角度を先に確認する。68Ωへ変更した場合は電流、電圧、トランジスタ温度を再測定する。

## 9. 障害判断

| 見えていること | 意味 | 最初にすること |
|---|---|---|
| アプリが400 | 不正な設定を送った | アプリの入力生成を確認 |
| アプリが401 | APP_TOKEN不一致 | Worker secretとアプリ設定を合わせる |
| アプリが503 | Cloudflareが利用可能なESP32接続を持っていない | ESP32電源、家庭Wi-Fi、ルーターを順に確認 |
| アプリが500 | Cloudflare側の失敗 | Worker Logsを確認。ESP32は再起動しない |
| アプリが504 | 送った接続が死んでいた（切断の直後）か、ESP32の応答が遅れた | 数秒待って一度だけ再操作する。続くなら運用ログの`device_hello` / `device_diag`を確認 |
| 202だがエアコンが動かない | 赤外線未達、エアコン未受理のいずれか | 一度だけ再操作する。続くならIR LEDの向きと距離、電源を確認 |
| Wi-Fi接続ログは出るがWebSocket失敗が続く | 接続先、DEVICE_TOKEN、時刻、証明書、CA bundleのいずれか | シリアルログとbundleの生成元・取得日を確認する |
| 送信時にESP32が再起動 | 電源または過電流の可能性 | 5V、3.3V、各LED電流を測る |
| 503が10分以上続く、または繰り返す | ESP32が自力で戻れていない | 次に接続した時の`device_hello` / `device_diag`（§4.10）で再起動理由と失敗段階を確認する。一度も戻らなければESP32をMacへつなぐ |
| 切断が多い | Cloudflare側からの切断（2026-12-14以降、数分〜20分おき）か、Wi-Fi | `device_diag`の`ev=ws_lost`を見る。`a=3`（Wi-Fi接続中）なら前者で、§4.5の即時再接続で約3秒で戻る |
| ファームを直したい | — | `firmware/release.sh`のあと`npm run deploy`。`device_update_sent`と、新しい`fw`の`device_hello`を確認する（§4.11） |
| 予約だけ動かない | 予約、Alarm、発火時接続のいずれか | `GET /schedule`、次に予約発火ログを確認 |

管理対象は、Workerプロジェクト1つ（デプロイ済みファーム1つを含む）、Durable Object 1個、secret 2つ、予約最大2件、ESP32ファーム1つ、iOSアプリ1つだけとする。

## 10. 検証と完了条件

### 実装前・設置前に確認すること

障害系の項目（AP断、誤証明書、24時間失敗、TLS時間、RAM）はADR-020により完了条件から外し、通常運用での観察に置き換える。試験手順は[段階5手順書](./stage5-procedure.md)に残す。

- 正しい36文字だけを送信し、短い・長い・小文字・空白・binary frameを無視する
- ESP32がアプリ用WebSocketメッセージを一切返さない
- 複数フレームを独自キューなしで順番に同期送信する
- Wi-Fi 15秒、NTP 10秒の期限が働く
- 有効な時刻があればNTPを省略する
- TLSの内部ブロック時間を測る
- TLS接続中にTask WDTが誤発火しないことを確認する
- ONLINEで待機中（`loop()`が即時に返る状態）に5秒以上経ってもTask WDTが発火しない
- 正しいホストはTLS成功、誤ホスト・未信頼証明書は失敗する
- heartbeatでAP切断、ルーター再起動、ISP断を検知する
- 接続失敗時は1サイクル1回だけ接続を試し、必ず後始末、Wi-Fi OFF、30秒待機、再接続となる
- 24時間の接続失敗でheapが減り続けない
- 新しいdevice WebSocketが古い接続を置き換える
- 閉じきらない古い接続が残っていても、新しい接続へ送れる
- APIが仕様どおり202、400、401、503、500を返す
- Durable Objectのhibernate後もdevice socketを再取得できる
- Alarmの各段階へ例外を入れても二重送信しない
- iOSが`executeAt`をUTC・小数秒なしの正規形で生成する
- `executeAt`の不正形式、存在しない日時、現在以前が400になり、Alarmを変更しない
- `GET /schedule`がpayloadを返さず、予約なしでは`null`になる
- 電気試験に合格する

### 完了条件

- 上記試験がすべて通る
- iPhone、Cloudflare、ESP32を通して実機を操作できる
- ルーター電源断から復旧後、手動操作なしで再接続する
- 24時間の切断試験で再起動ループ、heap減少、二重送信がない
- USBポートへ手が届く状態で恒久設置できる

## 11. 実装順序

| 段階 | 作るもの | 完了条件 |
|---|---|---|
| 1. Encoder | 純粋関数と4件のunit test | ネットワークなしで全テスト一致 |
| 2. 赤外線 | 回路、実機リモコン採取、USBシリアルから36文字を受ける試験コード | 自動・暖房・固定部を採取確認し、実機が安定して反応して電気試験合格 |
| 3. 機器接続 | device WebSocket、認証、Hibernation、30秒再接続 | 接続ログが出て、hibernate後もsocket取得可能 |
| 4. 即時操作 | `POST /command`をcurl等で呼ぶ | 全HTTP結果を再現し、202で実機動作 |
| 5. 障害系 | AP断、ルーター再起動、誤証明書、長時間失敗 | ネットワーク試験と24時間heap試験合格 |
| 6. iOS | フル設定、即時操作、エラー表示 | アプリから実機操作可能 |
| 7. 予約 | schedule APIとAlarm | 置換、取消、offline破棄、二重送信なし |
| 8. 設置 | 配線固定、USBアクセス、通し試験 | 全完了条件を満たす |

各段階が終わるまで次へ進まない。問題発生時は、その段階で新しく加えた境界から調べる。
