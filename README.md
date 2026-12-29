# WEBドック ― ホームページ健康診断

URLを入れるだけで、会社ホームページのセキュリティ状態を **外から見える範囲** で点検し、総合評価(A〜E)と10項目の診断を表示する無料診断ツール。問い合わせ営業からのリード(見込み客)獲得が目的。

- 入口(無料): 簡易結果(主要3項目)を即表示
- 残り項目は「カルテ」としてフォーム入力(会社名・担当者・メール・電話)後に表示 → 見込み客として記録・営業へ通知
- 公開想定: `https://webdock.stoc-plus.site`(XServer VPS 162.43.32.37)

## 診断11項目(すべて受動的=サイトに攻撃はしない)
1. SSL証明書の有効期限 / 2. HTTPSへの自動転送 / 3. 古い暗号方式(TLS) /
4. セキュリティ用ヘッダー / 5. Cookieの保護設定 / 6. 混在コンテンツ /
7. CMSのバージョン露出 / 8. 古いJavaScriptライブラリ / 9. 外部スクリプトの送信先 /
10. メールのなりすまし対策(SPF/DMARC) / 11. PHPの版(`php`。応答ヘッダー X-Powered-By に出ている場合のみ。追加の通信はしない)

**PHPの版の判定**(2026-10-29時点): 10月公表のPHP2Shell(CVE-2026-109618 / 109619、悪用確認済み)について、公式の修正版は 8.5.12 / 8.4.27 / 8.3.36 / 8.2.35。8.1以前はサポート終了で公式修正なし。版が出ていなければ「判定不可」でスコアに影響しない。判定表は `src/phpVersions.js` だけを直せば更新できる。B2B初回の指摘は `php_eol` / `php_unpatched`(最優先)。診断CSVには末尾に `PHP`(判定)と `PHP版` の列を足している(既存の列順は変えていない)。
**PHPの版の取得元**(見つかった時点で終了。`src/phpProbe.js`): ①トップの X-Powered-By → ②トップの Server ヘッダ内の `PHP/x.y.z`(ここまで追加通信なし) → ③PHPが動的に返すページ1つの応答ヘッダ(WordPressらしければ `/wp-login.php`、そうでなければ `/index.php`) → ④`/phpinfo.php`・`/info.php`(200 かつ本文に `phpinfo()` と `PHP Version x.y.z` の両方があるときだけ「phpinfo公開」=要対応)。追加GETは1サイト最大3回(転送先への通信も1回と数える)・各5秒・本文は先頭256KBまで・転送は同一サイト内のみ。
版が取れなくても、WordPress・PHPSESSID・X-Powered-By: PHP(版なし)・同一サイトの `.php` リンクなどPHPで動く手がかりがあれば「要確認」(`noScore`=点数に入れない、レポートでは「部分的な修正」区分、営業の所見には使わない)。手がかりもなければ「判定不可」。
**古いJavaScriptライブラリの判定**(`checkOldJsLibs`): jQuery / jQuery UI / Bootstrap に加え、AngularJS(1.xはサポート終了)・Vue 2(サポート終了)・moment.js(2.29.4未満)を判定する。版はURL → ファイル先頭4KB → 同一サイトのまとめファイル(autoptimize・bundle.js など。先頭512KBに各ライブラリのバナーを当てる)の順に探し、追加GETは合計3回まで。ライブラリ名は分かるが版が不明なら「要確認」(`noScore`=点数に入れない、レポートは「部分的な修正」区分、営業の所見には使わない、CSVは「—」)、何も見つからなければ「問題なし」(`noScore`)。従来の「判定不可」は出さない。テストは `npm run test:jslibs`。
**行わないこと**: POST・ログイン・攻撃用の文字列・エラーを起こす操作・総当たりのパス探索はしない(公開URLへの通常のGETだけ)。

判定区分: `異常なし / 要注意 / 要精密検査 / 判定不可`(取れない情報は推測で断定しない)

## 安全設計
- **侵入テスト・攻撃は一切しない。** 取得するのはトップページのHTML・ヘッダー・TLS情報・DNSのTXTのみ
- **SSRF対策**: ホスト名を解決し、プライベート/ループバック/リンクローカル/CGNAT/予約済み/IPv4-mapped IPv6 等を全拒否。解決IPに接続を固定(DNSリバインディング対策)。80/443のみ、リダイレクト最大5回で毎回再検査。IP直書き・認証情報付きURL・http(s)以外を拒否。本文2MB・全体15秒上限
- **回数制限**: IP単位 1時間10回、同一ドメインは10分キャッシュ
- **ボット対策**: Cloudflare Turnstile(env設定時)
- UserAgentは正直に名乗る(`WEBDock-Scanner/1.0`)

## セットアップ(開発)
```bash
npm install
npm test          # SSRF・診断ロジックの単体テスト
npm start         # http://localhost:3020  (DB未設定時は ./data/ にファイル保存)
```

## 本番デプロイ(XServer VPS / nginx + PM2)
```bash
# 1) 配置・依存
cd /var/www && git clone <repo> webdock && cd webdock && npm install --omit=dev

# 2) 設定
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"  # → WEBDOCK_SECRET に設定
vi .env   # DB / Turnstile / SMTP を設定

# 3) MySQL(任意・推奨)。テーブルは初回起動時に自動作成
#   CREATE DATABASE webdock DEFAULT CHARACTER SET utf8mb4;
#   CREATE USER 'webdock_user'@'localhost' IDENTIFIED BY '...';
#   GRANT ALL ON webdock.* TO 'webdock_user'@'localhost';

# 4) 起動
pm2 start ecosystem.config.js && pm2 save
```

nginx(抜粋):
```nginx
server {
  server_name webdock.stoc-plus.site;
  location / { proxy_pass http://127.0.0.1:3020; proxy_set_header Host $host; proxy_set_header X-Forwarded-For $remote_addr; }
}
```
→ `certbot --nginx -d webdock.stoc-plus.site` でSSL化。DNSは A レコード webdock → 162.43.32.37。

## 営業・商談版(/sales)
営業がお客様先でその場で見せる商談ツール。無料診断版とは別入口。
- `/sales` … 合言葉(`SALES_PIN`)で保護。営業だけが使う
- URLを入れると**フォームなしで即・全10項目のフルカルテ**を表示(重要度の高い順)
- 「対策をおすすめする項目 N件」を上部に強調表示
- 提案は画面上部のタブで **TOC(訪問)／STOC(オンライン・サイト)** を切替
- 診断記録は `source='sales'` で残る(リードフォームは無し)

### 返信があったときのレポート作成
アウトバウンドの返信で約束している無料の「簡易レポート」を、PDFにして返す手順。
1. https://webdock.stoc-plus.site/sales を開き、合言葉を入力
2. 相手サイトのURLを入力して診断
3. 結果画面の「お客様用レポート(印刷用)」を押す
4. 画面上部で会社名(宛名)を入力して「反映」
5. 「印刷・PDF保存」→ 送信先を「PDFに保存」で保存
6. 返信メールにPDFを添付(レポート内の「制作会社様への確認依頼文」はコピーボタンでも取れる)

※ 同じURLの診断結果は30分間メモリに保持(再読込しても再スキャンしない)。区分の対応表は `src/reportBuckets.js` の `BUCKET_TABLE`。テストは `npm run test:report`。

## 地域による対応会社の振り分け
申込フォームで選んだ都道府県で、対応会社を自動で振り分ける。
- **兵庫県・岡山県・大阪府 → TOC**: 訪問 → UTM/PC PATROL/防犯(現地設置)
- **上記以外(全国)→ STOC**: Zoom商談 → MEO対策付きのサイト制作・リニューアル

対象県は `TOC_PREFECTURES`(カンマ区切り)で変更可。通知先は `TOC_NOTIFY_TO` / `STOC_NOTIFY_TO`(未設定なら `LEAD_NOTIFY_TO`)。カルテのCTA(提案内容・電話番号)も会社別に出し分ける。

## データ
- `webdock_scans`: 診断結果(スコア・判定JSON)
- `webdock_leads`: 申込者(会社名・担当者・メール・電話・**都道府県・対応会社(TOC/STOC)**・対象ドメイン・診断ID)
  - 申込時に対応会社の通知先へメール通知
  - **TODO(次段階)**: このleadsを、TOCはTOC営業管理・STOCはSTOC営業管理の見込み客一覧へ連携(STOCのreport_leadsと同方式)

## 次段階の構想
- 精密検査(有料): ドメイン所有確認(DNS TXT)+同意取得済みサイト限定で、能動的な診断を提供
- TOC営業管理への見込み客自動登録・閲覧トラッキング

## 一括診断(問い合わせ営業用)
営業DBから書き出した店舗リストを、既存の10項目診断で順番に点検し、問い合わせフォーム用の文面つきCSVを作る。公開情報だけを見るので、サイトへの侵入や攻撃は行わない。

### 1. 入力リストを作る(サーバー上)
```
mysql stoc_sales -B -e "SELECT id AS store_id, name, website_url AS url, prefecture, category FROM stores WHERE inquiry_url_confirmed=1 AND website_url IS NOT NULL AND website_url<>'' AND status NOT IN ('失注','契約')" > /var/www/webdock/data/targets.tsv
```
タブ区切り(1行目は列名)。CSVも可。`NULL` と空欄は空として扱う。列名は `store_id|id|店舗ID`、`name|店名|会社名|shop_name`、`url|website_url|ウェブサイト`、`prefecture|都道府県`、`category|業種` に対応。

### 2. 実行する
```
nohup node cli/batch-scan.js --in data/targets.tsv --out data/result.csv --resume &
tail -f nohup.out
```
- `--concurrency 5`(同時実行数)、`--limit N`(先頭N件だけ)、`--template west|east|auto`(auto=都道府県で西/東を自動選択)
- 終わった行から順に追記される。中断(Ctrl+C / kill -INT)しても完了分は残り、`--resume` を付けて再実行すると出力済みの store_id を飛ばして続きから進む。`--resume` なしだと上書き。
- 同じドメインは1回だけ診断して結果を使い回す。1サイト45秒でタイムアウト。
- 進捗は20件ごとに「[完了/全体] 送信推奨 n件 / エラー m件 / 残り約X分」と表示。
- 出力は `result.csv`(UTF-8 BOM付き・Excelで開ける)と、診断の全項目を含む `result.csv.jsonl`。

### 3. 出力列の意味
- `store_id` `店名` `都道府県` `業種` `URL`: 入力そのまま。`ドメイン`: wwwを除いたホスト名
- `判定`: 総合評価 A〜E(診断不能は空)。`点数`: 総合点
- `証明書` `https転送` `暗号方式` `ヘッダー` `Cookie` `混在` `CMS露出` `JSライブラリ` `外部スクリプト` `なりすまし対策`: 10項目の判定(PHPは末尾の `PHP` 列)。A=問題なし、C=要注意、D=要対策、—=確認不能
- `指摘種別`: 文面に使う指摘1点(https / dmarc / old_parts / headers / mixed)。優先順はこの順で、該当なしは空
- `指摘` `困ること`: 文面に差し込む文言
- `送信推奨`: はい=指摘があり総合判定がC・D・Eのもの。いいえ=送らない
- `本文`: 送信推奨が「はい」の行だけ、問い合わせフォームにそのまま貼れる文面
- `エラー`: 診断できなかった理由(URLなし等)。`診断日時`: 日本時間

### 4. 文面の編集
`templates/` のファイルを編集する(再実行で反映)。
- `findings.json`: 指摘ごとの「指摘」「困ること」の文言
- `outreach-west.txt` / `outreach-east.txt`: 西日本・東日本の本文。`{会社名}` などの `{}` 部分が差し込み項目
- `outreach-config.json`: 差出人会社・担当者名・電話・所在地・実績(`所在地`は `【所在地】` のままなので要入力。`実績` が空なら該当行は自動で消える)

テスト: `npm run test:batch`(ネットワーク不要)

