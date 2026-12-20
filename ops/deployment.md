# 運営sandboxを承認付きで更新する

対象は停止中の既存sandbox。`.github/workflows/deploy-sandbox.yml` はmainの手動実行専用で、リソース作成・secret登録・X API操作・productionへの切替は行わない。

## 有効化前の設定

実Environment・限定token・有効化・配置は所有者が対象と費用を確認して承認する。リポジトリを公開しただけでは配置を開始しない。公開前のFree/privateでは必要な保護を使えなかったため、実設定とEnvironment経由の配置検証は未完。

1. `sandbox` Environmentを作る。D1 migration用には別の `sandbox-migrations` も作る。
2. Required reviewersは承認する本人のUserを1人だけにする。repo variable `DEPLOY_REVIEWER` に同じloginを設定する。mainのbranchルールだけを1件登録し、tagや追加branchを許可しない。
3. 管理者の保護ルールbypassを無効にする。本人が起動と承認を行う場合はPrevent self-reviewをオフにする。実操作前に当該runの本人承認履歴も検査する。
4. repo variable `SANDBOX_DEPLOY_ENABLED` は未設定またはfalseで準備し、保護と資格情報を確認してから所有者が有効化する。秘密はEnvironment secretへだけ保存する。

## Environment variablesと資格情報

| Variable                | 内容                                               |
| ----------------------- | -------------------------------------------------- |
| `CLOUDFLARE_ACCOUNT_ID` | 承認したアカウントID、32桁hex                      |
| `WORKER_NAME`           | 対象の既存Worker名                                 |
| `CF_WORKER_SUBDOMAIN`   | workers.devのアカウント部分。独自ドメインは対象外  |
| `CF_QUEUE_ID`           | 既存Queueの32桁hex ID。名前とbindingも照合する     |
| `D1_DATABASE_ID`        | 既存D1のUUID。2つのEnvironmentに同じ対象を設定する |

運営のWorker名とD1名は `notification-service`、Queue名は `notification-apns-retries`。招待制・developmentを維持する。App Attest の `bundleVersions` は PR #75 で廃止した設定で、現行 runtime は受け付けない。sandbox の通常更新では、同じ mode・environment・App ID と妥当な旧許可版を確認してから、廃止済みの欄を外した現行設定を配置する。旧許可版をそのまま引き継がない (#88)。配置前は既存KCVを保った追加だけを認め、配置後は対象設定との完全一致を求める。

`sandbox` tokenは対象アカウント・WorkerのEditorと既存Queue consumer更新、必要なD1 Readに絞る。`sandbox-migrations` tokenは対象D1のEditだけとし、WorkersやQueuesの書き込み権限を加えない。個別リソースへのscopeが使える場合は限定し、実際の発行画面で確認する。

Cloudflare tokenだけを `CLOUDFLARE_API_TOKEN` というEnvironment secretに保存する。運営と利用者、配置とmigrationで共有しない。APNs鍵・Xの資格情報・中継資格情報・暗号鍵はCloudflare側に保持し、GitHubへ複製しない。権限不足やプラン変更が必要なら止め、勝手に範囲を広げない。

## Tweetbox への切り替え

このリポジトリを更新しても、稼働中の通知サービスは切り替わらない。初回配置には従来の手順を使う。以下は旧版が稼働している環境の [App ID と APNs topic](../docs/adr/0016-tweetbox.md) を一緒に切り替えるときに限る。

