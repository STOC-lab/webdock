# gmp-upload.ps1 ― gmp.exe が作った gmp_*.csv(と食べログ tb_csv_*.csv・HPB 美容サロン一覧_*.csv)を、VPS の受け取りフォルダへ sftp で自動で送る(PowerShell 5.1 で動きます)
#   元のファイルは動かしません(移動も削除もしません)。送った記録は各フォルダの _送信済み.txt、動きの記録は各フォルダの _送信ログ.txt。
#   ※このファイルは「BOM付きUTF-8」で保存されています。メモ帳で開き直して保存するときも、文字コードは「UTF-8(BOM付き)」のままにしてください。
#   使い方は README-gmp-upload.md を見てください。タスクスケジューラから30分ごとに動かします。

# ===== ここだけ、PCごとに書き換えます =====
$SrcDir        = 'C:\gmp\out'                              # gmp の出力フォルダ(gmp_大阪府_日時.csv ができるフォルダ)
$PcName        = 'note'                                    # このPCの名前: note(自宅ノート) / stoc(会社) / toc(TOC回線) のどれか
$KeyFile       = Join-Path $env:USERPROFILE '.ssh\gmpup'   # 秘密鍵(README の手順で作ったもの)
$VpsHost       = 'gmpup@162.43.32.37'                      # 送り先(ユーザー@VPSのアドレス)
$MinAgeMinutes = 15                                        # 最終更新からこの分数がたったファイルだけ送る(書き込み中を避けるため)

# 複数のフォルダを送るときだけ、下の $Sources に書きます。書いたときは、上の $SrcDir は使いません(@() のままなら、今までどおり $SrcDir の gmp_*.csv を送ります)
#   Dir=送るファイルがあるフォルダ / Pattern=gmp_*.csv・tb_csv_*.csv・美容サロン一覧_*.csv(tabelog_*・hpb_* の .csv / .tsv も可) / Remote=送り先(/inbox/note・stoc・toc・tabelog・hpb)
# $Sources = @(
#   @{ Dir = 'H:\自動化実行プログラム\GMAP';             Pattern = 'gmp_*.csv';     Remote = '/inbox/stoc' }
#   @{ Dir = 'H:\自動化実行プログラム\自社HPB\bty_csv'; Pattern = '美容サロン一覧_*.csv'; Remote = '/inbox/hpb' }
#   @{ Dir = 'C:\tabelog\out';                          Pattern = 'tb_csv_*.csv';          Remote = '/inbox/tabelog' }
# )
$Sources = @()
# =========================================

$ErrorActionPreference = 'Continue'
$RemoteBase = '/inbox'                                     # VPS側は SFTP 専用+フォルダに閉じ込めなので、パスは /inbox/<PC名>/ になる
$StageDir   = Join-Path $env:ProgramData 'gmp-upload'      # 送る前に英数字の名前でコピーを置く場所(日本語の名前をsftpに渡さないため)。バッチファイルもここに作る
# 後方互換: $Sources が空なら、今までの $SrcDir / $PcName の1フォルダ
$Sources = @($Sources | Where-Object { $_ })
if ($Sources.Count -eq 0) { $Sources = @(@{ Dir = $SrcDir; Pattern = 'gmp_*.csv'; Remote = ($RemoteBase + '/' + $PcName) }) }
$LogFile    = Join-Path $Sources[0].Dir '_送信ログ.txt'
$Utf8       = New-Object System.Text.UTF8Encoding($false)
$Inv        = [System.Globalization.CultureInfo]::InvariantCulture