### 5. 工場・建設向けの問い合わせ文面(B2B)
建設・製造・自動車整備の会社向けに、初回の問い合わせ文面(標準と短縮)と件名をつけて診断する。`--template b2b`。
```
# 倉庫から直接(WH_DB_* が必要。先に sql/warehouse_migrate_003.sql / 004.sql / 005.sql を適用)
node cli/batch-scan.js --source warehouse --prefecture 兵庫県 --main-category 製造,建設 --exclude-large --form-found \
  --template b2b --limit 2000 --out data/b2b_scan.csv

# 倉庫から取り出したCSV(Shift_JIS・11列)をそのまま使う場合
node cli/batch-scan.js --in data/promote_20261025.csv --template b2b --out data/b2b_scan.csv
```
- 倉庫の絞り込み: `--prefecture` `--main-category`(主業種のLIKE・カンマ区切り) `--exclude-large` `--small-only` `--form-found` `--limit`。「営業お断り」の記載があったフォーム(`form_no_sales=1`)は自動で外す。
- クレーム登録店の除外: STOC営業管理でクレーム登録された会社(`sales_logs.call_result='クレーム'`、または `store_flags` の未解除の「クレーム」フラグ)には営業をかけない。`--source warehouse` は `stoc_store_id` で営業管理と突き合わせて必ず外し、「クレーム登録で除外: N」を表示する(営業管理に未登録の店は対象外=通す)。DB名は既定 `stoc_sales`(`STOC_DB_NAME` で変更可)。倉庫DBユーザーに営業管理の読み取り権限がないと、黙ってスキップせず中止してエラーを出す。次を root で一度実行しておく(ユーザー名・ホストは `WH_DB_USER` に合わせる)。`warehouse-promote` は営業管理に未登録(`stoc_store_id IS NULL`)の店だけを出すので追加の除外は不要。
```
GRANT SELECT ON stoc_sales.sales_logs TO 'stoc_wh'@'localhost';
GRANT SELECT ON stoc_sales.store_flags TO 'stoc_wh'@'localhost';
```
- `--subject 1|2|3` で件名を固定(省略時は store_id で3種を巡回)。`--max-chars N` で、標準本文がN文字を超える行は短縮本文を使う(短縮も超えるなら「送らない:文字数超過」)。
- 初回に使う指摘は `templates/findings-b2b.json`(混在→https転送→証明書(期限切れ/30日以内)→古いJSライブラリ→CMS露出→ヘッダー→古いTLSの順)。Cookie・外部スクリプト・メールは初回には使わない。使える指摘がなければ「送らない:初回に使える指摘なし」。
- 末尾に追加される列: `業種区分` `件名` `本文文字数` `短縮本文` `使用本文`(標準/短縮) `問い合わせURL` `画像認証` `営業お断り`。`本文` は標準本文。
- 文面は `templates/outreach-b2b.txt` / `outreach-b2b-short.txt` / `outreach-b2b-subjects.txt`、差出人は `outreach-config.json`。
- 管理画面(`/admin/warehouse` の「取り出し」→ 工場・建設用)の「診断して文面も作る」ボタンで同じ処理を実行できる(同時5件・結果は `b2b_scan_<日時>.csv`)。1サイト1〜3秒で、2,000サイトでおよそ1時間前後。
- 「取り出し」画面の工場・建設用の主業種は、業種グループ(工場・製造・建設/エステ・健康系/美容室・ネイル・まつげ/リフォーム・建築系/飲食)のレ点を選ぶだけで入る(定義は `src/industryGroups.js`)。グループにない業種は「追加のキーワード」欄に足す。選んだグループと追加キーワードはサーバー側で重複なしに合成して `--main-category` に渡す(何も選ばず空のときは今までどおり工場・製造・建設)。
- 「取り出し」画面の条件(県・業種グループ・追加キーワード・規模・上限・送り方・日数など)は、ジョブを始めるたびにサーバー側へ保存する(ジョブの記録と、最後の条件を `data/export_last_form.json`。`WAREHOUSE_LAST_FORM_FILE` で変更可)。ブラウザの「戻る」や `/export` を開き直すと前回の条件が入り(「初期状態に戻す」は `/export?reset=1`)、ジョブ画面の「この条件で取り出し画面に戻る」(`/export?from=<ジョブID>`)でそのジョブの条件を復元する。電話営業リストのフォームは対象外。
- 営業お断りの検出: `node cli/find-forms.js --source warehouse ...` がフォームのページ(とトップ)の「営業お断り」の記載を `form_no_sales` に記録する。`warehouse-promote --form-found` も該当店を外し「営業お断りで除外: N」を表示。列がない(`sql/warehouse_migrate_004.sql` 未適用)ときは警告を出して絞り込みをスキップする。

#### 5-1b. 単一本文で送る(標準・推奨。結果がSTOC営業管理へ戻る)
全社同じ本文を1回の送信で送り、会社ごとの違いは送信ツールの差し込みタグで入れる方式。`--single-out <フォルダ>` を付ける(`--template b2b` のみ。`--group-out` とは併用不可。`--out` は省略可)。

```
node cli/batch-scan.js --source warehouse --prefecture 兵庫県 --main-category 製造,建設 --form-found \
  --template b2b --limit 2000 --single-out data/b2b_20261026 [--dry-run-stoc]
```
- 営業管理(STOC)に登録済みの会社(倉庫の `stoc_store_id` あり)だけが対象。未登録は「営業管理に未登録」で除外。クレーム・営業お断り・画像認証・フォームURLなし・指摘なしの除外は従来どおり。
- **STOCバッチの登録**: 診断のあと、STOC営業管理(`stoc_sales`)に `sender_YYYYmmdd_HHMMSS_xxxx` 形式のバッチを登録し(`inquiry_export_batches` / `inquiry_export_items`、`stores.exported_at` / `export_count` の更新まで1トランザクション)、そのコードを宛先CSVの7列目に入れる。送信ツールはこのコードと1列目(送信先URL)で結果をSTOCへ戻す。1バッチは最大5000社(超えたら複数バッチ)。`--dry-run-stoc` を付けるとDBには書かず、コードは `DRYRUN`(仮)になる(結果は戻らない。試し用)。`STOC_EXPORT_USER_ID`(任意)で `exported_by` を指定、`STOC_DB_NAME`(既定 `stoc_sales`)でDB名を変更。明細の `website_url` には送信先URL(フォームURL)を入れる(結果の突き合わせは `batch_code` + `website_url` で、送信ツールは1列目の送信先URLを返すため。2026-10-26 実送信で確認)。店舗のサイトURLに戻すときは `STOC_ITEM_WEBSITE_URL=site`。
- 書き込み権限は**診断を始める前に**確認し、足りなければ中止して次のGRANTを表示する。root で一度実行しておく(ユーザー名・ホストは `WH_DB_USER` / `WH_DB_HOST` に合わせる):
```
GRANT SELECT, INSERT ON stoc_sales.inquiry_export_batches TO 'stoc_wh'@'localhost';
GRANT SELECT, INSERT ON stoc_sales.inquiry_export_items TO 'stoc_wh'@'localhost';
GRANT SELECT ON stoc_sales.stores TO 'stoc_wh'@'localhost';
GRANT UPDATE (exported_at, export_count) ON stoc_sales.stores TO 'stoc_wh'@'localhost';
```
- **診断前の除外**(倉庫から選ぶ段階で外すので診断の時間もかからない。件数は `まとめ.txt` の「診断前に除外した会社」と `result.json` の `preExcluded` に出る。`--limit` は除外のあとに数える):
  - 「WEBドック送信済み・送信予定」: STOC営業管理で `inquiry_export_batches.filter_json` の `source` が `webdock_b2b` のバッチに、1回でも入っている店(`inquiry_export_items.store_id`。`send_status` は問わない)。再送信のオプションはない。読めなければ中止する(二重送信を防ぐため)。
  - 注意: 誤って旧MEO文面で送った明細に `approach_label = 'MEO文面で送信(誤)'` を付けると(SQLで更新)、その明細はWEBドック送信済みに数えず除外しない(あとでWEBドック文面を送れる)。
  - 「除外ドメイン指定」: `rules/b2b_exclude_domains.txt`(1行1ドメイン・`#` でコメント)。サイトのホスト名がそのドメインと同じ、または `.<ドメイン>` で終わる(サブドメイン・`www.` 付きも)会社を外す。初期値は `autozam.jp` と `bunsen-kk.co.jp`。
  - 「チェーン・共通ドメイン」: サイトのホスト名(`www.` 除去・小文字)を、倉庫(全都道府県)の3店舗以上が使っている会社。`shops.site_host` 列を使うため、**移行 `sql/warehouse_migrate_005.sql` の適用と `node cli/warehouse-sitehost.js` の実行が必要**(下記)。列がないときは警告を出してこの除外だけスキップする。
  - 大きな会社は従来どおり `size_class`(`--exclude-large` / `--small-only`)で外す。
- 出力(`<フォルダ>/`):
  - `send_<バッチコード>.csv`: **送信ツール用**(UTF-8 BOM付き・9列・位置固定)。ヘッダーは `送信先URL,会社名,,レポートURL,業種,評価・口コミ,STOCバッチコード,電話番号,住所`。1=問い合わせフォームURL / 2=会社名 `[company]` / 3=指摘の一文 `[name]`(ヘッダーは空欄のまま。1社ごとの指摘がここに入る) / 4=ドメイン(`www.` 除去)`[param1]` / 5=閲覧者の文言(業種区分から)`[param2]` / 6=`評価4.2(口コミ15件)`(STOCと同じ書式・なければ空)`[param3]` / 7=バッチコード / 8=電話番号(STOCと同じ優先順) / 9=住所。
  - `本文.txt`: 全社共通の本文。`[company]` `[name]` `[param1]` `[param2]` はそのまま残す。差出人は `templates/outreach-config.json` から。
  - `確認用.csv`: `store_id,stoc_store_id,会社名,ドメイン,業種区分,指摘,一文,送信先URL,電話番号,住所,バッチコード`
  - `まとめ.txt`: 指摘別・除外理由別の件数、本文の文字数(典型的な値で置換)、送信前の確認事項
  - `result.json`: 管理画面用(登録したバッチコードなど)
- 指摘の一文は `templates/findings-b2b.json` の `一文`。業種区分は 整備 → 医療 → 製造 → 建設 → 美容 → 飲食 → その他の順で判定し、閲覧者の文言は `src/outreach.js` の `AUDIENCE`。
- 管理画面の「診断して文面も作る」はこの方式(`--single-out <書き出しフォルダ>/b2b_<日時>/`)を使う。終了後の作業画面に、本文(コピーボタン)・送信ツール用CSV・確認用・まとめのダウンロードと、登録したSTOCバッチコードが出る。**最初の100社は送る前に人が確認する。**

#### 5-1b2. 入力元「送信成功済みの店(営業管理・全業種)」(`--source stoc-sent`)
営業管理(`stoc_sales.stores`)で `inquiry_form_result='成功'` の店(業種不問・取り込み不要)から選ぶ。送信ツールで実際に送れたフォームなので、フォーム探しは要らない。`--template b2b --single-out` と一緒にだけ使える。
```
node cli/batch-scan.js --source stoc-sent --template b2b --single-out data/b2b_20261026 \
  (--prefecture 兵庫県,大阪府 | --nationwide) [--category-like ラーメン,美容] [--exclude-category-like 病院] [--min-days-since-sent 14] --limit 2000
```
- 県を選ばないときは `--nationwide`(全国)を明示する(うっかり全国で動かさないため。管理画面も同じ)。順番は最終送信が古い店から。
- 送信先URLは営業管理と同じ優先順: 手入力URL → 送信成功URL → 有効な候補URL(成功回数が多い順・試行回数が少ない順) → ウェブサイトURL。
- 診断前に外すもの(件数は まとめ.txt): クレーム登録 / 営業管理で失注・契約 / 最終送信から日が浅い(`--min-days-since-sent`、既定14日) / WEBドック送信済み・送信予定 / 除外ドメイン / チェーン・共通ドメイン(営業管理)(営業管理の全店で同じホストが3店以上)。
- 営業管理に画像認証の列はないので、画像認証での除外はしない。管理画面は取り出し画面の「送信成功済みの店(営業管理・全業種)」(県または「全国」、上限2000、日数14、病院を除く=既定ON、専用ページ=既定OFF)。


