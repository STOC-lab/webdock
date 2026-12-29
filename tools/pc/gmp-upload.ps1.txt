# gmp-upload.ps1 ― gmp.exe が作った gmp_*.csv(と食べログ tb_csv_*.csv・HPB 美容サロン一覧_*.csv)を、VPS の受け取りフォルダへ sftp で自動で送る(PowerShell 5.1 で動きます)
#   送れたCSVは県ごとのフォルダ($ArchiveDir。空なら、送ったフォルダの下の「送信済み\<県名>」)へ移し、移してから $KeepDays 日たったら消します。
#   送った記録は各フォルダの _送信済み.txt、移した記録は移し先の _移動の記録.txt、動きの記録は各フォルダの _送信ログ.txt。
#   ※このファイルは「BOM付きUTF-8」で保存されています。メモ帳で開き直して保存するときも、文字コードは「UTF-8(BOM付き)」のままにしてください。
#   使い方は README-gmp-upload.md を見てください。タスクスケジューラから30分ごとに動かします。
#   -ListOnly を付けると、送信・移動・削除を何もせず、今消す対象になるファイルの一覧を出します。
param([switch]$ListOnly)

# ===== ここだけ、PCごとに書き換えます =====
$SrcDir        = 'C:\gmp\out'                              # gmp の出力フォルダ(gmp_大阪府_日時.csv ができるフォルダ)
$PcName        = 'note'                                    # このPCの名前: note(自宅ノート) / stoc(会社) / toc(TOC回線) のどれか
$KeyFile       = Join-Path $env:USERPROFILE '.ssh\gmpup'   # 秘密鍵(README の手順で作ったもの)
$VpsHost       = 'gmpup@162.43.32.37'                      # 送り先(ユーザー@VPSのアドレス)
$MinAgeMinutes = 15                                        # 最終更新からこの分数がたったファイルだけ送る(書き込み中を避けるため)
$ArchiveDir    = ''                                        # 送ったCSVの移し先(この中の県のフォルダへ移す)。空('')なら、送ったフォルダの下の「送信済み\<県名>」
$KeepDays      = 30                                        # このスクリプトが移したCSVを、移してからこの日数がたったら消す(0なら消さない)。消すときは Windows のごみ箱へ入れる
$CleanOldArchive = $false                                  # $true にすると、$ArchiveDir に前からある gmp_*.csv も、更新日から $KeepDays 日たったら消す($ArchiveDir が空なら効かない)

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
$DoneName   = '送信済み'                                   # $ArchiveDir が空のときの移し先(送ったフォルダの下)
$MoveLog    = '_移動の記録.txt'                            # 移し先の直下の記録。相対パス<TAB>大きさ<TAB>更新日時<TAB>移した日時
$NoPref     = '県不明'
$StopMark   = '_削除を停止中.txt'                        # 移し先の直下の印。これがあるあいだは何も消さない(消すと再開)

# 県名(日本語)→ ローマ字。VPS側(src/inboxImport.js)の表と同じです。送る名前を英数字にしても、画面に県名が出ます
$PrefJa = @('北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県','茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県','新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県','三重県','滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県','鳥取県','島根県','岡山県','広島県','山口県','徳島県','香川県','愛媛県','高知県','福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県')
$PrefEn = @('hokkaido','aomori','iwate','miyagi','akita','yamagata','fukushima','ibaraki','tochigi','gunma','saitama','chiba','tokyo','kanagawa','niigata','toyama','ishikawa','fukui','yamanashi','nagano','gifu','shizuoka','aichi','mie','shiga','kyoto','osaka','hyogo','nara','wakayama','tottori','shimane','okayama','hiroshima','yamaguchi','tokushima','kagawa','ehime','kochi','fukuoka','saga','nagasaki','kumamoto','oita','miyazaki','kagoshima','okinawa')

