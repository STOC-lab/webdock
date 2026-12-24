# gmp の CSV・食べログ / HPB の CSV を、VPS へ自動で送る(PC側)

gmp.exe が作った `gmp_<県>_<日時>.csv` を、30分ごとに自動で VPS の受け取りフォルダへ送ります。VPS 側が15分ごとに、1ファイルずつ倉庫へ取り込みます(取り込み結果は管理画面「取り込み」の下の「自動取り込みの記録」に出ます)。

- 元のファイルは**動かしません**(移動・削除しません)。別の場所へ保存し直して使っていても大丈夫です。
- 送るのは、最終更新から15分以上たった `gmp_*.csv` だけ(gmp が書き込み中のファイルは送りません)。
- 送ったファイルは `_送信済み.txt` に記録して、二度送りません。失敗したら次回(30分後)にやり直します。
- 日本語のファイル名は、送るときだけ英数字にします(`gmp_大阪府_20261217-135015.csv` → `gmp_osaka_20261217-135015.csv`)。県名は CSV の住所から取り込まれるので、取り込みには影響しません。管理画面には県名で出ます。

食べログの `tb_csv_<日時>.csv`・ホットペッパービューティーの `美容サロン一覧_<日時>.csv` も、同じしくみで送れます(手順5の「複数のフォルダを送るとき」)。VPS では掲載の表に取り込みます(倉庫の店との名寄せは、まだしていません)。

PC の名前は `note`(自宅ノートPC)・`stoc`(会社PC)・`toc`(TOC回線のPC)のどれかを使います。VPS の受け取りフォルダは、この3つと、取り込み元で分けたいとき用の `tabelog`・`hpb` です(どのフォルダに置いても、取り込み方はファイル名の先頭 `gmp_` / `tabelog_`(`tb_csv_`)/ `hpb_`(`美容サロン一覧_`)で決まります)。食べログ・HPB を初めて使うときは、手順0をもう一度実行してフォルダを作ってください。

## 0. 先に(1回だけ・VPS側)

VPS で、送り口専用のユーザー(SFTP 専用・シェルなし)と受け取りフォルダを作ります(手順は README.md の「自動取り込み」の節)。これは1回だけ。すでに済んでいれば飛ばします。

## 1. PowerShell を開く

1. キーボードの **Windows キー** を押して、`powershell` と打ちます。
2. 出てきた **「Windows PowerShell」**(青いアイコン)をクリックして開きます。右に「管理者として実行」と出ますが、**普通に開く**ので大丈夫です。
   - 「PowerShell 7」など別のものが出たら、必ず「Windows PowerShell」のほうを開いてください(下の鍵づくりの書き方が、7 では変わるためです)。
3. 以降のコマンドは、**黒い枠(青い枠)をクリックしてから、貼り付けて Enter** です。貼り付けは、右クリックで入ります。ブロック全部を一度に貼って大丈夫です。

## 2. 鍵を作る(PCごとに1回)