#### 5-1b3. 送信リストだけ作る(診断なし・倉庫から直接。`--direct --no-scan`)とお店発見伝用の [param3]
- 送信用CSVは9列。6列目(`[param3]`)には、ふつう `評価4.2(口コミ15件)` が入る(なければ空)。
- **お店発見伝の無料掲載の案内**では、管理画面の「取り出し」で「お店発見伝用([param3] に店IDを入れる)」にチェックして「送信リストだけ作る」を押す(CLIは `--param3-shop-id`)。6列目には評価・口コミの代わりに、倉庫の店ID(`stoc_master.shops.id`)から作った `w123` が入る。店IDが取れない店は空欄になり、件数が `まとめ.txt` に出る(ふつうは0社)。
- 送信ツールの本文には、申込URLを次のように書く。申込がどの店から来たかが `id` で自動でわかる。
```
https://omiseni-go.jp/free-listing?src=f1201-tky&id=[param3]
```
- 「送信リストだけ作る」でだけ効く(ほかのモードに `--param3-shop-id` を付けるとエラー)。「送れる件数を数える」では無視する。チェックなしのときの出力は今までと同じ。まとめ.txt・result.json・作業画面には、チェックありのときだけ「[param3] = 店ID」と出る。

#### 5-1c. サイトのホスト名の列(移行005)とバックフィル
`shops.site_host`(サイトのホスト名。`www.` 除去・小文字)と索引 `idx_site_host` を足す。何度実行しても安全。約250万行への索引追加には数分かかることがある。
```
mysql < sql/warehouse_migrate_005.sql          # 列と索引を追加
node cli/warehouse-sitehost.js                 # 既存行の site_host を埋める(10000行ずつ。途中で止めても再実行で続きから)
```
- オプション: `--chunk N`(1回の行数)/ `--recompute`(値のある行も計算し直す)/ `--dry-run`(書かずに件数だけ)。URLからホスト名を取り出せない行は空文字を入れて処理済みにする。
- 以降の `node cli/warehouse-import.js` は新規・更新行の `site_host` を自動で入れる(列がなければ警告して従来どおり)。既存の `website_url` が埋まっている行は、バックフィルで直す。
- テスト: `npm run test:exclude`

#### 5-1d. 御社専用ページ付きで送る(`--with-page`。単一本文のみ)
会社ごとに短い専用ページ(`https://webdock.stoc-plus.site/r/<10文字>`)を作り、メール(問い合わせ文)の中にそのURLを入れる方式。受け取った人はページで確認結果を見て、ボタンで「詳しい簡易レポート」を希望できる。**ボタンを押すとSTOC営業管理の見込み客に入り、ページを開いたことも記録される。**

```
node cli/batch-scan.js --source warehouse --prefecture 兵庫県 --main-category 製造,建設 --form-found \
  --template b2b --limit 2000 --single-out data/b2b_20261026 --with-page [--dry-run-stoc]
```
管理画面では「取り出し」→ 工場・建設用 /送信成功済みの店 →「御社専用ページのURLを入れる」(どちらも既定でON)のまま「診断して文面も作る」。

- 送信CSV(9列)の4列目 `[param1]` がページのURL、3列目 `[name]` の一文は「御社サイト(ドメイン)を確認したところ、…」(ドメインは一文の先頭に移る)。本文は `templates/outreach-b2b-single-url.txt`(差出人・返信先は `outreach-config.json`)。STOCの明細 `report_url` にも同じURLを入れる。`--dry-run-stoc` のときはページを作らず、URLは仮(まとめ.txtに明記)。
- ページは STOC登録(バッチ)の直前に作り、登録に失敗したら作ったページを消す。ページの表は `stoc_master.webdock_pages`(移行006)。
- 公開ページ `/r/<token>`(ログイン不要): トークンは英数字10文字(約59ビット)のみ受け付け、それ以外は404。`noindex`(meta と `X-Robots-Tag`)・外部スクリプトなし(CSP)・IPごとの軽いレート制限(閲覧90回/10分・申込20回/時)。内容は「{会社名} 御中」・対象サイト・確認日・主な指摘(一文)・「確認をおすすめする項目」(要確認・要対応を同じ言い方で)・「問題が見つからなかった項目: N件」・点検の範囲・申込フォーム(担当者名・メール=必須、電話・ひとこと=任意)。申込フォームは署名つき(`WEBDOCK_SECRET` の HMAC。1日を過ぎると無効)と、見えない罠の欄(ハニーポット)つき。
- 「今後の案内は不要」リンク → 確認ページ → 停止を記録。
- **見せ方の版(A/B)**: 専用ページは、トークンから決まる2つの版が半々で出る(`sha256(token)` の先頭1バイトの偶奇。DBに持たなくても同じページは常に同じ版)。`titles` = 主な指摘は全文、ほかの確認項目は題名だけ+「詳しい内容・優先順位・確認依頼文は簡易レポートで」の注記 / `full` = 題名+要約(従来どおり)。どちらも直し方の文は出さない。緊急時は `.env` の `PAGE_VARIANT_FORCE=titles|full` で全ページを固定できる(再起動が必要)。
- **版の記録(移行007)**: `mysql < sql/warehouse_migrate_007.sql` で `webdock_pages.variant` を追加(何度実行しても安全。未適用でもページは動き、版の記録だけ飛ばす)。人が開いたとき・申し込んだときに控え、管理画面「専用ページ」に版ごとの 開かれた/申込/申込率 と一覧の「版」列が出る。STOCの履歴メモ(`sales_logs`)の末尾には「(表示:titles|full)」が付く(`report_inquiries` には入れない)。既存の行は列がNULLのままで、開かれたときに入る。
- **倉庫から直接送る準備(移行010)**: `mysql < sql/warehouse_migrate_010.sql` で、倉庫の送信履歴 `stoc_master.webdock_sends`・バッチ `webdock_send_batches` と、`webdock_pages` の `origin`(stoc/warehouse。既存の行は stoc)・営業管理への登録の記録列を追加(何度実行しても安全)。この移行だけでは動きは変わらない。
- **営業管理経由の出力の比較テスト**: `npm run test:golden` が、`buildSingleFiles` の出力一式(送信CSV・確認用・本文・まとめ・result.json)とSTOC登録・ページ作成に渡す値を `test/fixtures/single_stoc_golden/` と1文字ずつ比べる(文面は同じフォルダの templates の写しを使う)。営業管理経由の出力を意図して変えたときだけ `UPDATE_GOLDEN=1 npm run test:golden` で作り直す。
- **STOC営業管理との照合の部品**は `src/stocMatch.js`(電話番号の総当たり・店名+住所)。取り出しCSV(`cli/warehouse-promote.js`)はここから同じ関数を使う。`{ withIds: true }` で作った索引は一致したSTOCの店IDとステータスも持つ(`matchShop`)。テストは `npm run test:stocmatch`。
- **倉庫から直接送る(`--direct`。営業管理に入れない)**: `node cli/batch-scan.js --source warehouse --template b2b --single-out <dir> --direct --prefecture 大阪府,京都府 [--min-days-since-sent-wh 60] [--dry-run] [--limit N]`(管理画面の「診断して文面も作る」→ 送り方「倉庫から直接」でも同じ)。専用ページ付き(`origin=warehouse`)。バッチコードは `whd_YYYYMMDD_HHmmss_xxxx`、送ったことは倉庫の `webdock_sends` / `webdock_send_batches` だけに `pending` で記録し、**営業管理(stoc_sales)には書き込まない**(読むだけ)。事前に `sql/warehouse_migrate_010.sql` を適用。`--dry-run` は倉庫にも何も書かない試し。計画は `docs/plan-wh-direct.md`。
  - **対象外の県**: 兵庫・岡山・徳島・香川・愛媛・高知は営業管理経由に限る(管理画面では選べず、CLI では診断前にエラー)。
  - **診断前の除外の順**: 営業お断り・閉業 → クレーム(営業管理と紐付いた店)→ 倉庫の送信履歴で N 日以内(既定60日。`pending` も送信済みに数える)→ 倉庫の専用ページで配信停止 → 除外ドメイン・チェーン → 営業管理の店と照合して、失注・契約・クレーム・WEBドック送信済み・配信不要の店(照合は電話・店名+住所・倉庫の行の営業管理の店ID)→ フリーダイヤル・ナビダイヤルだけで一致した店は「要確認」として送らず、`要確認_freedial.csv` に出す。理由ごとの件数は `まとめ.txt` に出る。
  - **同じ問い合わせフォーム・お店発見伝の除外**(理由と件数は `まとめ.txt` と `result.json` の `preExcluded`。上の今までの除外のあと・`--limit` の前にかける。再送用 `--only-failed` でも効く):
    - 「同じ問い合わせフォームへ送信済み(日数以内)」: N日以内(`--min-days-since-sent-wh`)に `pending`・`success` で送ったフォーム(`webdock_sends.form_url_key`)と、送信先URLが同じ店。違う店IDでも外す。末尾の `/`・ホスト名の大文字小文字の違いは同じとみなす(`http`/`https` や `www.` の有無は別のフォーム扱い)。
    - 「配信停止した店と同じ問い合わせフォーム」: 専用ページで配信停止した店へ送ったフォームと、その店の `shops.form_url`。期間は問わない。
    - 「お店発見伝に登録済み」: `omiseni_listing_requests` に `shop_id` がある店。期間は問わない。**送信リストだけ作る・件数確認だけ**(診断つきの送信では外さない)。表がない(移行015が未適用)ときは警告して続ける。倉庫DBユーザーに `stoc_master.omiseni_listing_requests` の SELECT が必要(`stoc_master.*` の権限があれば追加は不要)。
    - フォームの2つは、営業管理経由の送信でも、行に送信先URLがあれば効く。
  - テストは `npm run test:direct`(偽の接続。営業管理への書き込みSQLが出ないことも確かめる)。送信結果の取り込みは今後の機能。
  - **営業管理経由の送信でも二重送信を防ぐ**: 営業管理経由(`--single-out`)の診断前の除外に、倉庫から直接送った店(`webdock_sends` の `shop_id` → `shops.stoc_store_id` が一致する店。N日以内・既定60日・`--min-days-since-sent-wh` で変更)と、倉庫の専用ページで配信停止した店(`webdock_pages.opt_out_at`)を追加。除外が増えるだけの変更で、理由と件数は `まとめ.txt` に出る(0件なら今までと同じ出力)。移行010が未適用(表がない)ときは警告してこの除外だけ飛ばす。PR-2 と同じ日に本番へ出すこと(PR-2 だけだと、直接送った店が後で営業管理経由でもう一度送られるおそれがある)。

**STOC営業管理との対応**(`src/pages.js`。MEOレポートの `/report/<token>` と同じ表・列に書くので、STOCの画面に同じように出る)

| 動き | 書き込み先(`stoc_sales`) | 参照したSTOC側の処理 |
|---|---|---|
| ページを開く(人らしいアクセスのみ) | `store_report_views`(report_id, store_id, ip_address, user_agent, referer)に1行、`store_reports.view_count`+1・`last_viewed_at` | `StoreReportController::show` |
| 画面の操作(スクロール・タップ) | その閲覧行の `last_activity_at`・`view_duration_seconds`・`max_scroll_percentage` | `ReportViewApiController::update` |
| 「詳しい簡易レポートを希望する」 | `report_inquiries`(store_id, report_id, name, phone, preferred_time, inquiry_type=`consultation`, ip_address, email)に1行。閲覧行を `reached_cta`/`cta_clicked`/`cta_action='consultation'` に。`sales_logs` に履歴メモ(`legacy_rep_name='WEBドック'`・メモの先頭に【WEBドック】・担当者名/メール/電話/ひとこと/ドメイン/バッチ) | `ReportInquiryController::submit`、`ReportLeadController`(一覧は閲覧・申込の表から作る) |
| 「今後の案内は不要」 | `sales_logs` に `call_result='クレーム'`(メモ「【WEBドック】…今後の案内は不要」) = 問い合わせ営業・AIダイアラーから外れる | `CallVocabulary::CLAIM` / `notClaimSql` |

- STOCの見込み客一覧(`/report-leads`)では「相談・受取希望」に出る。`store_reports` の行がない店は初回の閲覧/申込のときに作る(STOC側の `token` は長い乱数で、お客様には出さない。STOCの一覧からその「レポート」リンクを開くと、MEOのレポートページが開く点に注意)。STOCの閲覧判定(`ReportViewClass`)は、画面の操作が届いた閲覧を「人」とみなす。メールの自動巡回(操作が届かない)は「不確実」のままになり、`cli/classify_report_views.php` の判定とAIダイアラーの優先判定に、MEOの閲覧と同じ扱いで効く。
- **数えないアクセス**: User-Agent に bot/crawl/spider/preview/curl 等を含むもの、HEAD は `bot_view_count` に分けて数え、STOCには書かない(メールの自動確認・プレビュー対策)。それ以外は閲覧に数え、`human_at`(画面の操作が届いた最初の時刻)で人らしさを見分ける。管理画面「専用ページ」に閲覧・操作・申込・STOC連携の状態が出る。
- STOCへ書けなかったときも申込は受け付ける(内容は `webdock_pages.lead_contact` と通知メールに残り、管理画面に「未登録」と出る)。通知先は `STOC_NOTIFY_TO`(なければ `LEAD_NOTIFY_TO`)、SMTP未設定ならログのみ。
- 配信不要の店(`opt_out_at`)は、次回以降の batch-scan の診断前に「専用ページで配信不要の申し出」として外れる(STOCのクレーム除外と二重)。