# 県名(日本語)→ ローマ字。VPS側(src/inboxImport.js)の表と同じです。送る名前を英数字にしても、画面に県名が出ます
$PrefJa = @('北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県','茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県','新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県','三重県','滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県','鳥取県','島根県','岡山県','広島県','山口県','徳島県','香川県','愛媛県','高知県','福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県')
$PrefEn = @('hokkaido','aomori','iwate','miyagi','akita','yamagata','fukushima','ibaraki','tochigi','gunma','saitama','chiba','tokyo','kanagawa','niigata','toyama','ishikawa','fukui','yamanashi','nagano','gifu','shizuoka','aichi','mie','shiga','kyoto','osaka','hyogo','nara','wakayama','tottori','shimane','okayama','hiroshima','yamaguchi','tokushima','kagawa','ehime','kochi','fukuoka','saga','nagasaki','kumamoto','oita','miyazaki','kagoshima','okinawa')

function Write-Log([string]$msg) {
    $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss', $Inv) + '  ' + $msg
    try {
        if ((Test-Path -LiteralPath $LogFile) -and ((Get-Item -LiteralPath $LogFile).Length -gt 1MB)) {
            Move-Item -LiteralPath $LogFile -Destination ($LogFile + '.old') -Force
        }
        [System.IO.File]::AppendAllText($LogFile, $line + "`r`n", $Utf8)
    } catch { }
    Write-Host $line
}

# VPSが受け取る名前の形(先頭と拡張子の組)
$Accepted = '^(gmp_.+\.csv|(tabelog|tb_csv|hpb|美容サロン一覧)_.+\.(csv|tsv))$'

# ファイルの中身の先頭(最大50行)の住所から県を読む(食べログ・HPB の収集ツールはファイル名に県が無いため)。読めなければ ''
function Get-ContentPref($file) {
    try {
        $buf = New-Object byte[] 65536
        $fs = [System.IO.File]::Open($file.FullName, 'Open', 'Read', 'ReadWrite')
        try { $n = $fs.Read($buf, 0, $buf.Length) } finally { $fs.Dispose() }
        $text = [System.Text.Encoding]::UTF8.GetString($buf, 0, $n)
        $bom = $n -ge 3 -and $buf[0] -eq 0xEF -and $buf[1] -eq 0xBB -and $buf[2] -eq 0xBF
        # BOM が無く UTF-8 で読めない文字が多いときは Shift_JIS(末尾で文字が切れる分の数個は許す)
        if (-not $bom -and ($text.Split([char]0xFFFD).Length - 1) -gt 3) { $text = [System.Text.Encoding]::GetEncoding(932).GetString($buf, 0, $n) }
        $count = @{}
        foreach ($line in ($text -split "`n" | Select-Object -Skip 1 -First 50)) {
            # 項目の先頭にある県名だけを数える(住所の欄)
            $m = [regex]::Match($line, '(?:^|[,\t])"?(?:〒?[0-9-]{7,8}\s*)?(' + ($PrefJa -join '|') + ')')
            if ($m.Success) { $count[$m.Groups[1].Value] = 1 + $count[$m.Groups[1].Value] }
        }
        if ($count.Count -eq 0) { return '' }
        return ($count.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 1).Key
    } catch { return '' }
}

