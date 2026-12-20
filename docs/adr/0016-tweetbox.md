# ADR-0016 Tweetbox への移行で App ID と APNs の送信先を揃える

2026-12-21。オーナーの決定。[notification-service#121](https://github.com/twitter-studio/notification-service/issues/121)

## 背景

Tweetbox は別の Bundle ID で配布する。旧版の通知登録を引き継がず、新しいアプリから登録し直す。端末登録の許可リストを更新するだけでは、登録済みの端末への送信や Queue の再送が残る。

## 決定

| 設定                 | 切り替え前                               | 切り替え後                               |
| -------------------- | ---------------------------------------- | ---------------------------------------- |
| App Attest の App ID | `PU5HXZ4FZ2.com.twitter-studio.Tweetbot` | `PU5HXZ4FZ2.com.twitter-studio.Tweetbox` |
| APNs の topic        | `com.twitter-studio.Tweetbot`            | `com.twitter-studio.Tweetbox`            |

- 端末登録、中継、テスト通知、Queue の再送は、現在の `APNS_TOPICS` に含まれる端末だけを対象にする。旧版の登録やトークンを新 ID へ書き換えない。
- [切り替え操作](../../ops/deployment.md#tweetbox-への切り替え)を明示したときだけ、配置前の照合で旧 ID の組を要求する。通常の配置と再試験では新 ID の組を要求する。App Attest の mode と environment は変えない。
- 本番の切り替え前に登録と配送を閉じ、試験枠を解除する。緊急停止のときだけは、Queue が空でなくても、Worker の設定と単独稼働版がともに旧 ID またはともに新 ID なら、その組を維持して閉じる。
- 新しい App ID は設定上の値であり、署名済みのアプリでの確認と本番の配置は別途行う。

## 採らなかった案

新旧を併用すると両方の App ID を検証し、送信先ごとに通知の管理を続ける必要がある。配置前の ID 照合を外すと、別のアプリ向けの Worker も書き換えられてしまう。

## 影響

旧版の接続解除は切り替え前に行う。切り替えにより旧版の App Attest が現行設定と一致しなくなり、認証を要する解除操作ができなくなるため。APNs がすでに受理した通知の取り消しは行わない。