**VPSでの手順(初回のみ)**
```
cd /var/www/webdock && git pull && npm install --omit=dev
# 1) 移行(何度実行しても安全)
mysql < sql/warehouse_migrate_006.sql
# 2) 権限(root。ユーザー名・ホストは WH_DB_USER / WH_DB_HOST に合わせる。足りないと診断を始める前/サーバー起動時に、下の文を日本語メッセージで表示して止まる)
mysql -uroot <<'SQL'
GRANT SELECT, INSERT, UPDATE, DELETE ON stoc_master.webdock_pages TO 'stoc_wh'@'localhost';
GRANT SELECT, INSERT ON stoc_sales.store_reports TO 'stoc_wh'@'localhost';
GRANT UPDATE (view_count, last_viewed_at) ON stoc_sales.store_reports TO 'stoc_wh'@'localhost';
GRANT SELECT, INSERT ON stoc_sales.store_report_views TO 'stoc_wh'@'localhost';
GRANT UPDATE (last_activity_at, view_duration_seconds, max_scroll_percentage, reached_cta, cta_clicked, cta_action, cta_action_at) ON stoc_sales.store_report_views TO 'stoc_wh'@'localhost';
GRANT INSERT ON stoc_sales.report_inquiries TO 'stoc_wh'@'localhost';
GRANT INSERT ON stoc_sales.sales_logs TO 'stoc_wh'@'localhost';
GRANT SELECT ON stoc_sales.stores TO 'stoc_wh'@'localhost';
SQL
# 3) .env: WH_DB_*(すでにあれば不要)と WEBDOCK_SECRET(必須・変更するとフォームの署名が無効になる)。
#    PUBLIC_BASE_URL は既定 https://webdock.stoc-plus.site なので、ドメインが違うときだけ設定
pm2 restart webdock   # 起動ログに [pages] の警告が出なければ権限OK
```
- nginx は追加不要(`/r/` は既存の `location /` がそのままNode(3020)へ渡す。`proxy_set_header X-Forwarded-For $remote_addr;` が閲覧のIPに使われる)。
- STOC側の既存GRANT(`inquiry_export_batches` / `inquiry_export_items` / `stores` / `sales_logs` の SELECT など)は引き続き必要。`sales_logs` は SELECT(クレーム除外の読み取り)に加えて INSERT が必要になる。
- `store_reports` / `store_report_views` / `report_inquiries` の作成SQLはSTOCのリポジトリにない(列は STOC の `StoreReportController` / `ReportViewApiController` / `ReportInquiryController` が使うものに合わせた)。`sales_logs` の `user_id` が NULL 不可の環境では、履歴メモの INSERT が失敗し「STOC未登録」になる(その場合は教えてください)。
- テスト: `npm run test:pages`

#### 5-2. グループ別に送る(旧方式。STOCへ結果が戻らないため通常は使わない)
問い合わせの送信ツールが「1回の送信=全社まったく同じ本文」しか送れない場合は、`--group-out <フォルダ>` を付ける。各社に選ばれた指摘(1社1つ)ごとにグループ分けし、グループごとに固定の本文・件名・宛先CSVを作る。本文・件名・CSVには会社ごとの値は入らず、会社名とドメインは送信ツールの差し込み(差込)タグで入れる(下記)。
```
node cli/batch-scan.js --source warehouse --prefecture 兵庫県 --main-category 製造,建設 --exclude-large --form-found \
  --template b2b --limit 2000 --group-out data/b2b_20261025        # --out は省略可(省略時は <フォルダ>/scan_all.csv)
```
`--group-out` は `--template b2b` のときだけ使える。`--out` も併記すれば従来の1社1行CSVもそのまま出る。
- グループ(優先順): `mixed` → `https_redirect` → `cert_expired`(期限切れ) → `cert_soon`(30日以内) → `js_libs` → `cms` → `headers` → `tls_version`。1社は最優先の1グループにだけ入る。
- 出力(0社のグループは作らない):
  - `group_<グループ>_<件数>件.csv`: **送信ツール用**(STOC営業管理の書き出しと同じ9列・位置固定・UTF-8 BOM付き)。1行目は `送信先URL,会社名,,レポートURL,業種,評価・口コミ,STOCバッチコード,電話番号,住所`(http で始まらないので送信ツールは読み飛ばす)。1列目=問い合わせURL、2列目=会社名(`[company]`)、3列目=空欄、4列目=ドメイン(`www.` 除去。`[param1]`)、5列目=業種(`[param2]`)、6列目=空欄(`[param3]`)、7列目=バッチコード `WD-<グループ>-<YYYYMMDD>`(例 `WD-CERT-EXPIRED-20261025`)、8列目=電話番号、9列目=住所。7〜9列目は差し込まれず、結果の記録用(STOCの取り込みは電話番号で突き合わせる)。
  - `group_<グループ>_<件数>件_確認用.csv`: 送信前に人が見る用。列は `store_id,会社名,ドメイン,都道府県,業種区分,URL,問い合わせURL,画像認証,電話番号,住所`(UTF-8 BOM付き)
  - 送れない会社はグループに入れず、`まとめ.txt` に理由別の件数を出す: 問い合わせURLなし=「送信先URLなし」、画像認証あり(送信ツールが解けない)=「画像認証あり」
  - `group_<グループ>_本文.txt` / `group_<グループ>_本文_短縮.txt`: そのグループ全社に送る固定本文(標準/短縮)
  - `group_<グループ>_件名.txt`: 件名3候補(2番目は `「[param1]」の設定確認に関するご連絡` で、ドメインのタグが入る)
  - `まとめ.txt`: 優先順のグループ別の件数・標準/短縮の文字数、「送らない」会社の理由別件数、注意書き
- 手順: グループごとに1回ずつ送信ツールを動かす(CSV=宛先、本文=そのグループの本文)。**最初の100社は送る前に人が確認する。** 送る前に `まとめ.txt` を確認する。
- 本文は `templates/outreach-b2b-group.txt` / `outreach-b2b-group-short.txt`、件名は `outreach-b2b-group-subjects.txt`。使える差し込みは `{差込:会社名}` `{差込:ドメイン}`(送信ツール用の差し込みタグに置き換わる)と `{指摘}` `{困ること}` `{確認月}`(例:2026年10月)と `outreach-config.json` の項目だけ。指摘の文言は `findings-b2b.json`(`cert_soon` は `cert_expiring` の文言)。
- **差し込み(差込)**: 既定のタグは送信ツールの記法で、会社名=`[company]`、ドメイン=`[param1]`。本文の先頭は `[company] ご担当者様`、本文中に `「[param1]」`、件名にも `[param1]` が入る。
- **タグの記法を変える**: 送信ツールのタグが `[company]` `[param1]` 形式でないときは `templates/outreach-config.json` の `差し込みタグ` を書き換える(例: `"差し込みタグ": { "会社名": "%company%", "ドメイン": "%domain%" }`)。1回だけ変えるなら `--merge-tags '{"会社名":"%company%","ドメイン":"%domain%"}'`(JSON。設定ファイルより優先)。本文・件名ファイルの `{差込:会社名}` `{差込:ドメイン}` がその文字列に置き換わって出力される。管理画面からは設定できないので設定ファイルを使う。
- 管理画面の「診断して文面も作る」は `--group-out <書き出しフォルダ>/b2b_<日時>/` も自動で付ける。終了後の作業画面に、グループごとの送信ツール用CSV・確認用CSV・件名・本文のダウンロードと、本文の表示+「コピー」ボタンが出る(「取り出し」画面の一覧からもあとで取れる)。

テスト: `npm run test:b2b`

## 問い合わせフォーム事前調査(フォーム探し)

営業先の公式サイトを通常の訪問者と同じように見て(トップページ+問い合わせページ候補を最大3つ、1サイト最大4ページ)、問い合わせフォームの有無とURL、公開されているメールアドレス(mailto等)、InstagramプロフィールURLを記録するバックグラウンド処理です。送信時間帯に関係なくいつでも動かせます。**フォームの送信・入力は一切しません**(ページを取得して読むだけ)。取得は既存の安全な取得処理(`src/safeFetch.js`)を使うため、URL・IPの安全規則もそのまま適用されます。robots.txtで禁止されている候補ページは取得しません。

結果は営業DB(`stoc_sales`)の既存テーブルに書き込みます。
- `store_contact_channels`: `inquiry_status`(`url_found` / `no_form`)、確認日時、メール・Instagramの発見状況。`sent` `confirmed` `failed` は上書きしません。
- `contact_channel_candidates`: 見つかった問い合わせURL(`inquiry_url`)とメール(`email`)を `source='finder'` で追加。以前finderが記録した別URLは `is_active=0` にします(他の登録元の行は触りません)。

### 1. 権限を絞ったDBユーザーを作る

```sql
CREATE USER 'stoc_finder'@'localhost' IDENTIFIED BY '（強いパスワード）';
GRANT SELECT ON stoc_sales.stores TO 'stoc_finder'@'localhost';
GRANT SELECT, INSERT, UPDATE ON stoc_sales.store_contact_channels TO 'stoc_finder'@'localhost';
GRANT SELECT, INSERT, UPDATE ON stoc_sales.contact_channel_candidates TO 'stoc_finder'@'localhost';
```

`.env` に次を設定します(未設定の項目は括弧内の既定値)。

```
FINDER_DB_HOST=127.0.0.1
FINDER_DB_PORT=3306
FINDER_DB_USER=stoc_finder
FINDER_DB_PASS=（上で決めたパスワード）
FINDER_DB_NAME=stoc_sales
```

### 2. 最初はお試し実行(DBには書き込まない)

```
node cli/find-forms.js --dry-run --limit 50 --out data/forms-sample.csv
```

`data/forms-sample.csv`(Excelで開けます)を開き、「結果」「問い合わせURL」「種類」「画像認証」を目で確認します。問題なければ本番へ進みます。

### 3. 本番実行

```
node cli/find-forms.js --limit 2000                         # 2000件だけDBへ書き込み
pm2 start cli/find-forms.js --name form-finder -- --loop    # 常駐。500件ずつ処理し、対象がなくなると30分待って再確認
```

主なオプション: `--concurrency 5`(同時処理数)、`--prefecture 兵庫県`(都道府県で絞る)、`--recheck-days 90`(「フォームなし」を再調査するまでの日数)、`--error-retry-days 7`(エラーで状態が決まらなかったサイトを再試行するまでの日数)。同じドメインの店舗(チェーン店など)は1回だけ調べて全店舗に反映します。Ctrl+C(SIGINT)で新規の取得を止め、処理中のものが終わってから終了します。

### 4. 件数の確認

```
mysql stoc_sales -e "SELECT inquiry_status, COUNT(*) FROM store_contact_channels GROUP BY inquiry_status;"
```

テスト: `npm run test:finder`(ネットワーク・DB不要)

## 倉庫(全国データ)

営業アプリ(`stoc_sales`)を軽く保つため、全国の収集データ(約400万件)は別DB `stoc_master`(倉庫)にすべて置き、営業に使う分だけをCSVで営業アプリの既存CSV取り込み画面から入れます。倉庫の店舗は Google の CID で重複判定します(CIDがない行は 電話番号+屋号 のハッシュで判定)。

### 1. 初回セットアップ(1回だけ)

```
mysql < sql/warehouse_schema.sql
```

`sql/warehouse_schema.sql` の末尾にあるコメントのSQLを、パスワードを決めて root で実行し、専用ユーザー `stoc_wh` を作ります(`stoc_master` の全権限と `stoc_sales.stores` の参照のみ)。`.env` に次を追加します。

```
WH_DB_HOST=127.0.0.1
WH_DB_PORT=3306
WH_DB_USER=stoc_wh
WH_DB_PASS=（決めたパスワード）
```