# VPSへ送る名前:
#   食べログ・HPB の収集ツールの名前(tb_csv_… / 美容サロン一覧_…)は tabelog_<県>_<日時> / hpb_<県>_<日時> にする(県が読めなければ x)
#   それ以外は、英数字・_・-・. だけならそのまま。日本語などが入っていたら <gmp|tabelog|hpb>_<県のローマ字>_<日時>.<csv|tsv> にする
function Get-SafeName($file) {
    $name = $file.Name
    if ($name -match '^(tb_csv|美容サロン一覧)_.*\.(csv|tsv)$') {
        $kind = 'hpb'; if ($Matches[1] -eq 'tb_csv') { $kind = 'tabelog' }
        $ext = '.' + $Matches[2].ToLowerInvariant()
        $when = $file.LastWriteTime.ToString('yyyyMMdd_HHmmss', $Inv)
        if ($name -match '([0-9]{8}_[0-9]{6})') { $when = $Matches[1] }
        $i = [array]::IndexOf($PrefJa, (Get-ContentPref $file))
        $p = 'x'; if ($i -ge 0) { $p = $PrefEn[$i] }
        return $kind + '_' + $p + '_' + $when + $ext
    }
    if ($name -cmatch '^(gmp_[A-Za-z0-9_.-]+\.csv|(tabelog|hpb)_[A-Za-z0-9_.-]+\.(csv|tsv))$' -and -not $name.Contains('..')) { return $name }
    $stamp = $file.LastWriteTime.ToString('yyyyMMdd-HHmmss', $Inv)
    $kind = 'gmp'; $ext = '.csv'
    if ($name -match '^(tabelog|hpb)_.*\.(csv|tsv)$') { $kind = $Matches[1].ToLowerInvariant(); $ext = '.' + $Matches[2].ToLowerInvariant() }
    $pref = ''; $rest = ''
    if ($name -match '^(?:gmp|tabelog|hpb)_(.+?)_(.+)\.(?:csv|tsv)$') { $pref = $Matches[1]; $rest = $Matches[2] }
    elseif ($name -match '^(?:tabelog|hpb)_(.+)\.(?:csv|tsv)$') { $pref = $Matches[1] }
    $i = [array]::IndexOf($PrefJa, $pref)
    if ($i -ge 0) {
        if ($rest -cmatch '^[A-Za-z0-9_-]+$') { return $kind + '_' + $PrefEn[$i] + '_' + $rest + $ext }
        return $kind + '_' + $PrefEn[$i] + '_' + $stamp + $ext
    }
    return $kind + '_x_' + $stamp + '_' + $file.Length + $ext
}

function Get-Key($file) {
    return $file.Name + "`t" + $file.Length + "`t" + $file.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss', $Inv)
}

# 同時に2つ動かさない
$mutexName = 'Local\gmp-upload-' + $PcName
$created = $false
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$created)
if (-not $created) { Write-Log '前回の送信がまだ動いているので、何もしません。'; exit 0 }