1. オーナーの承認を得て、旧版で各端末の接続を解除し、対象の購読の片付けと通知登録の解除を確認する。旧版で使っていた購読タグを照合できるうちに行う。利用者の Worker は配送を止めたままにする。本番は先に `public_mode=stop`、`confirmation=deploy-stop:完全SHA` で旧 ID のまま登録と配送を停止し、試験枠も解除する。中継と利用者の Queue が空であることを確かめる。
2. Apple Developer と署名済みのアプリで App ID を照合する。環境ごとに Tweetbox の topic に対応する APNs の署名設定を用意し、承認された手段で Cloudflare の `APNS_PROVIDER_KEYS` を更新する。Workflow は秘密の有無だけを検査する。値はログや GitHub へ転記しない。
3. sandbox、本番の順に環境ごとの承認を得る。通常更新と同じ保守・スキーマ確認を行い、`operation=deploy`、`confirmation=deploy-tweetbox:完全SHA` で手動実行する。本番は `public_mode=closed` とし、試験用の入力は空にする。初期配置、登録・配送の開始、緊急停止、D1 migration と同時には行わない。
4. 配置前の Worker 設定と単独で 100% 稼働する版の両方で旧 App ID と旧 topic を照合する。配置後は両方に新しい設定が必要。失敗したら稼働版・設定と Queue を調べ、変更済みの環境に切り替え操作を繰り返さない。通常の配置は設定・稼働版ともに新 ID を求める。新 ID から旧 ID への切り戻しはできない。
5. sandbox での確認を経て本番を閉鎖状態で配置し、別途承認を得て通常運用を開始する。利用者側の Worker を更新し、Tweetbox で再登録・再接続して、新しいアプリだけに通知が届くことを確かめる。

## 通常更新

mainの対象SHAのpush CI成功を待ち、購読解除・送信停止・Queue件数とbytesが0を確認する。purgeで空にしない。mainから手動実行し、`target_sha` に完全SHA、`confirmation` に `deploy:完全SHA` を指定し、保守確認にチェックする。operationはdeployにし、schema確認にもチェックする。本人が対象SHAと設定・停止範囲を確認してEnvironmentを承認する。

成功時は `sandbox_deployed` と稼働版が出る。Workflowはvars・secret名・binding、稼働版100%、Queue空、Cron、healthを確認する。別途、heartbeatと警報の保持を確認する。healthを通知到達の証明にしない。

失敗runのRe-run jobsは拒否する。実際の稼働版・設定・Queueを確認し、新しい手動runと承認で行う。失敗しても未配置とは限らない。自動rollbackはしない。

### フォロー通知のプロフィールに対応する順序

各環境で、[表示名とプロフィール画像に対応した中継 API](../docs/adr/0009-relay-notifications.md) と再送用の consumer を先に更新し、稼働版を確認してから利用者の Worker を更新する。従来の中継 API が 422 を返すと、新しい Worker は同じイベント ID のまま `follower_name` と `follower_image` を省いて送り直す。さらに 422 が返れば、送信回数の上限内でユーザー名も省く。旧版の中継では表示名と画像は届かない。旧版の Worker から届くユーザー名だけの通知は引き続き受け付ける。接続テストは従来と同じ定型文を返すため、プロフィール表示の確認には使えない。

## D1 migration

SQL・対象D1・旧コード互換性をレビューし、アプリ・中継・Cron・consumerを含む書き込み停止と復旧地点を確認する。DB内容やbackupをCIログへ出さない。別runでoperation=migrate、`migrate:完全SHA`、保守とbackupの確認を指定し、本人が `sandbox-migrations` を承認する。

`migration_applied` 後も適用状態と整合性を保護した管理経路で確認し、その後に別runでWorkerを更新する。停止とbackupのチェックは本人が確認する前提条件で、Workflowが全書き込み元や復旧内容を証明するものではない。DBの復元は正しい更新や削除・失効状態も巻き戻すため、影響を別途承認して行う。

## 追加の運用資料