### 2. データをサーバーへ上げる(Windows の PowerShell)

```
Compress-Archive -Path 'H:\…\全国データ\*' -DestinationPath "$HOME\Desktop\gmp_all.zip"
scp "$HOME\Desktop\gmp_all.zip" root@162.43.32.37:/var/data/gmp/
```

サーバー側(日本語ファイル名の文字化けを防ぐため `-O cp932` を付けます):

```
mkdir -p /var/data/gmp && cd /var/data/gmp && unzip -q -O cp932 gmp_all.zip -d all
```

### 3. 取り込み

まず試し取り込み(倉庫を読み取り専用で読み、書き込み・リンク処理なしで本番と同じ照合の件数だけ表示。倉庫のDB接続が必要):

```
cd /path/to/webdock
npm run wh:import -- --root /var/data/gmp/all --dry-run
```

問題なければ本番(何度実行しても二重登録されず、既存店舗は最終確認日時などが更新されます):

```
npm run wh:import -- --root /var/data/gmp/all
```

**照合の順番**: CIDで一致 → 電話番号で一致(CIDがない行だけ) → 新規。電話番号の照合は次のとおりです。

- 数字だけにそろえ、`,` `/` `、` で分けた番号のどれか1つでも一致すれば候補。0120/0800/0570・空欄・6桁未満の番号・都道府県が決まらない行は照合しません。同じ都道府県の既存の店から探します。
- 候補が1件 → 同じ店。複数 → 屋号が似ている店(`src/stocMatch.js` の `normShopName` / `nameLike`)が1件だけならその店。決まらなければ **保留**(新しく追加せず、既存の店も更新しない。ログに電話番号と屋号を表示)。
- 同じ取り込みの中で先に新規追加した店とも照合します(同じファイル内の重複を防ぐ)。
- 既存の店の更新は **空欄の項目だけ補い、上書きしません**。URLは、既存が空なら補う / 同じサイトの http→https は置き換え / 別のサイトのURLなら元を残して件数だけ数える(CIDで一致したときのURLの扱いは従来どおり)。
- 結果は CLI・`import_runs`(`cid_matched` `phone_matched` `phone_url_filled` `phone_url_differed` `held`。新規=`inserted`・スキップ=`skipped`)・管理画面のジョブ画面に出ます。「電話+屋号が同じ」(従来の `fallback_key` 一致)は別に数えます。
- 事前に `mysql --default-character-set=utf8mb4 < sql/warehouse_migrate_011.sql`(何度実行しても安全。`shops.phone` の1つ目・2つ目の番号の生成列と索引を作る。3つ目以降の番号は索引に入らない)。**適用していなければ電話番号の照合を飛ばして警告を出し、今までどおり動きます。**

取り込みの最後に、営業アプリに同じCIDの店舗があれば `stoc_store_id` が自動で入ります(単独実行: `--link-only`)。件数の確認:

```
mysql stoc_master -e "SELECT prefecture, COUNT(*) FROM shops GROUP BY prefecture;"
mysql stoc_master -e "SELECT COUNT(*) AS 全件, SUM(stoc_store_id IS NOT NULL) AS 営業アプリ登録済み, SUM(promoted_at IS NOT NULL) AS 出力済み FROM shops;"
mysql stoc_master -e "SELECT * FROM import_runs ORDER BY id DESC LIMIT 5;"
```

### 4. 営業アプリへ入れるCSVを作る

営業アプリに未登録(`stoc_store_id` が空)かつ未出力の店舗だけを、口コミ数の多い順に書き出します。出力は元データと同じ11列(Shift_JIS・カンマ区切り)なので、営業アプリの既存CSV取り込み画面にそのまま使えます。

```
npm run wh:promote -- --out data/promote_20261024.csv --prefecture 東京都,神奈川県 --category 美容院,ネイル --has-website --limit 5000 --mark
```

- `--category` は部分一致(カンマ区切りはOR)、`--has-website` はホームページありのみ、`--form-found` は問い合わせフォーム発見済みのみ
- `--mark` を付けると書き出した店舗に出力済みの印が付き、次回以降は重複して出力されません(付けなければ何度でも同じ結果を出せます)
- できた CSV を営業アプリの CSV取り込み画面からアップロードします

### 倉庫でフォーム探し(地域ごと)

営業アプリを軽く保つため、倉庫(`stoc_master.shops`)の店舗に対して地域ごとにフォーム探しを走らせ、**フォームが見つかった店舗だけ**を営業アプリへ入れます。結果は倉庫の `form_status`(`unknown` / `url_found` / `no_form` / `error` / `needs_browser`=JSで作られたサイトなどブラウザ確認が必要)、`form_url`、`form_kind`(onsite/external)、`form_captcha`、`form_note`、`form_checked_at` に書き、メール・Instagramは倉庫側が空のときだけ補います。フォームの送信・入力は一切しません。

1. 一度だけ、倉庫に列と索引を足します(何度実行しても安全)。

```
mysql < sql/warehouse_migrate_002.sql
```

2. 後で営業アプリへ引き継ぐため、root で `stoc_wh` に権限を足します(一度だけ)。

```sql
GRANT SELECT, INSERT, UPDATE ON stoc_sales.store_contact_channels TO 'stoc_wh'@'localhost';
GRANT SELECT, INSERT, UPDATE ON stoc_sales.contact_channel_candidates TO 'stoc_wh'@'localhost';
FLUSH PRIVILEGES;
```

3. 大阪府を別のpm2プロセスとして常駐させます(接続は倉庫と同じ `.env` の `WH_DB_*`。営業アプリ用の `form-finder` とは別です)。

```
pm2 start cli/find-forms.js --name form-finder-wh --cwd /var/www/webdock -- --source warehouse --prefecture 大阪府 --loop --concurrency 5 && pm2 save
```

   - 対象はホームページのある店舗で、口コミ数の多い順に処理します。未調査のほか、`error` は `--error-retry-days`(既定7日)後、`no_form` は `--recheck-days`(既定90日)後に再調査します。`needs_browser` は既定では再調査せず、`--retry-needs-browser` を付けたときだけ `--error-retry-days` 後に再試行します。
   - `--prefecture 大阪府,京都府` のようにカンマで複数指定できます。お試しは `--dry-run --limit 50 --out data/forms-wh.csv`(DBには書きません。CSVの `store_id` 列は倉庫の `shops.id`)。

4. 進み具合の確認:

```
mysql stoc_master -e "SELECT form_status, COUNT(*) FROM shops WHERE prefecture='大阪府' AND website_url IS NOT NULL GROUP BY form_status;"
```

5. フォームが見つかった店舗だけCSVにし、営業アプリのCSV取り込み画面から入れます。

```
npm run wh:promote -- --prefecture 大阪府 --form-found --out data/promote_osaka.csv --mark
```

   統計行に「書き出し対象: N(うちフォームあり M)」と出ます。

6. 営業アプリへの取り込みが終わったら、見つかったフォームURL(とメール・Instagram)を営業アプリへ引き継ぎます。これで営業アプリの書き出しがすぐフォームURLを使えます。

```
node cli/warehouse-import.js --link-only --carry-forms
```

   `stoc_store_id` で紐付いた `url_found` の店舗について、`contact_channel_candidates` に `source='finder'` で追加し、`store_contact_channels` の `inquiry_status` を `url_found` にします(`sent` `confirmed` `failed` は上書きしません。メール・Instagramも未設定のときだけ)。何度実行しても結果は同じです。権限が足りないときは必要な `GRANT` を表示します。通常の取り込み(`--root`)に `--carry-forms` を付けると、取り込みの最後に同じ処理をします。


#### 夜間フォーム探しの対象を広げる(`--finder-rules`)

夜間モード(`--night`)は、電話番号があり業種ルール(`rules/問い合わせ営業.json`)を通る店だけを調べます。フォームを探すだけなら送る業種より広く探せるように、`--finder-rules 夜間フォーム探し` を付けると、`rules/夜間フォーム探し.overrides.json` を追加で重ねます(介護・福祉、製造、小売などを対象に戻します。SNS・ポータルのURL、0078、大手チェーン・支店・営業所、公共施設・学校・病院などは外したままです)。

- 効くのは夜間のフォーム探し(と下の件数を数える道具)だけです。送信リスト・営業管理への取り込み・取り出し画面の除外ルールは変わりません。「工場・建設用」は主業種のレ点で絞る(除外ルールなし)ので広げた業種も選べますが、「MEO用」と `wh:promote` の既定ルールでは今までどおり外れます。
- ファイルが無い・壊れているときは、エラーで止まります。`--category` / `--with-size` / `--size-only` / `--no-sales-only` とは併用できません。
- 管理画面の「夜間フォーム探しで調べる残り」は、`.env` の `WAREHOUSE_FINDER_RULES` に指定した追加ルールで数えます(指定が無ければ基本ルールだけ)。pm2 の `--finder-rules` と同じ名前にしてください。ファイルが無い・壊れているときは、画面に集計エラーが出ます。

残りの件数を数える(読むだけ。数分かかることがあります)。`--finder-rules` を付けると、追加ルールなしの件数も並べて出ます。

```
cd /var/www/webdock && node cli/night-census.js --finder-rules 夜間フォーム探し
```

pm2 の起動の指定を変える(このブロックをまとめて貼り付けます):

```
cd /var/www/webdock && \
{ grep -q '^WAREHOUSE_FINDER_RULES=' .env || echo 'WAREHOUSE_FINDER_RULES=夜間フォーム探し' >> .env; } && \
pm2 delete form-finder-wh-night && \
pm2 start cli/find-forms.js --name form-finder-wh-night -- --source warehouse --night --loop --concurrency 5 --finder-rules 夜間フォーム探し && \
pm2 restart webdock && \
pm2 save
```

起動のログ(`pm2 logs form-finder-wh-night --lines 20 --nostream`)に「業種ルール: 問い合わせ営業 ＋ 夜間フォーム探し(フォーム探し用)」と出れば反映されています。元に戻すときは、`.env` の `WAREHOUSE_FINDER_RULES` の行を消し、同じブロックから `.env` に追記する行と `--finder-rules 夜間フォーム探し` を除いて実行します。

### 会社の規模チェック(従業員数・資本金・上場)

従業員が多い会社にはIT担当者がいて成約しにくいため、各社のホームページの「会社概要」ページから従業員数・資本金・上場の記載を読み取り、倉庫に記録して、取り込みCSVから大きい会社を外せます。ページを見る(GET)だけで、フォームの送信はしません。robots.txt を守り、フォーム探しで取得済みのページを使い回すので、1サイトの追加取得は最大2ページです。

1. 一度だけ、倉庫に列と索引を足します(何度実行しても安全。先に002が必要)。

```
mysql < sql/warehouse_migrate_003.sql
```

2. 規模もあわせて調べます(`--with-size`)。お試しはCSVだけ出す dry-run:

```
node cli/find-forms.js --source warehouse --prefecture 兵庫県 --category 製造,建設,工事 --with-size --dry-run --limit 50 --out data/size-sample.csv
```

   - `--category` は業種(`category`)にいずれかの語を含む店舗だけ(カンマ区切り・OR)。通常の倉庫モードでも使えます。
   - `--max-employees 30`(既定30。2026-10 社内方針: 30名くらいまでが対象): この人数以下を `small`、超えると `large`、会社概要から人数が読めなければ上場・資本金1億円以上で `large`、それ以外は `unknown`。
   - 結果は `employees` / `capital_yen` / `listed` / `size_class` / `size_note` / `profile_url` / `size_checked_at` 列へ。dry-run のCSVには 従業員数・資本金・上場・規模・会社概要URL の列が付きます。

3. フォーム探しは済んでいて規模だけ調べたいときは `--size-only`(`size_checked_at` が空でホームページのある店舗が対象。`form_*` 列は触りません。`--loop` / `--limit` / `--dry-run` / `--concurrency` も同様に使えます):

```
node cli/find-forms.js --source warehouse --prefecture 兵庫県 --category 製造,建設,工事 --size-only --loop
```

