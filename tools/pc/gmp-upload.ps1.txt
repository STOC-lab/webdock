# gmp-upload.ps1 ― gmp.exe が作った gmp_*.csv を、VPS の受け取りフォルダへ自動で送る(PowerShell 5.1 で動きます)
#   元のファイルは動かしません(移動も削除もしません)。送った記録は $SrcDir\_送信済み.txt、動きの記録は $SrcDir\_送信ログ.txt。
#   ※このファイルは「BOM付きUTF-8」で保存されています。メモ帳で開き直して保存するときも、文字コードは「UTF-8(BOM付き)」のままにしてください。
#   使い方は README-gmp-upload.md を見てください。タスクスケジューラから30分ごとに動かします。

# ===== ここだけ、PCごとに書き換えます =====
$SrcDir        = 'C:\gmp\out'                              # gmp の出力フォルダ(gmp_大阪府_日時.csv ができるフォルダ)
$PcName        = 'note'                                    # このPCの名前: note(自宅ノート) / stoc(会社) / toc(TOC回線) のどれか
$KeyFile       = Join-Path $env:USERPROFILE '.ssh\gmpup'   # 秘密鍵(README の手順で作ったもの)
$VpsHost       = 'gmpup@162.43.32.37'                      # 送り先(ユーザー@VPSのアドレス)
$MinAgeMinutes = 15                                        # 最終更新からこの分数がたったファイルだけ送る(書き込み中を避けるため)
# =========================================

$ErrorActionPreference = 'Continue'
$RemoteBase = '/var/data/gmp/inbox'
$StageDir   = Join-Path $env:ProgramData 'gmp-upload'      # 送る前に英数字の名前でコピーを置く場所(日本語の名前をscpに渡さないため)
$SentFile   = Join-Path $SrcDir '_送信済み.txt'
$LogFile    = Join-Path $SrcDir '_送信ログ.txt'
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

# VPSへ送る名前: 英数字・_・-・. だけならそのまま。日本語などが入っていたら gmp_<県のローマ字>_<日時>.csv にする
function Get-SafeName($file) {
    $name = $file.Name
    if ($name -cmatch '^gmp_[A-Za-z0-9_.-]+\.csv$' -and -not $name.Contains('..')) { return $name }
    $stamp = $file.LastWriteTime.ToString('yyyyMMdd-HHmmss', $Inv)
    if ($name -match '^gmp_(.+?)_(.+)\.csv$') {
        $i = [array]::IndexOf($PrefJa, $Matches[1])
        if ($i -ge 0) {
            $rest = $Matches[2]
            if ($rest -cmatch '^[A-Za-z0-9_-]+$') { return 'gmp_' + $PrefEn[$i] + '_' + $rest + '.csv' }
            return 'gmp_' + $PrefEn[$i] + '_' + $stamp + '.csv'
        }
    }
    return 'gmp_x_' + $stamp + '_' + $file.Length + '.csv'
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
    if (-not (Test-Path -LiteralPath $SrcDir)) { Write-Log ('gmp の出力フォルダが見つかりません: ' + $SrcDir); exit 1 }
    if (-not (Test-Path -LiteralPath $KeyFile)) { Write-Log ('鍵のファイルが見つかりません: ' + $KeyFile); exit 1 }
    foreach ($exe in 'scp.exe', 'ssh.exe') {
        if (-not (Get-Command $exe -ErrorAction SilentlyContinue)) { Write-Log ($exe + ' が見つかりません(Windows の設定で「OpenSSH クライアント」を追加してください)。'); exit 1 }
    }
    New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

    # 送信済みの記録(ファイル名<TAB>大きさ<TAB>更新日時<TAB>送った名前)
    $sent = @{}
    if (Test-Path -LiteralPath $SentFile) {
        foreach ($l in [System.IO.File]::ReadAllLines($SentFile, $Utf8)) {
            $p = $l.Split("`t")
            if ($p.Length -ge 3) { $sent[$p[0] + "`t" + $p[1] + "`t" + $p[2]] = $true }
        }
    }

    $limit = (Get-Date).AddMinutes(-$MinAgeMinutes)
    $targets = @(Get-ChildItem -LiteralPath $SrcDir -Filter 'gmp_*.csv' -File |
        Where-Object { $_.LastWriteTime -le $limit -and $_.Length -gt 0 -and -not $sent.ContainsKey((Get-Key $_)) } |
        Sort-Object LastWriteTime)
    if ($targets.Count -eq 0) { Write-Log '送るファイルはありません。'; exit 0 }
    Write-Log ('送るファイル ' + $targets.Count + '件(古い順に送ります)')

    $sshOpt = @('-i', $KeyFile, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=30')
    $consecutiveFail = 0
    foreach ($f in $targets) {
        $safe = Get-SafeName $f
        $tmpRemote = $RemoteBase + '/' + $PcName + '/.tmp_' + $safe
        $finRemote = $RemoteBase + '/' + $PcName + '/' + $safe
        $stage = Join-Path $StageDir $safe
        $ok = $false
        try {
            Copy-Item -LiteralPath $f.FullName -Destination $stage -Force
            # (1) ドット始まりの仮の名前で送る(VPS側は、ドット始まりのファイルを取り込まない)
            $dest = "${VpsHost}:${tmpRemote}"
            $o1 = & scp.exe @sshOpt $stage $dest 2>&1
            if ($LASTEXITCODE -ne 0) { throw ('scp が失敗しました(終了コード ' + $LASTEXITCODE + '): ' + (($o1 | Out-String).Trim())) }
            # (2) 本名にして、VPS上の大きさが同じか確かめる
            $remoteCmd = 'mv ' + $tmpRemote + ' ' + $finRemote + ' && stat -c %s ' + $finRemote
            $o2 = & ssh.exe @sshOpt $VpsHost $remoteCmd 2>&1
            if ($LASTEXITCODE -ne 0) { throw ('ssh(名前の変更)が失敗しました(終了コード ' + $LASTEXITCODE + '): ' + (($o2 | Out-String).Trim())) }
            $remoteSize = ($o2 | Out-String).Trim().Split("`n")[-1].Trim()
            if ($remoteSize -ne [string]$f.Length) { throw ('VPS上の大きさが違います(元 ' + $f.Length + ' / VPS ' + $remoteSize + ')') }
            $ok = $true
        } catch {
            Write-Log ('失敗: ' + $f.Name + ' → ' + $_.Exception.Message)
        } finally {
            Remove-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue
        }
        if ($ok) {
            $rec = (Get-Key $f) + "`t" + $safe + "`r`n"
            [System.IO.File]::AppendAllText($SentFile, $rec, $Utf8)
            $sentNow++; $consecutiveFail = 0
            Write-Log ('送信OK: ' + $f.Name + ' → ' + $PcName + '/' + $safe + ' (' + [math]::Round($f.Length / 1MB, 1) + ' MB)')
        } else {
            $failNow++; $consecutiveFail++
            if ($consecutiveFail -ge 3) { Write-Log '3回続けて失敗したので、今回は終わります(次回やり直します)。'; break }
        }
    }
    Write-Log ('終了: 送信OK ' + $sentNow + '件 / 失敗 ' + $failNow + '件')
    if ($failNow -gt 0) { $exitCode = 1 }
} finally {
    if ($created) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
exit $exitCode