詳細な障害・鍵更新・削除の運営用手順は [notification-docs](https://github.com/twitter-studio/notification-docs/blob/main/docs/operations/recovery.md) にある。非公開資料のため、アクセスできる管理者だけが参照する。公開コードの提供と、実際の運営サービスの利用登録・公開運用の承認は分ける。

仕様の根拠: [GitHub Environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)、[Cloudflare権限](https://developers.cloudflare.com/workers/authorization/workers/)。

## 公開用productionを閉じた状態で準備する

対象は `notification-service-production` のWorkerとD1、`notification-apns-production` Queue。sandboxの資源を再利用しない。最初のmigrationとWorkerの配置は登録・配送を閉じた状態で別々に行う。通常運用への切り替えは、初期配置後に別runで行う。

1. オーナーの承認後、専用D1とQueueを作り、外部の入口を持たず404だけを返す[初期Worker](../apps/api/public-bootstrap/wrangler.jsonc)を用意する。初期Workerの平文変数は `PUBLIC_PRODUCTION_BOOTSTRAP=true` のみ。APNs provider鍵、チャレンジ署名鍵、端末トークンの暗号鍵束と指紋鍵を、対象Workerのsecretに置く。公開用の端末トークン鍵とチャレンジ鍵は別途生成する。APNs鍵の選定と運用対象は承認記録に残す。
2. GitHubの `production` と `production-migrations` を本人1名のrequired reviewer、main限定、管理者bypass禁止で設定する。配置とmigrationの資格情報を分ける。必要な権限は配置先Workerだけの編集、D1参照、Queue管理と、migration先D1の編集。migrationの停止照合には、公開WorkerとQueueを参照できる別の読み取り専用トークンを使い、`production-migrations` Environmentの `PUBLIC_WORKER_READ_TOKEN` に保存する。トークンの発行は対象と権限を確定してから別途承認する。配置前にCloudflareのWorker情報から公開URLを照合する。個別に絞れない権限は、発行前に許可範囲を記録する。
3. 両Environmentの変数に `CLOUDFLARE_ACCOUNT_ID`、`CF_WORKER_SUBDOMAIN`、`CF_QUEUE_ID`、`WORKER_NAME`、`D1_DATABASE_ID`、`PROD_DEVICE_TOKEN_KEY_CHECKS` と `VERIFICATION_DEVICE_TOKEN_KEY_CHECKS` を指定する。公開用のKCVの鍵IDは `production`。`VERIFICATION_DEVICE_TOKEN_KEY_CHECKS` は、2026-11-12に廃止したproductionの実機検証用の鍵のKCV（鍵ID `prod-verification`）。配置のたびに、公開用の鍵がsandboxの鍵や廃止した検証用の鍵と重ならないことを照合するため、検証用の環境を消した後も残し、値を変えない。KCVだけを変数に保存し、鍵をコピーしない。
4. リポジトリの `PUBLIC_PRODUCTION_DEPLOY_ENABLED` は通常false。作業中だけtrueにし、`Public production deployment` をmainのCI成功SHAで起動する。専用D1に初期migrationを適用した後、別runでWorkerを配置する。既存の公開環境にmigrationを当てる前には、別runで登録・配送を停止し、書き込み元とQueueの停止を照合する。Workflowも100%稼働中の単一版の両スイッチがfalseで試験枠がなく、専用Queueが空であることを読み取り確認する。停止構成でもセッション更新、削除、資格情報の操作、CronはD1へ書き込む。これらと互換性のないmigrationでは個別の停止手順と承認を先に用意する。初期migrationでは、初期Workerとproducer・consumerのない専用Queueを照合する。各runはオーナー本人がEnvironment承認を行う。
5. `public_production_closed_deployed`、health 200、登録403、専用のbindingとQueue空を確認する。公開用のApp Attestは `required` と `production`、招待secretは存在しない。両スイッチはfalse。完了後は配置有効化変数をfalseに戻し、migration用の資格情報を整理する。

対応する配布候補と利用条件は [RELEASE-001](https://github.com/twitter-studio/notification-docs/issues/3) で確認する。

### 内部TestFlightの実機試験

1. オーナーと対象ビルド、端末、終了時刻を確定する。32バイトの乱数をパディングなしBase64URLにした招待コードを保護ファイルに保存し、試験端末の操作者に渡す。
2. `Public production deployment` の `deploy` を `public_mode=closed` で起動し、`trial_until` に2時間以内のUTC終了時刻を指定する。`trial_invite_hash` には招待コードの文字列をSHA-256でハッシュし、パディングなしBase64URLにした値を渡す。オーナーが `production` Environment を承認する。Workflowは通常の登録・配送が閉じ、D1に登録がなく、Queueが空であることを確認してから配置する。
3. `public_production_trial_deployed` を確認する。実機で招待コードを入力し、App Attest登録、端末所有確認、テスト通知を確認する。新規登録は1件だけ受け付ける。終了時刻を過ぎると、新規登録とAPNsへの新規送信は停止する。APNsが既に受理した通知は端末に届く場合がある。
4. 試験が終わったらQueueが空であることを確認し、試験入力を空欄にして閉鎖配置を起動する。本人承認後、登録403、`PUBLIC_TRIAL` の解除、`PUBLIC_PRODUCTION_DEPLOY_ENABLED=false` を確認する。

前回の試験で登録が済み、所有確認やテスト通知を再試行する場合は、同じビルドと端末を使う。`trial_resume=true` と `trial_until` を指定し、`trial_invite_hash` は空欄にする。Workflowは前回の登録1件と、productionのApp AttestのApp IDと端末のAPNs topicがどちらもTweetboxのものかを照合する。再試験の配送は登録済みのAPNsトークンへの所有確認とアプリ内のテスト通知に限る。中継はHTTP入口で拒否し、Queueに届いた中継の再送も破棄する。

実 X のメンションと返信を確認するときは、同じ再試験入力に `trial_relay_credential_id` を加える。Workflowは指定した資格情報が登録済みのアカウントに属し、端末の所有確認が済んでいることを照合する。指定資格情報のメンションと返信だけを中継し、HTTPとQueueの両方で照合する。試験後は通常の閉鎖配置に戻し、試験で使用した中継資格情報をアプリから取り消す。

### 登録の確認で切り替え前の応答が返ったとき

[本番再開時の事例](https://github.com/twitter-studio/notification-service/issues/123)では、管理APIで新しい稼働版を確認した直後も、登録の確認に旧版が応答した。配置前の設定と稼働版がともに切り替え前の登録状態を示し、試験枠がない場合に限り、旧状態を示す正しいアプリの応答を受けたら `public_enrollment_previous_state_retry` を記録する。無効なチャレンジを使う登録確認だけを再度行う。配置や migration は繰り返さない。

- 再開と緊急停止では5秒後、まだ旧状態ならさらに30秒後に確認する。閉鎖配置では配置後にも Queue の残量を調べるため、16回の要求上限内で35秒後に1回だけ確認する。
- 再開時はアプリの401、閉鎖・停止時はアプリの403を確認する。Cloudflare 側の403、応答形式の不一致や通信失敗では再確認しない。
- `public_enrollment_check_failed` が出たら、公開入口を確認できていない。再配置の前に設定と稼働版を照合し、Workers Logs で実行時刻の `/v1/enrollments` のステータスと応答した版を確認する。ログの原文やリクエストの内容を転載しない。

### 通常運用を開始する

1. オーナーと対象ビルド、登録と配送を開始する範囲、停止担当を確定する。専用Queueが空で、以前の中継イベントが再送されないことを確認する。必要に応じて旧中継資格情報を取り消し、利用者側の購読とQueueも照合する。[利用開始と停止の手順](https://github.com/twitter-studio/notification-docs/blob/main/docs/operations/public-notification-lifecycle.md)
2. `Public production deployment` を `operation=deploy`、`public_mode=open`、`confirmation=deploy-open:完全SHA` で起動する。試験用の入力は空にする。オーナー本人が `production` Environment を承認する。
3. `public_production_open_deployed` を確認する。Workflowは配置後に登録・配送の設定が両方trueで、healthが200であることを照合する。登録入口には無効なチャレンジを送り、アプリから401が返ることを確認する。実際の登録、所有確認、配送は対象端末で別途確認する。終了後は `PUBLIC_PRODUCTION_DEPLOY_ENABLED=false` に戻す。

ビルド許可リストを外した後、旧版の Workflow は稼働中の設定を事前照合できない。切り戻す場合は、現在の設定を照合できる保護付き配置を準備する。

通常運用への配置runが失敗した場合は、稼働版と両スイッチを確認する。通常運用が反映されていて停止が必要なら、次の手順で緊急停止する。

### 登録と配送を緊急停止する

1. 同じWorkflowを `operation=deploy`、`public_mode=stop`、`confirmation=deploy-stop:完全SHA` で起動する。試験用の入力は空にする。Queueに待機ジョブがある状態でも、オーナーが `production` Environment を承認すると停止構成を配置できる。Worker 設定と単独稼働版の両方に同じ既知の App ID と topic の組が必要。切り替え前は旧 ID、切り替え後は新 ID のまま停止する。
2. `public_production_stop_deployed`、登録403、登録と配送の設定が両方false、試験枠の解除を確認する。停止したWorkerが受け取る再送ジョブは破棄される。切り替え前に始まった処理や、APNsが受理済みの通知は端末へ届く場合がある。Queueの件数と利用者側の状態を確認し、配置有効化変数をfalseに戻す。