3b. `form_no_sales` を入れる前に `url_found` になった既存フォームも「営業お断り」を確認します(`--no-sales-only`。`sql/warehouse_migrate_004.sql` が必要)。`form_status='url_found'` で `form_no_sales` が未判定(NULL)の店舗について、フォームのページだけを取得して `form_no_sales` を 0/1 で書き、お断りありなら `form_note` に「営業お断りの記載あり」を追記します(他の列は触りません)。取得失敗・robots.txt除外はNULLのままで、同じ周回では再試行しません。`--prefecture` / `--category` / `--limit` / `--loop` / `--dry-run` / `--concurrency` は同様に使え、`--size-only` / `--with-size` とは併用できません。dry-run のCSVは store_id・店名・都道府県・問い合わせURL・営業お断り・備考:

```
node cli/find-forms.js --source warehouse --prefecture 兵庫県 --no-sales-only --loop
```

4. 営業アプリ用CSVを作るときに規模で絞ります(CSVの形式は変わりません):

```
node cli/warehouse-promote.js --out data/promote.csv --prefecture 兵庫県 --exclude-large   # 大きい会社(large)を外す。未調査・不明は残る
node cli/warehouse-promote.js --out data/promote.csv --prefecture 兵庫県 --small-only      # 小規模(small)と確認できた会社だけ
```

   **工場・建設など(WEBドック・UTM用)を出すときは `--no-rules` を付けてください。** 既定の「問い合わせ営業」ルールはMEO用で、製造業者・金属加工業・運送会社・倉庫・卸売業・工場などを除外するためです。例:
   `node cli/warehouse-promote.js --out data/b2b.csv --prefecture 兵庫県 --main-category 製造,加工,建設,工事,工務店 --small-only --no-rules`

   find-forms の `--category` は主業種(category_main)で絞ります(副業種まで見ると飲食店などが混ざるため)。promote で主業種だけで絞るときは `--main-category`(従来の `--category` は副業種も含めて探します)。

   上場の判定は「上場市場」「証券コード」などの項目欄(と文中の「証券コード:1234」)だけを読みます。文章中の「東証」は取引先紹介のことが多いため読みません。

   読み取りは目安です。表記ゆれで外れることがあるので、最初は dry-run のCSVで `従業員数` の文字(`employeesText` 相当)と会社概要URLを目で確認してください。テストは `npm run test:size`(DB不要)。

### 倉庫の管理画面(ブラウザで操作 / `/admin/warehouse`)

取り込み・CSV作成・営業管理とのひも付け・件数確認を、コマンドなしでブラウザからできます。**会社のIPアドレスからしか開けません**(それ以外は 404)。

`.env` に次を追加します(**2つとも**設定したときだけ有効。どちらかが空なら `/admin` は全部 404):

```
WAREHOUSE_ADMIN_PASS=（8文字以上の合言葉）
ADMIN_ALLOW_IPS=（会社のグローバルIP。複数ならカンマ区切り）
# 省略可（既定値）
WAREHOUSE_UPLOAD_DIR=/var/data/gmp/uploads
WAREHOUSE_EXPORT_DIR=/var/www/webdock/data/exports
```

アップロードは大きいので、nginx の `/admin/` だけ上限を上げます(`express.urlencoded` の上限はアップロードに関係しません)。会社のIP制限は nginx 側にも二重にかけます:

```nginx
location /admin/ {
  allow 203.0.113.10;   # ← 会社のIPに書き換える
  deny all;
  client_max_body_size 300m;
  proxy_read_timeout 600s;
  proxy_pass http://127.0.0.1:3020;
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

- アプリは「同じ機械(127.0.0.1)のnginxから来た接続」の `X-Real-IP` だけを信用します。外から直接つないだ相手が `X-Forwarded-For` を偽っても無視されます(それでもポート3020は外に公開しないでください)。
- 初回だけ: `npm install`、`mkdir -p /var/data/gmp/uploads`(アプリを動かすユーザーが書き込める権限)、`pm2 restart webdock --update-env`、`nginx -t && systemctl reload nginx`。
- 取り込みは、`gmp_*.csv` または .zip をアップロード → 自動で `warehouse-import` を実行(最後に営業管理とのひも付けも自動)。「試し取り込み(倉庫には書き込まない)」ボタンは `--dry-run` で、倉庫には書き込まず同じ照合の件数だけ出します。「営業管理とつなぐ」ボタンは、営業管理へCSVを入れた後にフォームURL・メールを引き継ぐ処理です。
- テスト: `npm run test:admin`(DB不要)
- **「状況」「夜間フォーム探し」の件数は、裏で集計した結果を表示します**(画面を開いても重い集計は走りません)。アプリ起動中は5分おき(夜間フォーム探しの時間帯は10分おき)に、集計を1つずつ実行して保存します。集計は同時に1つだけで、実行中なら新しく始めません。画面には「○月○日 ○時○分時点の集計」と「今すぐ更新」ボタンが出ます。間隔は `.env` の `ADMIN_STATS_MINUTES`(既定5)・`ADMIN_STATS_NIGHT_MINUTES`(既定10)で変えられます(1〜1440分)。
- **集計の排他はプロセス内だけです。PM2 は1プロセス(`instances: 1`)が前提**です。`instances` を増やすと、各プロセスが別々に集計するので、そのときは `GET_LOCK` などで DB 側の排他が必要です。再起動した直後は、保存済みの表から前回の結果を読み込んですぐ表示し、裏で最初の集計を始めます。
- 集計結果の保存先: `mysql --default-character-set=utf8mb4 < sql/warehouse_migrate_012.sql`(何度実行しても安全。`stoc_master.admin_stats_snapshot` を作る)。**適用していなくても動きます**が、その場合は結果をプロセス内にだけ持つので、再起動すると次の集計が終わるまで「集計中」と出ます。
- テスト: `node test/adminstats.test.js`(集計の裏実行・保存。DB不要)

### 収集ツールの元ファイル(14列)の取り込みと閉業店の扱い

収集ツールが出力した14列の元ファイル(`緯度（世界測地系）`・`経度（世界測地系）`・`開閉店情報`・`掲載元URL` を含む)は、加工せずそのまま `--root` に置いて取り込めます。列は見出しの名前で判定します。`開閉店情報` は取り込みのたびに最新の内容へ更新され(空欄なら空に戻る)、業種は全体を `category`、先頭の1つを `category_main` に保存します。営業管理へ入れるCSVの業種は、リスツールでの整形と同じく**先頭の1つだけ**を出力します。**リスツールでの整形は不要です**(元ファイルをそのまま取り込めば、整形に当たる処理は倉庫側で行います)。

営業用CSVの書き出し(`wh:promote`)は、`開閉店情報` に「閉業」「閉店」を含む店舗を初期状態で除外します(「臨時休業」「一時休業」は除外しません)。含めたいときは `--include-closed` を付けます。

倉庫を `開閉店情報` の対応前に作成済みの場合は、一度だけ次を実行します(何度実行しても安全です)。

```
mysql < sql/warehouse_migrate_001.sql
```

### 除外ルール(リスツールの条件)

営業アプリ用CSVを書き出すとき(`wh:promote`)に、これまでリスツールで行っていた除外・重複除去を自動で適用します。倉庫そのものには**全件を残します**(Instagram DM やTOCの訪問営業など、別の用途で別のルールを使えるようにするため)。

- ルールは `rules/<名前>.json`。既定は `rules/問い合わせ営業.json`(`--rules <名前>` で切替、`--no-rules` で無効)。
- 屋号・業種・登録URL・電話番号に、キーワードが**含まれていたら除外**(リスツールと同じ完全一致の部分一致、大文字小文字を区別、末尾の空白も含めて照合)。業種は先頭の1つだけで判定します。注意: 屋号のキーワード「店」があるため「○○工務店」のような屋号も除外されます(リスツールと同じ動き)。
- 電話番号が同じ店舗は口コミ数が多い1件だけ残します(`--no-dedupe-phone` で無効。電話番号が空の行はすべて残す)。
- `--limit` はルール除外・重複除去のあとの件数です。`--mark` は実際に書き出した行だけに印を付けます。
- 除外される件数だけ先に見るには `--report-only` (CSVは作らず、走査数・除外数・除外理由の上位20キーワード・重複除去数を表示):

```
npm run wh:promote -- --prefecture 長崎県 --report-only
```

新しい .listt からルールを作り直す:

```
npm run wh:rules -- --from rules/source/GMAPSTOC.listt --name 問い合わせ営業
```

取り込み時の注意: 整形後のファイル(`nagasaki.csv` など)が元ファイル(`gmp_*.csv`)と同じフォルダにあるため、`--pattern "gmp_*.csv"`(ファイル名に対するワイルドカード `*` `?`、大文字小文字無視)を付けて元ファイルだけ取り込みます。元ファイルは UTF-8 です(Shift_JIS も自動判定)。

```
npm run wh:import -- --root /var/data/gmp/all --pattern "gmp_*.csv"
```

テスト: `npm run test:warehouse` と `npm run test:rules`(DB不要)、DBテストは **stoc_master と stoc_sales を削除して作り直すため、本番サーバーでは絶対に実行しないこと**(テスト専用環境で `WEBDOCK_DB_TEST_OK=1 node test/warehouse.db.test.js`。本番サーバー上・実データがある場合は自動で中止する安全装置あり)


**社内判断の上書き**: `rules/問い合わせ営業.overrides.json` に、.listt を作り直しても消えない判断を書きます(現在: 屋号の「店」は除外しない/電話番号が無い店は除外)。`remove` で条件を外し、`add` で足し、`excludeEmpty` で「空欄なら除外」を指定します。


### WEB入れ替え候補(点数 × ブログ/Googleマップの更新 / 管理画面「WEB入れ替え候補」)

ホームページの点数(WEBドック)が中くらい(既定40〜75点)で、ブログ・お知らせ、またはGoogleマップ(GBP)をよく更新している小さなお店を、県単位で探します(サイト作り替えの提案先)。受け身の確認だけです(公開ページへのGET。1サイトあたりトップ+追加最大3回+robots.txt。トップ以外は robots.txt を守る)。

**VPSでの手順(初回)**

```
cd /var/www/webdock && git pull
mysql < sql/warehouse_migrate_008.sql      # 点数・ブログの列と、口コミ/写真数の履歴表 shop_metrics_history(何度実行しても安全)
node cli/metrics-baseline.js               # 今ある口コミ数・写真数・評価を履歴の最初の1行として記録(1回だけ。再実行しても履歴のない店にだけ足す)
pm2 start cli/score-scan.js --name score-hyogo -- --prefecture 兵庫県 --loop
pm2 logs score-hyogo                       # [進んだ件数/対象] 成功 / 40〜75点 / ブログ活発 / エラー
```

- 以後の `node cli/warehouse-import.js`(取り込み)は、口コミ数・写真数・評価が変わった店(と新規店)に履歴を1行ずつ足します。**口コミの増え方(30日で+3件以上)は、履歴が28日以上たまってから**判定に使えます(それまでは写真数・口コミ数・ブログだけ)。表がなければ警告を出して履歴は飛ばします。
- `score-scan` の対象: URLあり・閉業でない・大規模(size_class='large')でない・チェーン(同じホスト名を3店舗以上が使う)でない・除外ドメインでない店で、`wd_scanned_at` が空か `--rescan-days`(既定30)日より前。エラーの店も `wd_scanned_at` だけ入れる(点数は空)ので、その間は再試行しません。1サイト60秒まで、`--concurrency`(既定6)で並列。`--limit N` で件数を絞れます。試すだけなら `--dry-run --out /tmp/x.csv`(DBへは書かず、CSVに結果を出す)。
- ブログ更新の取得元(`blog_source`): `rss` / `atom` / `sitemap` / `wp-json`。取れなかった店でもトップページに ameblo / note / はてなブログ / livedoor などへのリンクがあれば `external:<名前>` と記録します(外部は取得しないので件数は数えません)。サイトマップは記事らしいパス(/blog /news /topics /info /column /post /archives /西暦4桁/)だけ数えます。
- 管理画面の「WEB入れ替え候補」: 「調べ始める」で上の `score-scan` を1回実行(兵庫県全体で数時間かかるので夜に。ジョブは同時に1つだけ)、「探す」で条件に合う店を表示(100件ずつ)、一覧CSV(UTF-8・BOM付き)と営業管理取込用CSV(Shift_JIS・11列・営業管理に未登録の店だけ。「出力済みとして記録する」は既定OFF)をダウンロードできます。既定の条件: 点数40〜75、ブログ(直近90日で3件以上 または 最新が60日以内)**または**GMAP(写真100枚以上 または 口コミ30件以上 または 30日で口コミ+3)、チェーン・大規模を除く。
- テスト: `npm run test:blog` / `npm run test:replace`(DB・ネット不要)

**営業管理(STOC)への写し**

倉庫で `stoc_store_id` が付いた店は、点数とブログ更新を営業管理(`STOC_DB_NAME`、既定 `stoc_sales`)の `stores` にも書きます。営業管理側の `database/migrations/add_webdock_metrics_to_stores.sql` を先に適用してください(列: wd_score / wd_grade / wd_scanned_at / blog_latest_at / blog_posts_90d / blog_source)。列がなければ警告を1回出して写しだけ飛ばします。権限がないときは日本語のエラーで止まるので、root で次を実行します(ユーザー名・ホストは `WH_DB_USER` に合わせる)。

```
GRANT UPDATE (wd_score, wd_grade, wd_scanned_at, blog_latest_at, blog_posts_90d, blog_source) ON stoc_sales.stores TO 'stoc_wh'@'localhost';
FLUSH PRIVILEGES;
```

あとから営業管理に紐付いた店(「営業管理とつなぐ」のあと)の分は、記録済みの値を500件ずつ写せます: `node cli/score-scan.js --sync-stoc-only [--prefecture 兵庫県]`

`--loop` で常駐中のプロセスは、対象なしで待機する前と周回完了後に、記録済みで営業管理側が古い(または空の)店だけを自動で写します(`[営業管理へ自動写し] N件`)。そのため、あとから「営業管理とつなぐ」で紐付けた店も、手で `--sync-stoc-only` を打たなくても反映されます(営業管理の列と権限が準備できているときのみ。失敗しても常駐は止まらず警告のみ)。

### 電話営業リスト(点数 × ブログ・お知らせの更新)

倉庫のURLあり店舗を診断し、点数が範囲内(既定50〜70点)のサイトだけ「ブログ/お知らせ/新着情報/NEWS」の最終更新日を調べて、直近N日(既定7日)以内に更新があった会社を電話営業用CSV(UTF-8・BOM付き)に出します。電話番号が空の店は除き、同じ電話番号は最初の1件だけ残します。クレーム登録店・除外ドメイン・チェーンは既存の診断と同じく外します。

```
node cli/phone-list.js --prefecture 兵庫県 [--main-category 製造,建設] [--exclude-large|--small-only] \
  [--min-score 50] [--max-score 70] [--days 7] [--limit 3000] [--concurrency 5] \
  --out exports/phone_list_20261027-130000.csv [--resume]