$sentNow = 0; $failNow = 0; $exitCode = 0
try {
    if ($PcName -notmatch '^[a-z0-9][a-z0-9_-]{0,30}$') { Write-Log ('PC名が正しくありません: ' + $PcName); exit 1 }
    if (-not (Test-Path -LiteralPath $KeyFile)) { Write-Log ('鍵のファイルが見つかりません: ' + $KeyFile); exit 1 }
    foreach ($exe in 'sftp.exe') {
        if (-not (Get-Command $exe -ErrorAction SilentlyContinue)) { Write-Log ($exe + ' が見つかりません(Windows の設定で「OpenSSH クライアント」を追加してください)。'); exit 1 }
    }
    New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

    foreach ($src in $Sources) {
    # 記録はフォルダごと
    if (-not $src.Dir -or -not (Test-Path -LiteralPath $src.Dir)) { Write-Log ('送るフォルダが見つかりません: ' + $src.Dir); $exitCode = 1; continue }
    $LogFile  = Join-Path $src.Dir '_送信ログ.txt'
    $SentFile = Join-Path $src.Dir '_送信済み.txt'
    if ($src.Remote -cnotmatch '^/inbox/[a-z0-9][a-z0-9_-]{0,30}$') { Write-Log ('送り先(Remote)が正しくありません: ' + $src.Remote); $exitCode = 1; continue }

    # 送信済みの記録(ファイル名<TAB>大きさ<TAB>更新日時<TAB>送った名前)
    $sent = @{}
    if (Test-Path -LiteralPath $SentFile) {
        foreach ($l in [System.IO.File]::ReadAllLines($SentFile, $Utf8)) {
            $p = $l.Split("`t")
            if ($p.Length -ge 3) { $sent[$p[0] + "`t" + $p[1] + "`t" + $p[2]] = $true }
        }
    }

    $limit = (Get-Date).AddMinutes(-$MinAgeMinutes)
    $targets = @(Get-ChildItem -LiteralPath $src.Dir -Filter $src.Pattern -File |
        Where-Object { $_.Name -match $Accepted -and $_.LastWriteTime -le $limit -and $_.Length -gt 0 -and -not $sent.ContainsKey((Get-Key $_)) } |
        Sort-Object LastWriteTime)
    if ($targets.Count -eq 0) { Write-Log ('送るファイルはありません。(' + $src.Pattern + ')'); continue }
    Write-Log ('送るファイル ' + $targets.Count + '件(古い順に送ります)')

    $sftpOpt = @('-i', $KeyFile, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=30')
    $consecutiveFail = 0
    foreach ($f in $targets) {
        $safe = Get-SafeName $f
        $tmpRemote = $src.Remote + '/.tmp_' + $safe
        $finRemote = $src.Remote + '/' + $safe
        $stage = Join-Path $StageDir $safe
        $batch = Join-Path $StageDir 'put.batch'
        $ok = $false
        try {
            Copy-Item -LiteralPath $f.FullName -Destination $stage -Force
            # sftp のバッチ: (1) ドット始まりの仮の名前で置く(VPS側は、ドット始まりのファイルを取り込まない)
            #               (2) 本名に変える  (3) 大きさを確かめるために一覧を出す。どれかが失敗すると、そこで止まって終了コードが0以外になる
            $lines = @(
                ('put "' + $stage.Replace('\', '/') + '" ' + $tmpRemote),
                ('rename ' + $tmpRemote + ' ' + $finRemote),
                ('ls -l ' + $finRemote)
            )
            [System.IO.File]::WriteAllText($batch, ($lines -join "`n") + "`n", $Utf8)
            $o1 = & sftp.exe @sftpOpt -b $batch $VpsHost 2>&1
            $text = ($o1 | Out-String)
            $code = $LASTEXITCODE
            if ($code -ne 0) {
                # 置いた途中のファイルがあれば消しておく(失敗しても気にしない)
                [System.IO.File]::WriteAllText($batch, '-rm ' + $tmpRemote + "`n", $Utf8)
                & sftp.exe @sftpOpt -b $batch $VpsHost 2>&1 | Out-Null
                throw ('sftp が失敗しました(終了コード ' + $code + '): ' + $text.Trim())
            }
            # ls -l の行(-rw-r--r-- 1 gmpup gmpup 12345 Dec 21 12:00 名前)から大きさを読む。読めなければ、置いて名前を変えるのが成功したことだけで判断する
            $m = [regex]::Match($text, '(?m)^[-l][rwx-]{9}\s+\S+\s+\S+\s+\S+\s+(\d+)\s+.*' + [regex]::Escape($safe) + '\s*$')
            if ($m.Success -and $m.Groups[1].Value -ne [string]$f.Length) { throw ('VPS上の大きさが違います(元 ' + $f.Length + ' / VPS ' + $m.Groups[1].Value + ')') }
            $ok = $true
        } catch {
            Write-Log ('失敗: ' + $f.Name + ' → ' + $_.Exception.Message)
        } finally {
            Remove-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $batch -Force -ErrorAction SilentlyContinue
        }
        if ($ok) {
            $rec = (Get-Key $f) + "`t" + $safe + "`r`n"
            [System.IO.File]::AppendAllText($SentFile, $rec, $Utf8)
            $sentNow++; $consecutiveFail = 0
            Write-Log ('送信OK: ' + $f.Name + ' → ' + $src.Remote + '/' + $safe + ' (' + [math]::Round($f.Length / 1MB, 1) + ' MB)')
        } else {
            $failNow++; $consecutiveFail++
            if ($consecutiveFail -ge 3) { Write-Log '3回続けて失敗したので、このフォルダは今回は終わります(次回やり直します)。'; break }
        }
    }
    Write-Log ('終了(' + $src.Pattern + '): 送信OK ' + $sentNow + '件 / 失敗 ' + $failNow + '件(合計)')
    }
    if ($failNow -gt 0) { $exitCode = 1 }
} finally {
    if ($created) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
exit $exitCode