次のブロックを貼って Enter。途中で何も聞かれません(パスフレーズなしの鍵を作ります)。

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
if (Test-Path "$env:USERPROFILE\.ssh\gmpup") { Write-Host "鍵はすでにあります。作り直さず、そのまま使います。" } else { ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\gmpup" -N '""' -C "gmp-upload-$env:COMPUTERNAME" }
Get-Content "$env:USERPROFILE\.ssh\gmpup.pub"
```

最後に `ssh-ed25519 AAAA… gmp-upload-PC名` と出れば成功です(この1行が「公開鍵」で、見られても大丈夫です。`gmpup`(拡張子なし)は秘密鍵なので、人に渡さないでください)。

> `C:\Users\` の下の自分のフォルダ名に日本語が入っている PC では、`ssh` が鍵を見つけられないことがあります。そのときは、上のブロックの `$env:USERPROFILE\.ssh` を `C:\gmp-upload\ssh`(先に作っておく)に置き換えて、手順5の設定 `$KeyFile` も同じ場所にしてください。

## 3. 公開鍵を VPS の gmpup に登録する(PCごとに1回)

VPS に root で入れる、いつもの SSH を使います(パスワードか鍵を聞かれたら、いつものとおり入力します)。次のブロックを貼って Enter。`root@162.43.32.37` は、いつも VPS に入るときのユーザー・アドレスに合わせてください。

```powershell
type "$env:USERPROFILE\.ssh\gmpup.pub" | ssh root@162.43.32.37 "sh /var/www/webdock/ops/setup-gmp-inbox-user.sh -"
```

`鍵を登録しました。`(または `この鍵はすでに登録されています。`)と出れば成功です。

次に、**送れることを確かめます**。2つとも貼って Enter します。

(1) SFTP で入れること(`sftp>` と出たら、`ls /inbox` と打って Enter → `note` `stoc` `toc` `tabelog` `hpb` が見えれば成功。`exit` で出ます):

```powershell
sftp -i "$env:USERPROFILE\.ssh\gmpup" -o BatchMode=yes -o StrictHostKeyChecking=accept-new gmpup@162.43.32.37
```

(2) シェルには入れないこと(`This service allows sftp connections only.` と出て、すぐ切れれば正常です。コマンドが打てる画面になったら**異常**なので、そのまま連絡してください):

```powershell
ssh -i "$env:USERPROFILE\.ssh\gmpup" -o BatchMode=yes gmpup@162.43.32.37
```

初めて接続するときに VPS を覚えさせる(`accept-new`)ため、`Warning: Permanently added …` と出ますが、正常です。送り口(gmpup)は、SFTP だけで、VPS の `/var/data/gmp-in` の中(PC からは `/inbox/` に見える)にファイルを置くことしかできません。

## 4. スクリプトを置く

次のブロックを貼って Enter。VPS からスクリプトを受け取って `C:\gmp-upload\gmp-upload.ps1` に置きます(ブラウザでダウンロードしないので、会社PCでもブロックされません)。

```powershell
New-Item -ItemType Directory -Force "C:\gmp-upload" | Out-Null
scp root@162.43.32.37:/var/www/webdock/tools/pc/gmp-upload.ps1.txt C:\gmp-upload\gmp-upload.ps1
Get-ChildItem C:\gmp-upload
```

> もし `.ps1.txt` のほうを手で持ってきた(メール・USBなど)ときは、`C:\gmp-upload\` に置いて、名前の最後の `.txt` を消して `gmp-upload.ps1` にしてください。

> **すでに使っているPCのスクリプトを新しくするとき**は、この手順4で上書きすると設定が元に戻ります。先に `$SrcDir` と `$PcName` を控えてから上書きし、手順5をもう一度してください。

## 5. 設定を書き換える(PCごとに1回)

次のブロックで、メモ帳でスクリプトを開きます。

```powershell
notepad C:\gmp-upload\gmp-upload.ps1
```

先頭の「ここだけ、PCごとに書き換えます」の枠の中の、次の2行だけを直します。

| 行 | 書き換え |
| --- | --- |
| `$SrcDir = 'C:\gmp\out'` | gmp.exe が `gmp_….csv` を出すフォルダ(CSV が実際にできるフォルダの場所)に。`'` の中だけ変えます |
| `$PcName = 'note'` | 自宅ノートPCなら `note`、会社PCなら `stoc`、TOC回線のPCなら `toc` |

ほかの行(`$KeyFile`・`$VpsHost`・`$MinAgeMinutes`)は、そのままで動きます。直したら、メモ帳の「ファイル」→「上書き保存」で閉じます(文字コードは変えないでください)。

書き換えたか確かめます。

```powershell
Select-String -Path C:\gmp-upload\gmp-upload.ps1 -Pattern '^\$(SrcDir|PcName|KeyFile|VpsHost|MinAgeMinutes|Sources) |^\s*@\{ Dir'
```

### 複数のフォルダを送るとき(食べログ・HPB も送る)

同じ枠の中の `$Sources = @()` の行を、次の形に書き換えます(送らないものの行は消します。フォルダの場所は、そのPCで実際にファイルができる場所にします)。

```powershell
$Sources = @(
  @{ Dir = 'H:\自動化実行プログラム\GMAP';             Pattern = 'gmp_*.csv';     Remote = '/inbox/stoc' }
  @{ Dir = 'H:\自動化実行プログラム\自社HPB\bty_csv'; Pattern = '美容サロン一覧_*.csv'; Remote = '/inbox/hpb' }
  @{ Dir = 'C:\tabelog\out';                          Pattern = 'tb_csv_*.csv';          Remote = '/inbox/tabelog' }
)
```

- `$Sources` を書くと、上の `$SrcDir` は使いません。**gmp の CSV も、この中に書いてください**(書かないと送られなくなります)。
- `$Sources = @()` のままなら、今までどおり `$SrcDir` の `gmp_*.csv` だけを `$PcName` のフォルダへ送ります。
- `_送信済み.txt` と `_送信ログ.txt` は、`Dir` のフォルダごとにできます。
- `Pattern` は `gmp_*.csv`・`tb_csv_*.csv`・`美容サロン一覧_*.csv` です(`tabelog_*`・`hpb_*` の .csv / .tsv も可。ファイル名がこの形でないものは送りません)。
- `tb_csv_…` と `美容サロン一覧_…` は、送るときに `tabelog_<県>_<日時>.csv`・`hpb_<県>_<日時>.csv` という名前にします。県はファイルの先頭の住所から読み、読めなければ `x` です。

### すでに手で取り込み済みのファイルがあるとき(最初の1回だけ)

(食べログ・HPB のフォルダで使うときは、下の `$src` をそのフォルダに、`'gmp_*.csv'` を `'tb_csv_*.csv'` か `'美容サロン一覧_*.csv'` に変えます。)

そのまま動かすと、`$SrcDir` にある**今までの gmp_*.csv を全部**送ってしまいます(すでに手で取り込んだ分も、全国分だと大きいです)。今あるファイルは送らない(「送信済み」にする)ときは、次のブロックを貼ります(`$src` は上の `$SrcDir` と同じにします)。

```powershell
$src = 'C:\gmp\out'
$inv = [System.Globalization.CultureInfo]::InvariantCulture
Get-ChildItem -LiteralPath $src -Filter 'gmp_*.csv' -File | ForEach-Object { $_.Name + "`t" + $_.Length + "`t" + $_.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss', $inv) + "`t(手で取り込み済み)" } | Out-File -LiteralPath (Join-Path $src '_送信済み.txt') -Encoding utf8 -Append
(Get-Content -LiteralPath (Join-Path $src '_送信済み.txt')).Count
```

最後の数字が、「送信済み」にしたファイルの数です。

## 6. 手で1回動かして確かめる

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File C:\gmp-upload\gmp-upload.ps1
```

`送信OK: … → /inbox/note/gmp_osaka_….csv` のように出れば成功です。ファイルが大きいと数分かかります。失敗したときの理由は `$SrcDir\_送信ログ.txt` にも残ります。

VPS 側で届いたかは、管理画面(`/admin/warehouse/import`)の「取り込み待ち」に出ます。15分以内に自動で取り込まれ、「最近の取り込み」に移ります。

## 7. 30分ごとに自動で動かす(タスクスケジューラ)

次のブロックを貼って Enter。**ログオンしているときだけ**動く、いちばん簡単な設定です(管理者権限もパスワードも要りません)。PC がスリープ中は動かず、復帰したあとに動きます。

```powershell
$act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\gmp-upload\gmp-upload.ps1"'
$trg = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Days 3650)
$set = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 6)
$pri = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive
Register-ScheduledTask -TaskName 'gmp-upload' -Action $act -Trigger $trg -Settings $set -Principal $pri -Description 'gmpのCSVをVPSへ送る' -Force | Out-Null
Get-ScheduledTask -TaskName 'gmp-upload' | Get-ScheduledTaskInfo
```

`NextRunTime` に2分後くらいの時刻が出れば登録できています。「アクセスが拒否されました」と出たときは、そのPCでは管理者権限が必要です(PowerShell を右クリック →「管理者として実行」で開き直して、同じブロックをもう一度)。

> ログオンしていなくても動かしたい(PCを起動したまま誰もログインしない)場合は、管理者権限とWindowsのパスワードが要ります。その場合は別途ご相談ください。

## 8. 止め方・消し方

**一時的に止める / また動かす**

```powershell
Disable-ScheduledTask -TaskName 'gmp-upload'
Enable-ScheduledTask -TaskName 'gmp-upload'
```

**自動実行をやめる(消す)**

```powershell
Unregister-ScheduledTask -TaskName 'gmp-upload' -Confirm:$false
```

スクリプトも消すときは `Remove-Item -Recurse C:\gmp-upload`、記録も消すときは `$SrcDir` の `_送信済み.txt` と `_送信ログ.txt` を消します。(`_送信済み.txt` を消すと、次に動かしたとき全部また送ります。)

**このPCから送れなくする(鍵を無効にする)** … VPS で、`/home/gmpup/.ssh/authorized_keys` の、そのPCの行(行末が `gmp-upload-PC名`)を消します。

```bash
sed -i '/gmp-upload-PC名/d' /home/gmpup/.ssh/authorized_keys
```

(`PC名` は、手順2で表示された行の最後の名前に置き換えます。)

## うまくいかないとき

| 出ること | 原因と直し方 |
| --- | --- |
| `Permission denied (publickey)` | 手順3の公開鍵の登録がまだ、または別の鍵を登録した。手順3をもう一度 |
| `鍵のファイルが見つかりません` | `$KeyFile` の場所に鍵がない。手順2をもう一度(日本語のユーザー名のときは手順2の注意) |
| `sftp.exe が見つかりません` | Windows の「設定 → アプリ → オプション機能」で「OpenSSH クライアント」を追加 |
| `VPS上の大きさが違います` | 送信中に途切れた。次回(30分後)に自動でやり直します |
| `sftp が失敗しました` と `Couldn't rename`(同じ名前がまだ VPS にある) | 前に送ったファイルがまだ取り込み待ち。取り込まれたあとの次回に自動で通ります |
| 何も送られない | 最終更新から15分たっていない、または `_送信済み.txt` に載っている。`_送信ログ.txt` を見る |