```

- 診断の記録は `<out>.jsonl` に追記されます。止まったら同じ `--out` に `--resume` を付けて再開(CSVは記録全体から作り直します)。Ctrl+Cで安全に止まります。
- 更新日は RSS/Atom → WordPress REST API → お知らせ・ブログ系のリンク先 → トップページのNEWS欄 → sitemap.xml の順に探し、最も新しい日付を採ります(1サイト最大6回の取得)。未来の日付(イベント告知など)と、著作権表記の年だけは使いません。日付を出していないサイトは対象外です。
- 管理画面の「取り出し」ページにも同じ機能があります(「電話営業リスト」)。1時間に約2,000件が目安です。
- テスト: `npm run test:freshness` / `npm run test:phone` / `npm run test:gbp`(いずれもDB・ネット不要)

#### GBP(Googleマップ)の更新も調べる(`--gbp`)

`--gbp` を付けると、点数が範囲内で、倉庫に `cid` / `place_id` / `gmap_url` のある会社のGoogleマップを1件ずつ開き、**最新情報(投稿)・オーナー返信・口コミ**の「3 週間前」のような表記を概算の日付(週=7日・か月=30日・年=365日)にして記録します。

- 該当の条件: WEBの最終更新日、GBPの最新情報(投稿)、オーナー返信のどれかが `--days` 日以内。口コミは判定に使わず、参考列に出すだけです。
- CSVの末尾に `GoogleマップURL / GBP最終投稿 / GBP最終オーナー返信 / 最新口コミ / GBPの表記 / 該当理由` を足します(GBPなしの実行でも列は出ます)。並びは「WEB・投稿・返信のうち一番新しい日」の新しい順です。
- 1件ずつ(店舗の間に4〜8秒のランダム待ち)・1件40秒まで。WEBの更新日判定はGBPを待たずに並列で進みます。
- ボット検知の回避はしません。「確認画面」(`/sorry/`・「通常と異なるトラフィック」・reCAPTCHA など)が出たら、その実行ではGBPの確認を中止します(以降の店舗は記録の `gbp.note` が「Googleの確認画面が出たため中止」)。時間をおいてやり直してください。
- Playwrightが無いときはGBPだけ飛ばし、「Playwrightが未導入のためGBPは調べていません」とログに出します(WEBの診断・更新日判定は普通に動きます)。
- 管理画面の電話営業リストには「Googleマップ(GBP)の更新も調べる」(既定でチェック)があります。

**VPSでの導入(最初の1回)**

```
cd /var/www/webdock
npm i playwright            # optionalDependencies に入っています。npm ci / npm i でも入ります
npx playwright install --with-deps chromium
```

**最初に画面の読み取りを確かめる(調査ツール)**

```
node cli/gbp-debug.js --cid 1234567890123456789 --out /tmp/gbp-debug
node cli/gbp-debug.js --jsonl exports/phone_list_xxxx.csv.jsonl --limit 5
```

開いたURL・最終URL・確認画面か・見つけた見出し・抽出結果・判定に使った前後の文字列を表示し、`/tmp/gbp-debug/<cid>.png`(スクリーンショット)と `<cid>.txt`(画面の本文全部)を保存します。見出しや「n 週間前」の位置が違っていたら、`src/gbpActivity.js` 先頭のキーワード配列(`OWNER_REPLY_KEYWORDS` / `POST_HEADINGS` / `REVIEW_HEADINGS` など)に文言を足してください。jsonl に `cid` / `placeId` / `gmapUrl` を記録するので、`--jsonl` で実際の対象店舗をそのまま試せます(`--headed` でブラウザを見ながら確認することもできます)。


## MEO順位(Googleマップでの表示順位)

営業画面(診断結果)の「MEO順位(Googleマップ)」欄で、店名・住所・業種から3キーワードぶんの順位(60位以内)を調べます。Google公式の Places API (New) の Text Search を「IDのみ」(フィールドマスク `places.id,nextPageToken` 固定)で使うので、この区分は無料・無制限です。`src/meoRank.js` のフィールドマスクは変更しないでください(増やすと有料になります)。

設定:
1. Google Cloud でプロジェクトを作り、「Places API (New)」を有効化します。
2. APIキーを作り、「APIの制限」を **Places API (New) のみ** にします(可能ならサーバーのIPでも制限)。
3. 念のため、予算アラートと上限(割り当て)を設定しておきます。
4. `.env` に `GOOGLE_PLACES_API_KEY=<キー>` を追記し、`pm2 restart webdock --update-env`。

キー未設定のときは、この欄に「管理者がGoogleのAPIキーを設定してください」と出るだけで、ほかの機能は普通に動きます。1回の調査でAPI呼び出しは最大10回(店舗特定1回+キーワード3つ×最大3ページ)。結果は24時間メモリにキャッシュし、同じ接続元からの5秒以内の再実行は断ります。テスト: `npm run test:meorank`。

## 見本ページ(ホームページがない店への営業提案用 / `/s/<5桁のコード>`)

倉庫の店(整骨院・整体・マッサージ系)ごとに、その店専用の見本ページを自動で作り、電話で読み上げられる5桁のコードのURLで見てもらう。設計は `docs/plan-sample-lp.md`、デザインの正は `docs/sample-lp-reference/make_lp2.py`。

- **適用**: `mysql --default-character-set=utf8mb4 < sql/warehouse_migrate_013.sql`(何度実行しても安全)→ webdock を再起動。`WH_DB_*` が設定されているときだけ `/s/` が有効(未設定なら404)。
- **作る**: 管理画面「見本ページ」→「見本を作る」(倉庫IDの貼り付け または CSV。リストの名前が必要)。入力のCSVに「見本コード」「見本URL」の列を足したCSVをダウンロードできる。同じ店の見本がすでにあれば作り直さず、既存のコードを使う。業種が合わない店は作らない。CLI: `node cli/sample-pages.js --ids-file ids.txt --label 兵庫_健康系_20261118`(または `--csv`)。
- **写真**: 管理画面「見本ページ」→「写真」で、業種グループごとに hero / room / reception を登録。`data/sample-photos/<group>/`(`SAMPLE_PHOTO_DIR` で変更可)に保存され、**git には入れない**。長辺1600pxのJPEGへの縮小は、アップロード画面のブラウザ側(canvas)で行い、サーバーは受け取ったものをそのまま保存する(JPEG/PNG・1枚5MBまで)。写真は hero / room / reception(必須)と f_explain / f_counsel / f_room / t_back / t_stretch / t_head(任意。無ければ代用・アイコン表示)の9枚。
- **営業時間**: 倉庫にないので推測しない。管理画面の編集で入力した曜日だけ表示し、無ければ「営業時間は院長様に伺って掲載します」と出す。
- **見本であることの表示**: 最上部の帯・フッターの注記・`noindex`(meta と `X-Robots-Tag`)。写真には「写真はイメージです」。状態を「削除」にすると404になる(断られた店は作り直さない)。
- **URL**: 既定は `https://webdock.stoc-plus.site/s/12345`。`.env` の `SAMPLE_BASE_URL`(例 `https://stoc.jp`)を設定すると CSV の見本URLが `https://stoc.jp/12345` になる(短縮URLの向け先の設定は別)。
- **開いた回数**: ボット・プレビュー・HEAD は数えない。テスト: `npm run test:samples`(`npm test` にも含む)。

## お店発見伝の無料掲載申込の取り込み・判定(`cli/import-omiseni-listings.js`)

お店発見伝(omiseni-go.jp)の無料掲載の申込を、倉庫(`stoc_master.omiseni_listing_requests`)に毎時取り込み、**倉庫から問い合わせを送った店(`webdock_sends`)からの申込か**を判定します。判定結果は、あとで STOC営業管理が読んで店を登録し、STOC列に印を付けます(WEBドックは STOC列を書きません)。

- **事前**: `mysql --default-character-set=utf8mb4 < sql/warehouse_migrate_015.sql`(何度実行しても安全。先に `warehouse_migrate_010.sql` を適用しておく。取り消しは `sql/warehouse_migrate_015_rollback.sql`)。表がないときは、適用するSQLファイル名を表示して止まります。
- **`.env` に足す**: `OMISENI_EXPORT_TOKEN=(お店発見伝の読み出し口のトークン。必須。なければ設定方法を表示して止まる)` / 読み出し口を変えるときだけ `OMISENI_EXPORT_URL=(URL)`(既定 `https://omiseni-go.jp/api/free-listing/export`)。トークンはログに出しません。
- **実行**: `node cli/import-omiseni-listings.js [--since 2026-11-27] [--dry-run] [--rematch-days 7]`
  - `--since`: この日(日本時間0時)以降の申込を取る。省略時は、表の `MAX(applied_at)` の1日前(表が空なら 2026-11-27)。
  - `--dry-run`: 倉庫に何も書かず、件数だけ出す。
  - `--rematch-days`: まだ店が決まっていない申込のうち、申込日時がN日以内(既定7)のものを毎回判定し直す(送信結果の取り込みが遅れることがあるため)。
  - 申込は id で upsert(申込内容の列だけ更新。判定の列とSTOC列は消さない)。同じ id が重複して返っても1行になるので、何度実行しても安全。同時に2つ動かないようロックする。
  - 結果は「取得N件・新規N件・id一致N・電話一致N・複数一致で保留N」と日本語で表示。ログに電話・メールは出さない(件数と店IDだけ)。
- **判定の決まり**(`src/omiseniListing.js`)
  1. `source_id` が `w<数字>`(例 `w123`)で、その店が倉庫(`shops`)にある → **id一致**。`send_id` は申込日時より前の、その店の最新の送信(なければ NULL のまま id 一致)。
  2. そうでなければ、申込の電話番号(数字だけにそろえる。全角・ハイフン・空白・`+81` を考慮)と、**申込日時の60日前〜申込日時に送信記録がある店**の電話番号(`shops.phone`。`,` `/` `、` で複数入るので分けて数字化)を照合。ちょうど1店 → **電話一致**。2店以上 → 判定せず `match_note` に「電話が複数の店と一致(N店)」。0店 → 何もしない。
  3. 10〜11桁以外の番号と、0120/0800/0570 は照合に使わない。
  - 「送信日時」は `webdock_sends.created_at`(送信リストを記録した日時)。`sent_at` は結果の取り込み後にしか入らない(結果ファイルの更新時刻)ので使わない。送信の成功・失敗は問わない。