function Write-Log([string]$msg) {
    $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss', $Inv) + '  ' + $msg
    if ($ListOnly) { Write-Host $line; return }   # 一覧を出すだけのときは、ログのファイルも書き換えない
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

# $ArchiveDir の中の地方のフォルダ(北海道は地方に入れず直下)
$Regions = @{
    '東北地方' = @('青森県','岩手県','宮城県','秋田県','山形県','福島県')
    '関東地方' = @('茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県')
    '中部地方' = @('新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県')
    '近畿地方' = @('三重県','滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県')
    '中国地方' = @('鳥取県','島根県','岡山県','広島県','山口県')
    '四国地方' = @('徳島県','香川県','愛媛県','高知県')
    '九州地方' = @('福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県')
}

# 「県名\ファイル名」のような相対パスを、移し先の中の実際の場所にする
function Join-Rel([string]$root, [string]$rel) {
    $path = $root
    foreach ($part in $rel.Split('\')) { $path = Join-Path $path $part }
    return $path
}

# 移し先の中の、その県のフォルダ(相対パス)
function Get-PrefFolder([string]$root, [string]$pref) {
    if (-not $ArchiveDir) { return $pref }
    foreach ($region in $Regions.Keys) {
        if ($Regions[$region] -notcontains $pref) { continue }
        # 「茨城県」が無く「茨木県」というフォルダがあれば、そちらを使う(名前は変えない)
        if ($pref -eq '茨城県' -and -not (Test-Path -LiteralPath (Join-Rel $root ($region + '\茨城県'))) -and (Test-Path -LiteralPath (Join-Rel $root ($region + '\茨木県')))) { return $region + '\茨木県' }
        return $region + '\' + $pref
    }
    return $pref   # 北海道・県不明は直下
}

# このスクリプトが移し先に使うフォルダの一覧(これ以外の場所の記録は、消すときに使わない)
function Get-KnownFolders {
    if (-not $ArchiveDir) { return @($PrefJa) + $NoPref }
    $list = @('北海道', $NoPref, '関東地方\茨木県')
    foreach ($region in $Regions.Keys) { foreach ($pref in $Regions[$region]) { $list += $region + '\' + $pref } }
    return $list
}

# ジャンクション・シンボリックリンクか(調べられないときも、触らないように $true)。OneDrive のフォルダは LinkType が付かないので $false
function Test-IsLink([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return $false }
    try { $i = Get-Item -LiteralPath $path -Force -ErrorAction Stop } catch { return $true }
    return ($i.LinkType -eq 'Junction' -or $i.LinkType -eq 'SymbolicLink')
}

# 移し先そのものか、途中の地方・県のフォルダがリンクか
function Test-LinkedPath([string]$root, [string]$folderRel) {
    $path = $root.TrimEnd('\', '/')
    if (Test-IsLink $path) { return $true }
    foreach ($part in $folderRel.Split('\')) {
        if (-not $part) { continue }
        $path = Join-Path $path $part
        if (Test-IsLink $path) { return $true }
    }
    return $false
}

# 移し先: $ArchiveDir が空なら「送ったフォルダ\送信済み」。指定したフォルダが見つからないときは、作らずに $null(移動も削除もしない)
function Get-ArchiveRoot([string]$dir) {
    if (-not $ArchiveDir) { $root = Join-Path $dir $DoneName }
    elseif ([System.IO.Path]::IsPathRooted($ArchiveDir) -and (Test-Path -LiteralPath $ArchiveDir -PathType Container)) { $root = $ArchiveDir }
    else { Write-Log ('移し先($ArchiveDir)が見つからないので、今回は移動も削除もしません: ' + $ArchiveDir); return $null }
    if (Test-LinkedPath $root '') { Write-Log ('移し先がリンク(ジャンクション・シンボリックリンク)なので、移動も削除もしません: ' + $root); return $null }
    return $root
}

# 移し先の県: ファイル名(日本語・ローマ字)から。名前に無ければ中身の住所から。分からなければ 県不明
function Get-FilePref($file) {
    if ($file.Name -match '^(?:gmp|tabelog|hpb|tb_csv|美容サロン一覧)_([^_.]+)[_.]') {
        $k = $Matches[1]
        if ($PrefJa -contains $k) { return $k }
        $i = [array]::IndexOf($PrefEn, $k.ToLowerInvariant())
        if ($i -ge 0) { return $PrefJa[$i] }
    }
    $p = Get-ContentPref $file
    if ($p) { return $p }
    return $NoPref
}

# ファイルの中身の SHA256
function Get-Sha([string]$path) {
    $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]'ReadWrite, Delete'))
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { return [System.BitConverter]::ToString($sha.ComputeHash($fs)) } finally { $sha.Dispose() }
    } finally { $fs.Dispose() }
}

# 元のファイルの名前・大きさ・更新日時が、送ったときの記録と同じか
function Assert-Unchanged([string]$path, [string]$key) {
    if ((Get-Key (Get-Item -LiteralPath $path -Force -ErrorAction Stop)) -ne $key) { throw '送ったあとに書き換わっています(次回、新しいファイルとして送ります)' }
}

# 移動の記録が無くなっていて、書き直しの途中の控え(.bak・.tmp)があれば、そこから戻す
function Repair-MoveLog([string]$logPath) {
    if (Test-Path -LiteralPath $logPath) { return }
    foreach ($spare in ($logPath + '.bak'), ($logPath + '.tmp')) {
        if (Test-Path -LiteralPath $spare) { [System.IO.File]::Copy($spare, $logPath); return }
    }
}

function Add-MoveRecord([string]$root, [string]$record) {
    $logPath = Join-Path $root $MoveLog
    Repair-MoveLog $logPath
    # 前の書き込みが行の途中で止まっていたら、改行してから足す(次の行とつながらないように)
    if (Test-Path -LiteralPath $logPath) {
        $text = [System.IO.File]::ReadAllText($logPath, $Utf8)
        if ($text.Length -gt 0 -and -not $text.EndsWith("`n")) { $record = "`r`n" + $record }
    }
    [System.IO.File]::AppendAllText($logPath, $record, $Utf8)
}

# 移動の記録を書き直す。一時ファイルに書いてから入れ替えるので、途中で止まっても元の記録が残る
function Save-MoveLog([string]$logPath, [string[]]$lines) {
    $tmp = $logPath + '.tmp'
    [System.IO.File]::WriteAllLines($tmp, $lines, $Utf8)
    [System.IO.File]::Replace($tmp, $logPath, $logPath + '.bak')
}

# 送ったCSVを県のフォルダへ移す。同じ名前があれば上書きせず _2 などを付ける。移せなくても(開いている等)次回また移す
#   ドライブをまたいでも壊れないように、コピー → 中身(SHA256)を確認 → 記録 → 元を消す、の順で行う
#   $key=送ったときの「名前・大きさ・更新日時」。$sentHash=今回送った中身の SHA256(前に送った分は空)
function Move-Sent($file, [string]$root, [string]$key, [string]$sentHash) {
    if (-not $root) { return }
    $copied = $null
    $lock = $null
    try {
        $source = $file.FullName
        # ほかのアプリが書き込み中なら開けない。開いている間は、ほかから書き込めない
        $lock = [System.IO.File]::Open($source, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]'Read, Delete'))
        Assert-Unchanged $source $key
        $folderRel = Get-PrefFolder $root (Get-FilePref $file)
        if (Test-LinkedPath $root $folderRel) { throw '移し先の途中がリンク(ジャンクション・シンボリックリンク)なので、移しません' }
        $folder = Join-Rel $root $folderRel
        [void][System.IO.Directory]::CreateDirectory($folder)
        $name = $file.Name; $n = 1
        while (Test-Path -LiteralPath (Join-Path $folder $name)) { $n++; $name = $file.BaseName + '_' + $n + $file.Extension }
        $dest = Join-Path $folder $name
        [System.IO.File]::Copy($source, $dest, $false)
        $copied = $dest
        $item = Get-Item -LiteralPath $dest -ErrorAction Stop
        $hash = Get-Sha $dest
        if ($hash -ne (Get-Sha $source)) { throw 'コピー先の中身が違います' }
        if ($sentHash -and $hash -ne $sentHash) { throw '送った中身と違います' }
        # 元を消す前に記録する(記録の無い移したファイルが、古い更新日ですぐ消える対象にならないように)。書けなければ移さない
        Add-MoveRecord $root ($folderRel + '\' + $name + "`t" + $item.Length + "`t" + $item.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss', $Inv) + "`t" + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss', $Inv) + "`r`n")
        # 消す直前にもう一度確かめる
        Assert-Unchanged $source $key
        if ($hash -ne (Get-Sha $source)) { throw '送ったあとに書き換わっています' }
        [System.IO.File]::Delete($source)
    } catch {
        # 移せなかったときは、今作ったコピーを片づける。元のファイルがあるときだけ
        if ($copied -and (Test-Path -LiteralPath $file.FullName)) { Remove-Item -LiteralPath $copied -Force -ErrorAction SilentlyContinue }
        Write-Log ('移せませんでした(次回また確かめます): ' + $file.Name + ' → ' + $_.Exception.Message)
        return
    } finally {
        if ($lock) { $lock.Dispose() }
    }
    Write-Log ('移動: ' + $file.Name + ' → ' + (Join-Rel $root ($folderRel + '\' + $name)))
}

# 移し先の下のファイルを全部たどる(中身は読まない)。ジャンクション・シンボリックリンクは、その先も含めて触らない
#   (OneDrive のフォルダも「再解析ポイント」ですが、LinkType が付かないので、たどります)
function Get-ArchiveFiles([string]$dir, [string]$rel) {
    try { $items = @(Get-ChildItem -LiteralPath $dir -ErrorAction Stop) }
    catch { Write-Log ('フォルダを読めません: ' + $dir + ' → ' + $_.Exception.Message); return }
    foreach ($i in $items) {
        if ($i.LinkType -eq 'Junction' -or $i.LinkType -eq 'SymbolicLink') { continue }
        $r = $i.Name; if ($rel) { $r = $rel + '\' + $i.Name }
        if ($i.PSIsContainer) { Get-ArchiveFiles $i.FullName $r }
        else { New-Object psobject -Property @{ File = $i; Rel = $r } }
    }
}

# 「1つは残す」対象の県のフォルダ(相対パス)。県のフォルダでなければ ''(全国・県不明など)
function Get-CountyFolder([string]$rel) {
    $part = $rel.Split('\')
    if ($part.Length -lt 2) { return '' }
    if (-not $ArchiveDir) { if ($PrefJa -contains $part[0]) { return $part[0] }; return '' }
    if ($part[0] -eq '北海道') { return '北海道' }
    if ($Regions.Keys -contains $part[0] -and $part.Length -ge 3) { return $part[0] + '\' + $part[1] }
    return ''
}

# 消す対象を調べる(何も変えない)。記録を読めないときは $null
#   移した記録のあるファイル: 移した日時から数える / 記録の無いファイル: $CleanOldArchive のときの gmp_*.csv だけ、更新日時から数える
function Get-CleanPlan([string]$root, [string[]]$skipDirs) {
    $logPath = Join-Path $root $MoveLog
    $lines = @()
    try {
        if (-not $ListOnly) { Repair-MoveLog $logPath }
        $readPath = $logPath
        if (-not (Test-Path -LiteralPath $readPath)) {
            foreach ($spare in ($logPath + '.bak'), ($logPath + '.tmp')) { if (Test-Path -LiteralPath $spare) { $readPath = $spare; break } }
        }
        if (Test-Path -LiteralPath $readPath) { $lines = @([System.IO.File]::ReadAllLines($readPath, $Utf8)) }
    } catch { Write-Log ('移した記録を読めないので、今回は消しません: ' + $_.Exception.Message); return $null }
    $old = $CleanOldArchive -and $ArchiveDir
    $plan = @{ LogPath = $logPath; Lines = $lines; Targets = @(); Newest = @{} }
    if (-not $old -and $lines.Count -eq 0) { return $plan }

    # 同じ場所の記録が複数あるときは、いちばん後の行を使う
    $latest = @{}
    foreach ($l in $lines) {
        $p = $l.Split("`t")
        if ($p.Length -eq 4) { $latest[$p[0]] = $p }
    }
    $known = Get-KnownFolders
    $now = Get-Date
    $expire = $now.AddDays(-$KeepDays)
    $files = @(Get-ArchiveFiles $root '' | Where-Object { $_.File.Name -match $Accepted })

    # 県のフォルダごとに gmp_*.csv を1つ残す(日付のフォルダの中も含む):
    #   いちばん大きいものの半分以上の大きさの中で、いちばん新しい1つ(病院だけ・一部の市だけの小さいCSVを残さないため)
    $gmp = @($files | Where-Object { $_.File.Name -like 'gmp_*.csv' -and $_.File.LastWriteTime -le $now } |
        Sort-Object @{ Expression = { $_.File.LastWriteTime }; Descending = $true }, @{ Expression = { $_.Rel } })
    $largest = @{}
    foreach ($x in $gmp) {
        $county = Get-CountyFolder $x.Rel
        if ($county -and $x.File.Length -gt $largest[$county]) { $largest[$county] = $x.File.Length }
    }
    foreach ($x in $gmp) {
        $county = Get-CountyFolder $x.Rel
        if ($county -and -not $plan.Newest.ContainsKey($county) -and ($x.File.Length * 2) -ge $largest[$county]) { $plan.Newest[$county] = $x.Rel }
    }

    foreach ($x in $files) {
        $f = $x.File; $rel = $x.Rel
        if ($skipDirs -contains $f.DirectoryName) { continue }   # 送るフォルダの中は消さない
        $mtime = $f.LastWriteTime
        $cut = $rel.LastIndexOf('\')
        $p = $null
        if ($cut -ge 1 -and $known -contains $rel.Substring(0, $cut)) { $p = $latest[$rel] }
        $since = [datetime]::MinValue
        if ($p) {
            $moved = [datetime]::MinValue
            if (-not [datetime]::TryParseExact($p[3], 'yyyy-MM-dd HH:mm:ss', $Inv, [System.Globalization.DateTimeStyles]::None, [ref]$moved)) { continue }
            if ([string]$f.Length -eq $p[1] -and $mtime.ToString('yyyy-MM-dd HH:mm:ss', $Inv) -eq $p[2]) { $since = $moved }
            elseif ($old -and $f.Name -like 'gmp_*.csv' -and $mtime.Year -ge 2000) { $since = $moved; if ($mtime -gt $since) { $since = $mtime } }   # 移したあとに書き換えたもの: 新しいほうから数える
            else { continue }
        } else {
            if (-not $old -or $f.Name -notlike 'gmp_*.csv' -or $mtime.Year -lt 2000) { continue }
            $since = $mtime
        }
        if ($since -gt $expire) { continue }
        $county = Get-CountyFolder $rel
        if ($county -and $plan.Newest[$county] -eq $rel) { continue }
        $plan.Targets += New-Object psobject -Property @{ File = $f; Rel = $rel; Since = $since; Recorded = [bool]$p; NoBin = (Get-NoBinReason $f); Length = $f.Length; Ticks = $f.LastWriteTimeUtc.Ticks }
    }
    return $plan
}

# レジストリのキーの値。キーが無ければ $null(設定されていない)。読めなければ例外
function Get-RegValues([string]$path) {
    try { return (Get-ItemProperty -LiteralPath $path -ErrorAction Stop) }
    catch [System.Management.Automation.ItemNotFoundException] { return $null }
}

# ドライブ(C: など)の番号({GUID})。分からなければ ''
function Get-VolumeGuid([string]$letter) {
    $volume = Get-CimInstance -ClassName Win32_Volume -Filter ("DriveLetter='" + $letter + "'") -ErrorAction Stop
    return [regex]::Match([string]$volume.DeviceID, '\{[0-9a-fA-F-]+\}').Value
}

# このドライブ・大きさでごみ箱が使えるか。使えない・確かめられないときは理由(Windows は黙って完全削除することがあるため、先に確かめる)
#   グループポリシーと全体の設定は「無ければ制限なし」。ドライブごとの設定は、読めて「有効・上限以内」と分かるときだけ使う
function Get-VolumeBinReason($file) {
    try {
        $path = $file.FullName
        if ($path.StartsWith('\\')) { return 'ネットワークの場所' }
        if ($path.Length -ge 260) { return 'パスが長すぎる' }
        $drive = New-Object System.IO.DriveInfo([System.IO.Path]::GetPathRoot($path))
        if ($drive.DriveType -ne [System.IO.DriveType]::Fixed) { return 'ごみ箱の無いドライブ(ネットワーク・USBなど)' }
        foreach ($hive in 'HKCU:', 'HKLM:') {
            $policy = Get-RegValues ($hive + '\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer')
            if ($policy.NoRecycleFiles -eq 1) { return 'ごみ箱を使わない設定' }
        }
        $base = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket'
        if ((Get-RegValues $base).NukeOnDelete -eq 1) { return 'ごみ箱を使わない設定' }
        $guid = Get-VolumeGuid $drive.Name.TrimEnd('\')
        if (-not $guid) { return 'ごみ箱の設定を確かめられない(ドライブの番号が分からない)' }
        $v = Get-RegValues ($base + '\Volume\' + $guid)
        if ($null -eq $v -or $null -eq $v.NukeOnDelete -or $null -eq $v.MaxCapacity) { return 'ごみ箱の設定を確かめられない(このドライブの設定が無い)' }
        if ($v.NukeOnDelete -ne 0) { return 'ごみ箱を使わない設定' }
        if ($file.Length -gt ([long]$v.MaxCapacity * 1MB)) { return 'ごみ箱の上限より大きい' }
        return ''
    } catch { return ('ごみ箱の設定を確かめられない: ' + $_.Exception.Message) }
}

# ごみ箱へ入れられない理由('' なら入れられる)。確認やエラーの画面で止まりそうなものも、先に外す
function Get-NoBinReason($file) {
    # OneDrive の「オンラインのみ」(Offline / RecallOnDataAccess)は Windows のごみ箱に入らないので消さない。開かない(ダウンロードしない)
    $attr = [int64]$file.Attributes
    if (($attr -band 0x1000) -or ($attr -band 0x400000)) { return 'OneDrive のオンラインのみ' }
    if ($file.IsReadOnly) { return '読み取り専用' }
    $reason = Get-VolumeBinReason $file
    if ($reason) { return $reason }
    try { $fs = [System.IO.File]::Open($file.FullName, 'Open', 'Read', 'None'); $fs.Dispose() } catch { return '開いている(使用中)' }
    return ''
}

# Windows のごみ箱へ入れる。失敗したら例外(完全削除には切り替えない)
function Send-ToRecycleBin([string]$path) {
    Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction Stop
    # UIOption は OnlyErrorDialogs と AllDialogs の2つだけ。確認の画面が出ないのは OnlyErrorDialogs
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($path,
        [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
        [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
    if (Test-Path -LiteralPath $path) { throw 'ファイルが残っています' }
}

# そのドライブの、自分用のごみ箱のフォルダ($Recycle.Bin\自分のSID)
function Get-RecycleDir([string]$path) {
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    return (Join-Path (Join-Path ([System.IO.Path]::GetPathRoot($path)) '$Recycle.Bin') $sid)
}

# ごみ箱の中の「元の場所」の控え($I…)の名前の一覧
function Get-RecycleIndex([string]$dir) {
    if (-not (Test-Path -LiteralPath $dir)) { return @() }
    return @(Get-ChildItem -LiteralPath $dir -Filter '$I*' -File -Force -ErrorAction Stop | ForEach-Object { $_.Name })
}

# 控え($I…)に書かれた元の場所。読めなければ ''
function Get-RecycleOriginal([string]$path) {
    try {
        $b = [System.IO.File]::ReadAllBytes($path)
        if ($b.Length -lt 28) { return '' }
        $version = [System.BitConverter]::ToInt64($b, 0)
        if ($version -eq 2) { return [System.Text.Encoding]::Unicode.GetString($b, 28, 2 * [System.BitConverter]::ToInt32($b, 24)).TrimEnd([char]0) }
        if ($version -eq 1) { return [System.Text.Encoding]::Unicode.GetString($b, 24, $b.Length - 24).TrimEnd([char]0) }
        return ''
    } catch { return '' }
}

# ごみ箱に、そのファイルの項目が増えたか
function Test-Recycled([string]$dir, [string[]]$before, [string]$original) {
    try {
        foreach ($name in (Get-RecycleIndex $dir)) {
            if ($before -contains $name) { continue }
            if ((Get-RecycleOriginal (Join-Path $dir $name)) -eq $original -and (Test-Path -LiteralPath (Join-Path $dir ('$R' + $name.Substring(2))))) { return $true }
        }
    } catch { }
    return $false
}

# 削除を止める印を書く。書けなければ例外
function Write-StopMark([string]$markPath, [string]$why, [string]$target) {
    $text = @(
        'gmp-upload の削除を止めています。',
        ('日時: ' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss', $Inv)),
        ('理由: ' + $why),
        ('対象: ' + $target),
        '',
        'このファイルがあるあいだは、古いCSVを1件も消しません(送信と移動は続けます)。',
        '上の「対象」がごみ箱にあるか確かめてから、このファイルを消すと再開します。'
    )
    [System.IO.File]::WriteAllLines($markPath, [string[]]$text, (New-Object System.Text.UTF8Encoding($true)))
    if (-not (Test-Path -LiteralPath $markPath -PathType Leaf)) { throw '印のファイルができていません' }
}

# 全部確認できたので、印を消す(同期ソフトがつかんでいることがあるので、何回か試す)
function Remove-StopMark([string]$markPath) {
    for ($i = 1; $i -le 5; $i++) {
        try { [System.IO.File]::Delete($markPath); return }
        catch { if ($i -eq 5) { Write-Log ('削除を止める印を消せませんでした。手で消すまで削除は止まります: ' + $markPath) } else { Start-Sleep -Seconds 1 } }
    }
}

# 残っている印(どれか1つでもあれば、全部の移し先で消さない)
function Get-StopMarks([string[]]$roots) {
    foreach ($root in $roots) {
        $markPath = Join-Path $root $StopMark
        if (Test-Path -LiteralPath $markPath) { $markPath }
    }
}

# 消す対象を、ごみ箱へ入れる
#   最初の1件を消す前に印を書き、全部確認できたら印を消す(確認できない・途中で落ちたときは印が残り、次の回から消さない)
function Remove-Expired([string]$root, [string[]]$skipDirs) {
    if (-not ($KeepDays -gt 0) -or $script:BinStop) { return }
    $plan = Get-CleanPlan $root $skipDirs
    if (-not $plan) { return }
    $gone = @{}
    $kept = @{}
    $markPath = Join-Path $root $StopMark
    $marked = $false
    $unconfirmed = $false
    foreach ($t in $plan.Targets) {
        $path = $t.File.FullName
        $sending = $false
        try {
            # 消す直前にもう一度、一覧を作ったときと同じ通常のファイルか確かめる
            $cur = Get-Item -LiteralPath $path -Force -ErrorAction Stop
            $folderRel = $t.Rel.Substring(0, [math]::Max(0, $t.Rel.LastIndexOf('\')))
            if ($cur.PSIsContainer -or (Test-LinkedPath $root $folderRel) -or (Test-IsLink $path) -or $cur.Length -ne $t.Length -or $cur.LastWriteTimeUtc.Ticks -ne $t.Ticks) {
                Write-Log ('一覧を作ったあとに変わったので残します: ' + $path); continue
            }
            $why = Get-NoBinReason $cur
            if ($why) { $kept[$why] = 1 + $kept[$why]; continue }
            $binDir = Get-RecycleDir $path
            $before = @(Get-RecycleIndex $binDir)
            if (-not $marked) {
                try { Write-StopMark $markPath '削除の途中です(このまま残っていたら、途中で止まっています)' $path; $marked = $true }
                catch {
                    $script:BinStop = $true
                    Write-Log ('削除を止める印を書けないので、何も消しません: ' + $markPath + ' → ' + $_.Exception.Message)
                    break
                }
            }
            $sending = $true
            $unconfirmed = $true
            Send-ToRecycleBin $path
        } catch {
            Write-Log ('ごみ箱へ入れられないので残します: ' + $path + ' → ' + $_.Exception.Message)
            # 失敗と出ても、ファイルが無くなっていたら、下でごみ箱を確かめる
            if (-not $sending -or (Test-Path -LiteralPath $path)) { $unconfirmed = $false; continue }
        }
        $gone[$t.Rel] = $true
        if (-not (Test-Recycled $binDir $before $cur.FullName)) {
            $script:BinStop = $true
            Write-Log ('ごみ箱に入ったことを確認できません: ' + $path + ' (' + $StopMark + ' を消すまで、削除を止めます)')
            try { Write-StopMark $markPath 'ごみ箱に入ったことを確認できません' $path } catch { Write-Log ('印の書き直しに失敗しました(先に書いた印は残ります): ' + $_.Exception.Message) }
            break
        }
        $unconfirmed = $false
        Write-Log ('ごみ箱へ(' + $KeepDays + '日経過): ' + $path)
    }
    if ($marked -and -not $unconfirmed) { Remove-StopMark $markPath }
    foreach ($reason in $kept.Keys) { Write-Log ('ごみ箱へ入れられないので残しました: ' + $kept[$reason] + '件(' + $reason + ')') }

    # もう無いファイルの記録は外す
    $drop = @{}
    foreach ($l in $plan.Lines) {
        $rel = $l.Split("`t")[0]
        if ($gone.ContainsKey($rel) -or ($rel -and -not $rel.Contains('..') -and -not (Test-Path -LiteralPath (Join-Rel $root $rel)))) { $drop[$rel] = $true }
    }
    if ($drop.Count -eq 0) { return }
    try {
        $keep = @($plan.Lines | Where-Object { -not $drop.ContainsKey($_.Split("`t")[0]) })
        Save-MoveLog $plan.LogPath ([string[]]$keep)
    } catch { Write-Log ('移した記録を書き直せませんでした(元の記録は残ります): ' + $_.Exception.Message) }
}

# 消す対象を片づける移し先と、消してはいけない送るフォルダ
function Get-CleanRoots {
    if ($ArchiveDir) {
        if ([System.IO.Path]::IsPathRooted($ArchiveDir) -and (Test-Path -LiteralPath $ArchiveDir -PathType Container) -and -not (Test-LinkedPath $ArchiveDir '')) { return (Get-Item -LiteralPath $ArchiveDir).FullName }
        return
    }
    $Sources | Where-Object { $_.Dir -and (Test-Path -LiteralPath (Join-Path $_.Dir $DoneName)) -and -not (Test-LinkedPath (Join-Path $_.Dir $DoneName) '') } | ForEach-Object { Join-Path $_.Dir $DoneName } | Select-Object -Unique
}
function Get-SourceDirs {
    $Sources | Where-Object { $_.Dir -and (Test-Path -LiteralPath $_.Dir) } | ForEach-Object { (Get-Item -LiteralPath $_.Dir).FullName.TrimEnd('\', '/') }
}

# -ListOnly: 何も送らず・移さず・消さず、今消す対象を画面とスクリプトのフォルダのテキストに出す
if ($ListOnly) {
    $out = @(('消す対象の一覧 ' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss', $Inv) + ' (この一覧を出しただけで、何も消していません)'),
             ('移し先: ' + $(if ($ArchiveDir) { $ArchiveDir } else { '各送るフォルダの「' + $DoneName + '」' })),
             ('$KeepDays = ' + $KeepDays + ' / $CleanOldArchive = ' + $CleanOldArchive))
    $roots = @(Get-CleanRoots)
    if (-not ($KeepDays -gt 0)) { $out += '$KeepDays が 0 なので、消しません。'; $roots = @() }
    elseif ($ArchiveDir -and $roots.Count -eq 0) { $out += '移し先($ArchiveDir)が見つからないか、リンクです。' }
    $count = 0; $bytes = [long]0; $held = 0
    foreach ($markPath in @(Get-StopMarks $roots)) { $out += '※削除は停止中です。次のファイルを消すまで、下の対象は消しません: ' + $markPath }
    foreach ($root in $roots) {
        $plan = Get-CleanPlan $root @(Get-SourceDirs)
        if (-not $plan) { continue }
        $out += ''
        $out += '--- ' + $root
        foreach ($t in ($plan.Targets | Sort-Object Rel)) {
            $line = $t.File.LastWriteTime.ToString('yyyy-MM-dd HH:mm', $Inv) + "`t" + $t.File.Length + "`t" + $t.File.FullName
            if ($t.NoBin) { $held++; $line += "`t(残します: " + $t.NoBin + ')' } else { $count++; $bytes += $t.File.Length }
            $out += $line
        }
        $out += ''
        $out += '県ごとに残す1つ(いちばん大きいCSVの半分以上の大きさの中で、いちばん新しいもの):'
        foreach ($county in ($plan.Newest.Keys | Sort-Object)) { $out += '  ' + $county + "`t" + $plan.Newest[$county] }
    }
    $out += ''
    $out += 'ごみ箱へ入れる対象: ' + $count + '件 / 合計 ' + [math]::Round($bytes / 1MB, 2) + ' MB (ごみ箱へ入れられないので残す: ' + $held + '件)'
    $out | ForEach-Object { Write-Host $_ }
    $listFile = Join-Path $PSScriptRoot '_削除対象の一覧.txt'
    [System.IO.File]::WriteAllLines($listFile, [string[]]$out, (New-Object System.Text.UTF8Encoding($true)))
    Write-Host ('一覧を書きました: ' + $listFile)
    exit 0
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

    # 前に送ったのに元のフォルダに残っているCSV(移せなかった分など)を移す(送り直しはしない)
    $root = Get-ArchiveRoot $src.Dir
    $left = @(Get-ChildItem -LiteralPath $src.Dir -Filter $src.Pattern -File |
        Where-Object { $_.Name -match $Accepted -and $sent.ContainsKey((Get-Key $_)) })
    foreach ($f in $left) { Move-Sent $f $root (Get-Key $f) '' }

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
        $key = ''; $sentHash = ''
        try {
            # 記録するのは、実際に送る中身のもの: コピーの前後で変わっていないことを確かめ、コピーの SHA256 を控える
            $f.Refresh()
            $key = Get-Key $f
            Copy-Item -LiteralPath $f.FullName -Destination $stage -Force
            $now = Get-Item -LiteralPath $f.FullName -ErrorAction Stop
            if ((Get-Key $now) -ne $key -or (Get-Item -LiteralPath $stage -ErrorAction Stop).Length -ne $f.Length) {
                Write-Log ('送る準備の間に書き換わったので、次回送ります: ' + $f.Name); continue
            }
            $sentHash = Get-Sha $stage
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
            $rec = $key + "`t" + $safe + "`r`n"
            # 名前・大きさ・更新日時が同じまま中身だけ変わっていたら、記録せず、次回もう一度送る
            $rewritten = $false
            try { $rewritten = (Get-Key (Get-Item -LiteralPath $f.FullName -ErrorAction Stop)) -eq $key -and (Get-Sha $f.FullName) -ne $sentHash } catch { }
            # 移すより先に「送信済み」を記録する(途中で止まっても二度送らない)。記録できなければ移さない
            $recorded = $false
            if ($rewritten) { Write-Log ('送っている間に中身が変わったので、次回もう一度送ります: ' + $f.Name) }
            else {
                try { [System.IO.File]::AppendAllText($SentFile, $rec, $Utf8); $recorded = $true }
                catch { Write-Log ('送信の記録を書けませんでした: ' + $f.Name + ' → ' + $_.Exception.Message) }
            }
            $sentNow++; $consecutiveFail = 0
            Write-Log ('送信OK: ' + $f.Name + ' → ' + $src.Remote + '/' + $safe + ' (' + [math]::Round($f.Length / 1MB, 1) + ' MB)')
            if ($recorded) { Move-Sent $f $root $key $sentHash }
        } else {
            $failNow++; $consecutiveFail++
            if ($consecutiveFail -ge 3) { Write-Log '3回続けて失敗したので、このフォルダは今回は終わります(次回やり直します)。'; break }
        }
    }
    Write-Log ('終了(' + $src.Pattern + '): 送信OK ' + $sentNow + '件 / 失敗 ' + $failNow + '件(合計)')
    }
    if ($failNow -gt 0) { $exitCode = 1 }
    # 送って移したあとで、古くなった分をごみ箱へ入れる
    $LogFile = Join-Path $Sources[0].Dir '_送信ログ.txt'
    $skip = @(Get-SourceDirs)
    $roots = @(Get-CleanRoots)
    $marks = @(Get-StopMarks $roots)
    $script:BinStop = $marks.Count -gt 0
    if ($script:BinStop -and $KeepDays -gt 0) { Write-Log ('削除は停止中です(このファイルを消すと再開します): ' + ($marks -join ' / ')) }
    foreach ($root in $roots) { Remove-Expired $root $skip }
} finally {
    if ($created) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
exit $exitCode