- **cron**: `ops/cron.d/webdock-omiseni-listings`(毎時35分。送信結果の取り込みが毎時20分なのでその後)。設置: `sudo cp ops/cron.d/webdock-omiseni-listings /etc/cron.d/webdock-omiseni-listings`。ログは `/var/log/webdock-omiseni-listings.log`。
- テスト: `node test/omiseni.test.js`(DB・ネットワーク不要。`npm test` にも含む)。

## gmp の CSV の自動取り込み(`cli/inbox-import.js` / 各PCから送る)

### 食べログ・HPB の CSV / TSV(第1段階: 掲載の表へ取り込むだけ。名寄せはまだ)

- ファイル名で取り込み方を決めます: `gmp_*.csv|zip` → `cli/warehouse-import.js`(今までどおり)、`tabelog_*` / `tb_csv_*`(.csv / .tsv)→ `cli/source-import.js --source tabelog`、`hpb_*` / `美容サロン一覧_*`(.csv / .tsv)→ `--source hpb`。受け取りフォルダは `<PC名>/` でも `tabelog/`・`hpb/` でもかまいません。
- 取り込み先は `stoc_master.tabelog_listings` / `hpb_listings`(記録は `source_import_runs`)。**`shops` には書き込みません**。
- 手で実行: `node cli/source-import.js --source hpb --file <パス> [--dry-run]`。文字コードは UTF-8(BOMあり/なし)・Shift_JIS、区切りはカンマ・タブ(見出し行で多いほう)を自動判定。列は見出しの名前で読みます(食べログの「店舗緯度（世界測地系）」などの別名も可)。緯度経度などの値は空でもかまいません。同じファイルに同じ店舗コードがあれば後の行で上書きし、重複件数を記録します。
- 失敗にする条件: 必須の列(店舗コード・店名/店舗名・電話・住所・緯度・経度)がない、読めない、DBのエラー、半分を超える行が読めない。
- 本番で必要な作業(順に。反映スクリプトでファイルを置いたあと、root で):

```bash
cd /var/www/webdock && mysql --default-character-set=utf8mb4 < sql/warehouse_migrate_016.sql && sh ops/setup-gmp-inbox-user.sh
```


各PC(自宅ノートPC=`note`・会社PC=`stoc`・TOC回線のPC=`toc`)で動かした gmp.exe の `gmp_<県>_<日時>.csv` を、PC から VPS の受け取りフォルダへ自動で送り、VPS が15分ごとに倉庫へ取り込みます。手でアップロードする必要はありません(管理画面の手動アップロードも今までどおり使えます)。

```
PC(30分ごと: tools/pc/gmp-upload.ps1) --sftp--> VPS /var/data/gmp-in/inbox/<PC名>/ (PCからは /inbox/<PC名>/) --cron 15分ごと: cli/inbox-import.js--> 倉庫 --> 営業管理とひも付け
                                                              取り込めた → _done/<YYYYMMDD>/<PC名>__<名前>   失敗 → _error/<PC名>__<名前>
```

- **取り込みのしくみ**(`src/inboxImport.js` / `cli/inbox-import.js`)
  - 対象は `<受け取りフォルダ>/<PC名>/gmp_*.csv`(と `gmp_*.zip`。ZIPは管理画面と同じ安全な展開処理で、中の gmp_*.csv を1つずつ)。**ドットで始まるファイル**(送信中の `.tmp_…`)と、**最終更新から2分以内**のファイルは触りません。
  - **1ファイルずつ**、古い順に、既存の `cli/warehouse-import.js` を子プロセスで実行します(取り込みと、営業管理とのひも付けは今までと同じ。ひも付けは、既存のCLIに「後回し」の指定がないのでファイルごとに行います)。1回の実行で最大 `--max-files`(既定5)件。
  - **メモリの見張り**: `/proc/meminfo` の `MemAvailable` が `--min-free-mb`(既定1500)未満なら、その回は取り込まずログだけ出して終わります。1ファイル終わるごとにも確かめ、足りなければ残りは次回に回します(MySQL が落ちるのを防ぐため)。
  - **重ならない**: 前回の実行が動いていれば何もしません(一時フォルダのロック。2時間より古いロックは残骸として消す)。さらに、管理画面のアップロード取り込みや別の `cli/warehouse-import.js` が動いている間(`/proc` で探します)は何もしません。逆に、管理画面の「取り込み」と「営業管理とつなぐ」は、自動取り込みや別の取り込みが動いている間は始めず「自動取り込みが動いています。数分後にもう一度押してください」と出します(自動取り込みと同じロックを持ったまま確認と開始をします。落ちて残ったロックは2時間で無効)。
  - 成功の判定: 終了コード0 かつ「取り込み結果JSON」の行があり、エラー0・読込1行以上。(warehouse-import は1ファイルの読み込みに失敗しても終了コード0で終わるので、結果JSONのエラー数も見ます。)失敗したファイルは自動ではやり直しません(次の「一時的な失敗」を除く)。
  - **ロックの競合**(MySQL の 1213 デッドロック / 1205 ロック待ち時間切れ。夜間フォーム探しも同じ `shops` を書くため): 待ち時間をだんだん長くしながら、1文につき最大5回まで実行します(`src/dbRetry.js`)。仕上げの結び付けだけがそれでも失敗したときは、店の行は入っているので**成功(注意つき)**にし、「結び付けは次の取り込みで行います」を記録と画面に出します(`_error` へは移しません)。権限・文法など、ほかの失敗は失敗のままです。
  - **一時的な失敗**(データベースに接続できない・切れた・停止中・接続数の上限。取り込みの終了コード75): ファイルは受け取りフォルダに残し、次の回(15分後)にやり直します。同じファイルは3回まで、次も失敗したら `_error` へ。この回の残りのファイルは試しません。回数は `_work/retry_*.json` に持ちます。
  - 失敗したときは、ログの「取り込み失敗」の行と記録・画面の理由に、出力の最後の「エラー: …」の行を付けます(パスワードと接続文字列の認証部分は伏せます)。
  - 記録: `data/inbox_import_log.jsonl`(`WAREHOUSE_INBOX_LOG` で変更可)に1ファイル1行(PC名・ファイル名・読込・CIDで一致・新規・エラー・所要秒・開始/終了時刻・終了コード・失敗時は出力の末尾数行)。
  - `_done` は `--keep-days`(既定30)日より古い日付フォルダを消します。
  - `node cli/inbox-import.js --dry-run`: 何も動かさず、取り込む予定のファイルとメモリの状態を表示。
  - 環境変数: `WAREHOUSE_INBOX_DIR`(既定 `/var/data/gmp-in/inbox`)・`WAREHOUSE_INBOX_LOG`。どちらも省略できます(`.env.example` 参照)。
- **管理画面**: 「取り込み」の下に「自動取り込みの記録」(取り込み待ち・失敗したファイルと「もう一度取り込む」・直近50件の記録)。「もう一度取り込む」は `_error` のファイルを `<PC名>/` に戻すだけです(次の自動取り込みで取り込む)。
- **ファイル名**: 取り込み(`cli/warehouse-import.js`)は、ファイル名の県名には**頼っていません**(県は各行の住所から決め、住所が空のときだけ「ファイルのあるフォルダ名」を見ます。自動取り込みのフォルダ名は県名ではないので、この予備は効きません=手動アップロードと同じ)。ファイル名は取り込み元(`shops.source_file`)として残るだけです。そのため PC 側は、日本語のファイル名を `gmp_osaka_<日時>.csv` のような英数字の名前にして送ります(sftp に日本語名を渡す問題を避けるため)。管理画面はローマ字から県名を出します。

### VPS での設置(1回だけ・root)

1. **送り口専用ユーザーと受け取りフォルダを作る**(何度実行しても安全)。本番の `/var/www/webdock` は `git pull` ではなく、反映スクリプトでファイルを置いて運用しているので、このPRの内容は**反映スクリプトで置きます(代表者に別途渡します)**。置いたあと、VPS で root:

```bash
cd /var/www/webdock && sudo sh ops/setup-gmp-inbox-user.sh
```

   - `gmpup` は **SFTP 専用**です(シェルは `/usr/sbin/nologin`、`/etc/ssh/sshd_config.d/gmpup.conf` に `ForceCommand internal-sftp` と `ChrootDirectory /var/data/gmp-in`、ポート転送・X11・端末は禁止)。PC の鍵が漏れても、できるのは `inbox/<PC名>/` にファイルを置くことだけで、`.env` など VPS の他のファイルは見えません。パスワードなし・sudo なし・鍵だけで入り、authorized_keys の各行には `restrict` が付きます。
   - 閉じ込め先 `/var/data/gmp-in` と `inbox` は root 所有 755(sshd の条件)。`inbox/{note,stoc,toc}` だけ gmpup が書けます。
   - **`_done` / `_error` / `_work` は、閉じ込めの中の `inbox/` に置き、root だけ(700)にしました**。gmpup からは名前が見えるだけで、中は見えず・書けません。閉じ込めの外に分ける案より、場所を増やさず `inbox-import` の動作(同じフォルダの中の移動=同じファイルシステムでの `rename`)も変わらないので、簡単で安全と判断しました。
   - sshd の設定を書いたあと、**必ず `sshd -t` で確かめ、失敗したら書いたファイルを元に戻して止まります**(sshd は変更されません)。成功したら `systemctl reload ssh`(または `sshd`。自動で判定)。既に入っている SSH の接続は切れません。
   - `/etc/ssh/sshd_config` に `Include /etc/ssh/sshd_config.d/*.conf` の行がないときは、案内を出して止まります(sshd_config 本体は書き換えません)。親フォルダ(`/var/data` など)が root 所有でない・他の人が書ける場合も、案内を出して止まります。
   - PC の公開鍵の登録は、各PCで `tools/pc/README-gmp-upload.md` の手順3(`type 鍵.pub | ssh root@VPS "sh …/setup-gmp-inbox-user.sh -"`)をします。登録後に `sftp gmpup@VPS` で `ls /inbox` が見え、`ssh gmpup@VPS` ではシェルに入れない(`This service allows sftp connections only.`)ことを確かめます。

2. **まず `--dry-run` で確かめる**(何も動かしません):

```bash
cd /var/www/webdock && node cli/inbox-import.js --dry-run
```

3. **cron を設置する**(`@NODE@` を、この機械の `command -v node` で埋めて置きます。本番の node は `/usr/bin/node` とは限らないため):

```bash
cd /var/www/webdock && sed "s#@NODE@#$(command -v node)#" ops/cron.d/webdock-inbox-import.template | sudo tee /etc/cron.d/webdock-inbox-import >/dev/null && sudo chmod 644 /etc/cron.d/webdock-inbox-import && cat /etc/cron.d/webdock-inbox-import
```

   設置後、`node` のパスが入っているか(`@NODE@` が残っていないか)を表示で確かめます。ログは `/var/log/webdock-inbox-import.log`。止めるときは `sudo rm /etc/cron.d/webdock-inbox-import`。

4. 管理画面を使うプロセス(pm2)が `data/` と受け取りフォルダを読めること(`_error` から戻す操作は、管理画面のプロセスが `_error` と `<PC名>/` に書けることが必要です。root で動いていれば問題ありません)。

### PC側

`tools/pc/gmp-upload.ps1`(会社PCでは .ps1 のダウンロードがブロックされるので、同じ中身の `gmp-upload.ps1.txt` もあります)と、手順書 `tools/pc/README-gmp-upload.md`。送れた CSV は県ごとのフォルダへ移し、一定の日数がたったらごみ箱へ入れます(設定と注意は手順書)。送った記録は `_送信済み.txt`、動きの記録は `_送信ログ.txt`。

- テスト: `node test/inbox.test.js`(DB・ネットワーク・実際の取り込み不要。`npm test` にも含む)・`node test/setup-inbox.test.js`(設置スクリプト。実際の /etc/ssh は触らず、`SSHD_TEST_CMD` などで差し替え。root で useradd があるときだけ動き、なければスキップ)。管理画面の部分は `node test/admin.test.js`。

