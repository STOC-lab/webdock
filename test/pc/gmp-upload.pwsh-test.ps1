# tools/pc/gmp-upload.ps1 を実際に動かすテスト(pwsh 7 / linux・mac)。test/gmp-upload.pwsh.test.js から呼びます。
#   一時フォルダ・偽の sftp・偽のごみ箱を使います(ネットワーク・本物のごみ箱は使いません)。
#   ※このファイルは「BOM付きUTF-8」で保存しています。
$ErrorActionPreference = 'Stop'
$script:pass = 0; $script:fail = 0
function ok($cond, [string]$msg) { if ($cond) { $script:pass++ } else { $script:fail++; Write-Host ('  x ' + $msg) } }

$SRC = Join-Path $PSScriptRoot '../../tools/pc/gmp-upload.ps1'
$PWSH = (Get-Process -Id $PID).Path
$T = Join-Path ([System.IO.Path]::GetTempPath()) ('gmp-upload-test-' + $PID)
$Utf8 = New-Object System.Text.UTF8Encoding($false)
New-Item -ItemType Directory -Force $T | Out-Null

$fakeSftp = @'
#!/bin/sh
prev=; for a; do [ "$prev" = -b ] && b=$a; prev=$a; done
while IFS= read -r line; do
  case "$line" in
    put\ *) src=${line#put \"}; src=${src%%\"*}; dst=${line##* }
      if [ -n "$FAILPAT" ]; then case "$dst" in *$FAILPAT*) exit 1;; esac; fi
      cp "$src" "$FAKE/${dst##*/}"; echo "${dst##*/}" >> "$FAKE/_puts"
      if [ -n "$MUTATE" ]; then sh -c "$MUTATE"; fi ;;
    rename\ *) set -- $line; mv "$FAKE/${2##*/}" "$FAKE/${3##*/}" ;;
    ls\ -l\ *) n=${line##*/}; echo "-rw-r--r--    1 g g $(wc -c < "$FAKE/$n" | tr -d ' ') Dec 27 12:00 /inbox/note/$n" ;;
  esac
done < "$b"
'@

# 本物のごみ箱の代わり(Windows の $I… / $R… と同じ形で置く)と、テスト中に割り込むための差し替え
$fakeFunctions = @'
function Get-VolumeBinReason($file) { return '' }
function Get-RecycleDir([string]$path) { return $env:FAKEBIN }
function Send-ToRecycleBin([string]$path) {
    if ($env:BINMODE -eq 'fail') { throw 'bin fail' }
    if ($env:BINMODE -eq 'permanent') { [System.IO.File]::Delete($path); Add-Content -LiteralPath (Join-Path $env:FAKEBIN 'count') -Value '1'; return }
    if ($env:BINMODE -eq 'permanent-error') { [System.IO.File]::Delete($path); throw 'error after delete' }
    if ($env:BINMODE -eq 'crash') { [System.IO.File]::Delete($path); [Environment]::Exit(3) }
    if ($env:MUTATE_DELETE) { & /bin/sh -c $env:MUTATE_DELETE; $env:MUTATE_DELETE = '' }
    $id = [guid]::NewGuid().ToString('N') + '.csv'
    $bytes = New-Object System.IO.MemoryStream
    foreach ($n in [long]2, [long](Get-Item -LiteralPath $path).Length, [long]0) { $b = [BitConverter]::GetBytes($n); $bytes.Write($b, 0, 8) }
    $b = [BitConverter]::GetBytes([int]($path.Length + 1)); $bytes.Write($b, 0, 4)
    $b = [System.Text.Encoding]::Unicode.GetBytes($path + [char]0); $bytes.Write($b, 0, $b.Length)
    [System.IO.File]::WriteAllBytes((Join-Path $env:FAKEBIN ('$I' + $id)), $bytes.ToArray())
    [System.IO.File]::Move($path, (Join-Path $env:FAKEBIN ('$R' + $id)))
}
$originalMark = ${function:Write-StopMark}
function Write-StopMark([string]$markPath, [string]$why, [string]$target) {
    if ($env:MARKFAIL) { throw 'mark fail' }
    & $originalMark $markPath $why $target
}
$originalAdd = ${function:Add-MoveRecord}
function Add-MoveRecord([string]$root, [string]$record) {
    & $originalAdd $root $record
    if ($env:MUTATE_MOVE) { & /bin/sh -c $env:MUTATE_MOVE }
}
'@

function New-Case([string]$name, [string]$archive = '', [switch]$clean, [int]$keep = 30, [switch]$real) {
    $d = Join-Path $T $name
    foreach ($x in 'out', 'bin', 'remote', 'pd', 'home/.ssh', 'script', 'trash') { New-Item -ItemType Directory -Force "$d/$x" | Out-Null }
    Set-Content -LiteralPath "$d/home/.ssh/gmpup" -Value 'x'
    [System.IO.File]::WriteAllText("$d/bin/sftp.exe", $fakeSftp.Replace("`r", ''), $Utf8)
    & chmod 755 "$d/bin/sftp.exe"
    $s = [System.IO.File]::ReadAllText($SRC)
    $pairs = @(@("`$SrcDir        = 'C:\gmp\out'", "`$SrcDir        = '$d/out'"), @("`$KeepDays      = 30", "`$KeepDays      = $keep"))
    if ($archive) { $pairs += , @("`$ArchiveDir    = ''", "`$ArchiveDir    = '$archive'") }
    if ($clean) { $pairs += , @('$CleanOldArchive = $false', '$CleanOldArchive = $true') }
    if (-not $real) { $pairs += , @('# -ListOnly: 何も送らず', ($fakeFunctions + "`n# -ListOnly: 何も送らず")) }
    foreach ($p in $pairs) { if (-not $s.Contains($p[0])) { throw ('置き換える行がありません: ' + $p[0]) }; $s = $s.Replace($p[0], $p[1]) }
    [System.IO.File]::WriteAllText("$d/script/gmp-upload.ps1", $s, (New-Object System.Text.UTF8Encoding($true)))
    return $d
}

function Invoke-Case([string]$d, [string[]]$more = @(), [hashtable]$vars = @{}) {
    $all = @{ PATH = "$d/bin" + [System.IO.Path]::PathSeparator + $env:PATH; ProgramData = "$d/pd"; USERPROFILE = "$d/home"; FAKE = "$d/remote"; FAKEBIN = "$d/trash"; FAILPAT = ''; MUTATE = ''; MUTATE_MOVE = ''; MUTATE_DELETE = ''; BINMODE = ''; MARKFAIL = '' }
    foreach ($k in $vars.Keys) { $all[$k] = $vars[$k] }
    $old = @{}
    foreach ($k in $all.Keys) { $old[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $all[$k]) }
    try { return ((& $PWSH -NoProfile -File "$d/script/gmp-upload.ps1" @more 2>&1) | Out-String) }
    finally { foreach ($k in $old.Keys) { [Environment]::SetEnvironmentVariable($k, $old[$k]) } }
}

function New-Csv([string]$path, [double]$age = 0, [string]$text = "店舗名,住所`n架空,兵庫県架空市1`n", [int]$size = 0) {
    New-Item -ItemType Directory -Force (Split-Path $path) | Out-Null
    if ($size -gt 0) { $text = 'x' * $size }
    [System.IO.File]::WriteAllText($path, $text, $Utf8)
    $when = (Get-Date).AddDays(-$age); if ($age -eq 0) { $when = (Get-Date).AddHours(-1) }
    (Get-Item -LiteralPath $path).LastWriteTime = $when
}
function Add-Rec([string]$root, [string]$rel, [double]$movedDaysAgo) {
    $item = Get-Item -LiteralPath (Join-Path $root $rel.Replace('\', '/'))
    $line = $rel + "`t" + $item.Length + "`t" + $item.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') + "`t" + (Get-Date).AddDays(-$movedDaysAgo).ToString('yyyy-MM-dd HH:mm:ss') + "`r`n"
    [System.IO.File]::AppendAllText("$root/_移動の記録.txt", $line, $Utf8)
}
function Get-Files([string]$d) {
    if (-not (Test-Path -LiteralPath $d)) { return @() }
    $full = (Get-Item -LiteralPath $d).FullName
    return @(Get-ChildItem -LiteralPath $d -Recurse -File -Force | Where-Object { $_.Name -notlike '_*' } | ForEach-Object { $_.FullName.Substring($full.Length + 1).Replace('\', '/') } | Sort-Object)
}
function Has([string]$d, [string]$rel) { return (Test-Path -LiteralPath (Join-Path $d $rel)) }
function Get-Puts([string]$d) { if (Test-Path "$d/remote/_puts") { return @(Get-Content "$d/remote/_puts") } return @() }
function Get-Sent([string]$d) { if (Test-Path "$d/out/_送信済み.txt") { return [System.IO.File]::ReadAllText("$d/out/_送信済み.txt") } return '' }
function Get-Snapshot([string]$d) {
    return (@(Get-ChildItem -LiteralPath $d -Recurse -File -Force | Where-Object { $_.FullName -notlike '*/script/_*' } | Sort-Object FullName |
        ForEach-Object { $_.FullName + ' ' + (Get-FileHash -LiteralPath $_.FullName).Hash + ' ' + $_.LastWriteTimeUtc.Ticks }) -join "`n")
}

try {
    # ---- 移動(既定の 送信済み\県名) ----
    $d = New-Case 'a'; $o = "$d/out"
    New-Csv "$o/gmp_大阪府_1.csv" 100; New-Csv "$o/gmp_hyogo_2.csv"; New-Csv "$o/gmp_20261227-222028.csv"
    New-Csv "$o/gmp_3.csv" 0 "店舗名,住所`nx,どこか`n"; New-Csv "$o/gmp_京都府_fail.csv"; New-Csv "$o/gmp_大阪府_dup.csv"
    New-Csv "$o/送信済み/大阪府/gmp_大阪府_dup.csv" 400 '前からある'
    New-Csv "$o/gmp_奈良県_old.csv"; $i = Get-Item -LiteralPath "$o/gmp_奈良県_old.csv"
    [System.IO.File]::WriteAllText("$o/_送信済み.txt", $i.Name + "`t" + $i.Length + "`t" + $i.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') + "`tx`r`n", $Utf8)
    $null = Invoke-Case $d -vars @{ FAILPAT = 'kyoto' }
    foreach ($x in '送信済み/大阪府/gmp_大阪府_1.csv', '送信済み/兵庫県/gmp_hyogo_2.csv', '送信済み/兵庫県/gmp_20261227-222028.csv', '送信済み/県不明/gmp_3.csv', 'gmp_京都府_fail.csv', '送信済み/大阪府/gmp_大阪府_dup_2.csv', '送信済み/大阪府/gmp_大阪府_dup.csv', '送信済み/奈良県/gmp_奈良県_old.csv') { ok (Has $o $x) ('移動: ' + $x) }
    ok ([System.IO.File]::ReadAllText("$o/送信済み/大阪府/gmp_大阪府_dup.csv") -eq '前からある') '移動: 上書きしない'
    ok (-not ((Get-Puts $d) -match 'nara')) '移動: 記録済みは再送しない'
    $n = @(Get-Puts $d).Count; $null = Invoke-Case $d -vars @{ FAILPAT = 'kyoto' }; ok (@(Get-Puts $d).Count -eq $n) '移動: 二度目は送らない'
    $d = New-Case 'b'; $o = "$d/out"; New-Csv "$o/gmp_大阪府_1.csv"; Set-Content -LiteralPath "$o/送信済み" 'x'
    $null = Invoke-Case $d; ok ((Has $o 'gmp_大阪府_1.csv') -and @(Get-Puts $d).Count -eq 1) '移動: 移せなくても送信は成功'
    Remove-Item -LiteralPath "$o/送信済み"; $null = Invoke-Case $d; ok ((Has $o '送信済み/大阪府/gmp_大阪府_1.csv') -and @(Get-Puts $d).Count -eq 1) '移動: 次回移す・再送しない'

    # ---- 送信中・送信後の書き換え ----
    $d = New-Case 'w1'; $o = "$d/out"; New-Csv "$o/gmp_大阪府_1.csv"
    $null = Invoke-Case $d -vars @{ MUTATE = "echo more >> '$o/gmp_大阪府_1.csv'" }
    ok ((Has $o 'gmp_大阪府_1.csv') -and -not (Has $o '送信済み/大阪府/gmp_大阪府_1.csv')) '書き換え: 送信中に増えたものは移さない'
    (Get-Item -LiteralPath "$o/gmp_大阪府_1.csv").LastWriteTime = (Get-Date).AddMinutes(-30)
    $null = Invoke-Case $d; ok (@(Get-Puts $d).Count -eq 2 -and (Has $o '送信済み/大阪府/gmp_大阪府_1.csv')) '書き換え: 次回、新しい中身を送ってから移す'
    $d = New-Case 'w2'; $o = "$d/out"; New-Csv "$o/gmp_大阪府_1.csv" 0 'AAAAAAAA'
    $null = Invoke-Case $d -vars @{ MUTATE = "cp -p '$o/gmp_大阪府_1.csv' '$d/ref'; printf BBBBBBBB > '$o/gmp_大阪府_1.csv'; touch -r '$d/ref' '$o/gmp_大阪府_1.csv'" }
    ok ((Has $o 'gmp_大阪府_1.csv') -and (Get-Sent $d) -notmatch 'osaka|大阪') '書き換え: 同じ大きさ・日時で中身だけ変わったら、記録せず移さない'
    $null = Invoke-Case $d; ok (@(Get-Puts $d).Count -eq 2 -and [System.IO.File]::ReadAllText("$o/送信済み/大阪府/gmp_大阪府_1.csv") -eq 'BBBBBBBB') '書き換え: 次回、もう一度送る'
    $d = New-Case 'w3'; $o = "$d/out"; New-Csv "$o/gmp_大阪府_1.csv"
    $r = Invoke-Case $d -vars @{ MUTATE_MOVE = "echo more >> '$o/gmp_大阪府_1.csv'" }
    ok ((Has $o 'gmp_大阪府_1.csv') -and -not (Has $o '送信済み/大阪府/gmp_大阪府_1.csv') -and $r -match '移せませんでした') '書き換え: コピーの後に変わったら、元を消さずコピーを片づける'

    # ---- ArchiveDir の構成 ----
    $A = "$T/c/エリア"; $d = New-Case 'c' $A; $o = "$d/out"
    New-Item -ItemType Directory -Force "$A/関東地方/茨木県", "$A/北海道" | Out-Null
    New-Csv "$A/近畿地方/大阪府/gmp_大阪府_1.csv" 500 '既存'
    foreach ($p in '北海道', '茨城県', '三重県', '沖縄県', '大阪府', '長野県') { New-Csv "$o/gmp_${p}_1.csv" }
    New-Csv "$o/gmp_9.csv" 0 "a,b`n1,2`n"
    $null = Invoke-Case $d
    foreach ($x in '北海道/gmp_北海道_1.csv', '関東地方/茨木県/gmp_茨城県_1.csv', '近畿地方/三重県/gmp_三重県_1.csv', '九州地方/沖縄県/gmp_沖縄県_1.csv', '近畿地方/大阪府/gmp_大阪府_1_2.csv', '中部地方/長野県/gmp_長野県_1.csv', '県不明/gmp_9.csv') { ok (Has $A $x) ('構成: ' + $x) }
    ok (-not (Has $A '関東地方/茨城県') -and [System.IO.File]::ReadAllText("$A/近畿地方/大阪府/gmp_大阪府_1.csv") -eq '既存' -and @(Get-Files $o).Count -eq 0) '構成: 茨城県は作らない・上書きしない・元は無くなる'
    $d = New-Case 'm' "$T/m/nai"; New-Csv "$d/out/gmp_大阪府_1.csv"; $r = Invoke-Case $d
    ok ((Has $d 'out/gmp_大阪府_1.csv') -and @(Get-Puts $d).Count -eq 1 -and -not (Test-Path "$T/m/nai") -and $r -match '見つからない') '構成: ArchiveDir が無ければ送るだけ'

    # ---- リンク ----
    $d = New-Case 'k1' "$T/k1/link" -clean; New-Csv "$T/k1/real/近畿地方/大阪府/gmp_a.csv" 90; New-Csv "$T/k1/real/近畿地方/大阪府/gmp_b.csv" 80
    New-Item -ItemType SymbolicLink -Path "$T/k1/link" -Target "$T/k1/real" | Out-Null; New-Csv "$d/out/gmp_大阪府_1.csv"
    $null = Invoke-Case $d
    ok (@(Get-Files "$T/k1/real").Count -eq 2 -and (Has $d 'out/gmp_大阪府_1.csv') -and @(Get-Puts $d).Count -eq 1) 'リンク: ArchiveDir がリンクなら移さず消さない'
    foreach ($case in @(@('k2', '近畿地方'), @('k3', '近畿地方/大阪府'))) {
        $A = "$T/$($case[0])/エリア"; $d = New-Case $case[0] $A; New-Item -ItemType Directory -Force (Split-Path "$A/$($case[1])"), "$T/$($case[0])/outside" | Out-Null
        New-Item -ItemType SymbolicLink -Path "$A/$($case[1])" -Target "$T/$($case[0])/outside" | Out-Null
        New-Csv "$d/out/gmp_大阪府_1.csv"; $null = Invoke-Case $d
        ok (@(Get-Files "$T/$($case[0])/outside").Count -eq 0 -and (Has $d 'out/gmp_大阪府_1.csv')) ('リンク: 移し先の途中がリンクなら移さない ' + $case[1])
    }

    # ---- 削除 ----
    function New-Archive([string]$name, [switch]$clean, [int]$keep = 30, [switch]$real) {
        $script:A = "$T/$name/エリア"; $d = New-Case $name $A -clean:$clean -keep $keep -real:$real
        $O2 = "$A/近畿地方/大阪府"
        foreach ($r in @(@('gmp_rec31.csv', 31), @('gmp_rec29.csv', 29), @('gmp_recjust.csv', 0), @('tabelog_rec.csv', 40))) { New-Csv "$O2/$($r[0])" 200; Add-Rec $A "近畿地方\大阪府\$($r[0])" $r[1] }
        New-Csv "$O2/gmp_pre_plus.csv" 30.001; New-Csv "$O2/gmp_pre_minus.csv" 29.999
        New-Csv "$O2/2026.9.27/gmp_date.csv" 90; New-Csv "$O2/2026.9.27/other.csv" 90; New-Csv "$O2/gmp_memo.txt" 90; New-Csv "$O2/list.xlsx" 90
        New-Csv "$A/近畿地方/京都府/gmp_a.csv" 90; New-Csv "$A/近畿地方/京都府/2026.1.1/gmp_newest.csv" 60
        New-Csv "$A/北海道/gmp_h1.csv" 80; New-Csv "$A/北海道/gmp_h2.csv" 70
        New-Csv "$A/全国/建設/gmp_z.csv" 90; New-Csv "$A/全国/美容院/gmp_z2.csv" 90
        New-Csv "$O2/gmp_future.csv" -5
        New-Csv "$T/$name/outside/gmp_out.csv" 90; New-Csv "$T/$name/outside/gmp_out2.csv" 95
        New-Item -ItemType SymbolicLink -Path "$A/全国/link" -Target "$T/$name/outside" | Out-Null
        New-Item -ItemType SymbolicLink -Path "$A/全国/gmp_filelink.csv" -Target "$T/$name/outside/gmp_out.csv" | Out-Null
        [System.IO.File]::AppendAllText("$A/_移動の記録.txt", "..\outside\gmp_out.csv`t1`tx`t2000-01-01 00:00:00`r`n", $Utf8)
        return $d
    }
    function Get-Gone($before) { $after = Get-Files $A; return (@($before | Where-Object { $after -notcontains $_ } | Sort-Object) -join ' ') }
    function Join-Sorted($list) { return (@($list | Sort-Object) -join ' ') }

    $d = New-Archive 'e'; $b = Get-Files $A; $null = Invoke-Case $d
    ok ((Get-Gone $b) -eq (Join-Sorted '近畿地方/大阪府/gmp_rec31.csv', '近畿地方/大阪府/tabelog_rec.csv')) ('削除: false は記録のある分だけ ' + (Get-Gone $b))
    ok (@(Get-ChildItem "$d/trash" -Filter '$R*').Count -eq 2) '削除: ごみ箱へ2件'
    ok ([System.IO.File]::ReadAllText("$A/_移動の記録.txt") -notmatch 'gmp_rec31') '削除: 記録から外す'
    ok ((Has $A '_移動の記録.txt.bak') -and -not (Has $A '_移動の記録.txt.tmp')) '記録: 入れ替えで書き直し、控えが残る'

    $d = New-Archive 'f' -clean; $b = Get-Files $A; $snap = Get-Snapshot "$T/f"
    $null = Invoke-Case $d -more '-ListOnly'
    ok ((Get-Snapshot "$T/f") -eq $snap -and @(Get-Puts $d).Count -eq 0) '-ListOnly: 何も変えない'
    ok ([System.IO.File]::ReadAllText("$d/script/_削除対象の一覧.txt") -match '対象: 8件') '-ListOnly: 件数'
    $header = @([System.IO.File]::ReadAllLines("$d/script/_削除対象の一覧.txt"))[0..2]
    ok ($header[0] -match '^消す対象の一覧 \d{4}-.*何も消していません' -and $header[1] -match '^移し先: .+' -and $header[2] -match '^\$KeepDays = 30 / \$CleanOldArchive = True$') '-ListOnly: 見出しが1行ずつ'
    $null = Invoke-Case $d
    $expect = Join-Sorted '近畿地方/大阪府/gmp_rec31.csv', '近畿地方/大阪府/tabelog_rec.csv', '近畿地方/大阪府/gmp_pre_plus.csv', '近畿地方/大阪府/2026.9.27/gmp_date.csv', '近畿地方/京都府/gmp_a.csv', '北海道/gmp_h1.csv', '全国/建設/gmp_z.csv', '全国/美容院/gmp_z2.csv'
    ok ((Get-Gone $b) -eq $expect) ('削除: true ' + (Get-Gone $b))
    ok ((Has $A '近畿地方/京都府/2026.1.1/gmp_newest.csv') -and (Has $A '北海道/gmp_h2.csv') -and (Has $A '近畿地方/大阪府/gmp_recjust.csv')) '削除: 残す1つと移した直後は残る'
    ok ((Has "$T/f/outside" 'gmp_out.csv') -and (Has "$T/f/outside" 'gmp_out2.csv')) '削除: リンク先と外は触らない'

    # 県ごとに残す1つは、最大の半分以上の大きさの中で最新
    $A = "$T/s/エリア"; $d = New-Case 's' $A -clean
    New-Csv "$A/近畿地方/兵庫県/gmp_big_old.csv" 90 -size 1000; New-Csv "$A/近畿地方/兵庫県/2026.11.3/gmp_small_new.csv" 40 -size 100
    New-Csv "$A/近畿地方/大阪府/gmp_big_old.csv" 90 -size 1000; New-Csv "$A/近畿地方/大阪府/gmp_half.csv" 60 -size 500; New-Csv "$A/近畿地方/大阪府/gmp_under.csv" 50 -size 499
    New-Csv "$A/近畿地方/京都府/gmp_s1.csv" 90 -size 100; New-Csv "$A/近畿地方/京都府/gmp_s2.csv" 50 -size 80
    New-Csv "$A/近畿地方/奈良県/gmp_big_old.csv" 90 -size 1000; New-Csv "$A/近畿地方/奈良県/gmp_small_recent.csv" 5 -size 10
    $null = Invoke-Case $d
    ok ((Join-Sorted (Get-Files $A)) -eq (Join-Sorted '近畿地方/兵庫県/gmp_big_old.csv', '近畿地方/大阪府/gmp_half.csv', '近畿地方/京都府/gmp_s2.csv', '近畿地方/奈良県/gmp_big_old.csv', '近畿地方/奈良県/gmp_small_recent.csv')) ('残す1つ: ' + (Join-Sorted (Get-Files $A)))

    $d = New-Archive 'i' -clean; $b = Get-Files $A; $r = Invoke-Case $d -vars @{ BINMODE = 'fail' }
    ok ((Get-Gone $b) -eq '' -and $r -match 'ごみ箱へ入れられないので残します') 'ごみ箱: 失敗したら残る'
    $d = New-Archive 'i2' -clean; $b = Get-Files $A; $r = Invoke-Case $d -vars @{ BINMODE = 'permanent' }
    ok (@((Get-Gone $b) -split ' ').Count -eq 1 -and @(Get-Content "$d/trash/count").Count -eq 1 -and $r -match 'ごみ箱に入ったことを確認できません') ('ごみ箱: 入ったと確かめられなければ、1件でやめる ' + (Get-Gone $b))
    # ---- 削除を止める印 ----
    ok (-not (Has "$T/e/エリア" '_削除を停止中.txt')) '印: 全部確認できた回は残らない'
    $A = "$T/i2/エリア"; $d = "$T/i2"; $mark = "$A/_削除を停止中.txt"; $left = @(Get-Files $A).Count
    $text = if (Test-Path -LiteralPath $mark) { [System.IO.File]::ReadAllText($mark) } else { '' }
    ok ($text -match '確認できません' -and $text -match 'このファイルを消すと再開します' -and $text -match '対象: .*\.csv' -and $text -match '日時: ') '印: 確認できないと残る'
    $r = Invoke-Case $d
    ok (@(Get-Files $A).Count -eq $left -and @([regex]::Matches($r, '削除は停止中です')).Count -eq 1) '印: 次の回は1件も消さない(ログは1行)'
    $snap = Get-Snapshot $d; $null = Invoke-Case $d -more '-ListOnly'
    ok ((Get-Snapshot $d) -eq $snap -and [System.IO.File]::ReadAllText("$d/script/_削除対象の一覧.txt") -match '削除は停止中') '印: -ListOnly は一覧に出すだけ'
    New-Csv "$d/out/gmp_大阪府_1.csv"; $null = Invoke-Case $d
    ok (@(Get-Puts $d).Count -eq 1 -and (Has $A '近畿地方/大阪府/gmp_大阪府_1.csv')) '印: 停止中も送信と移動は続ける'
    Remove-Item -LiteralPath $mark; $left = @(Get-Files $A).Count; $null = Invoke-Case $d
    ok (@(Get-Files $A).Count -lt $left -and -not (Test-Path -LiteralPath $mark)) '印: 消すと再開する'
    $d = New-Archive 'm1' -clean; $b = Get-Files $A; $r = Invoke-Case $d -vars @{ MARKFAIL = '1' }
    ok ((Get-Gone $b) -eq '' -and $r -match '印を書けないので') '印: 書けなければ消さない'
    $d = New-Archive 'm2' -clean; $b = Get-Files $A; $null = Invoke-Case $d -vars @{ BINMODE = 'crash' }
    ok ((Has $A '_削除を停止中.txt') -and @((Get-Gone $b) -split ' ').Count -eq 1) '印: 途中で落ちたら残る'
    $left = @(Get-Files $A).Count; $null = Invoke-Case $d; ok (@(Get-Files $A).Count -eq $left) '印: 落ちたあとの回は消さない'
    $d = New-Archive 'm3' -clean; $b = Get-Files $A; $null = Invoke-Case $d -vars @{ BINMODE = 'permanent-error' }
    ok ((Has $A '_削除を停止中.txt') -and @((Get-Gone $b) -split ' ').Count -eq 1) '印: 失敗と出たのにファイルが無いときも止まる'
    $d = New-Archive 'm4' -clean; $null = Invoke-Case $d -vars @{ BINMODE = 'fail' }
    ok (-not (Has $A '_削除を停止中.txt')) '印: ファイルが残っている失敗では止めない'

    $d = New-Archive 'j' -clean -real; $b = Get-Files $A; $r = Invoke-Case $d
    ok ((Get-Gone $b) -eq '' -and $r -match '残し') 'ごみ箱: 本物の確認(Windows でない)では残る'
    $d = New-Case 'r' "$T/r/エリア" -clean; $A = "$T/r/エリア"
    New-Csv "$A/全国/建設/gmp_x.csv" 90; New-Csv "$A/全国/建設/gmp_y.csv" 90
    $null = Invoke-Case $d -vars @{ MUTATE_DELETE = "for f in '$A/全国/建設/'gmp_*.csv; do echo changed >> `"`$f`"; done" }
    ok (@(Get-Files $A).Count -eq 1) '直前の確認: 一覧のあとに変わったファイルは残る'
    $d = New-Archive 'k' -clean; & chmod 444 "$A/全国/建設/gmp_z.csv"; $null = Invoke-Case $d; ok (Has $A '全国/建設/gmp_z.csv') 'ごみ箱: 読み取り専用は残る'
    $d = New-Archive 'l' -clean -keep 0; $b = Get-Files $A; $null = Invoke-Case $d; ok ((Get-Gone $b) -eq '') '削除: KeepDays=0'
    $d = New-Case 'n' "$T/n" -clean; New-Csv "$d/out/gmp_大阪府_new.csv" 100; $null = Invoke-Case $d -vars @{ FAILPAT = 'osaka' }; ok (Has $d 'out/gmp_大阪府_new.csv') '削除: 送るフォルダの中は消さない'
    $d = New-Case 'p' -clean; New-Csv "$d/out/送信済み/大阪府/gmp_a.csv" 100; New-Csv "$d/out/送信済み/大阪府/gmp_b.csv" 90; $null = Invoke-Case $d; ok (@(Get-Files "$d/out").Count -eq 2) '削除: ArchiveDir が空なら前からあるCSVは残る'

    # ---- 移動の記録の書き直し ----
    $d = New-Archive 'x1' -clean; New-Item -ItemType Directory "$A/_移動の記録.txt.tmp" | Out-Null; $lines = [System.IO.File]::ReadAllText("$A/_移動の記録.txt")
    $r = Invoke-Case $d
    ok ($r -match '書き直せませんでした' -and [System.IO.File]::ReadAllText("$A/_移動の記録.txt") -eq $lines) '記録: 書き直しに失敗しても元の記録が残る'
    $null = Invoke-Case $d; ok (Has $A '近畿地方/大阪府/gmp_recjust.csv') '記録: 失敗のあとも、移した直後のファイルは残る'
    $d = New-Archive 'x2' -clean; Set-Content -LiteralPath "$A/_移動の記録.txt.tmp" 'garbage'; $null = Invoke-Case $d
    ok (-not (Has $A '_移動の記録.txt.tmp') -and -not (Has $A '近畿地方/大阪府/gmp_rec31.csv')) '記録: 一時ファイルの残りがあっても動く'
    $d = New-Archive 'x3' -clean; Move-Item -LiteralPath "$A/_移動の記録.txt" "$A/_移動の記録.txt.bak"; $null = Invoke-Case $d
    ok ((Has $A '_移動の記録.txt') -and (Has $A '近畿地方/大阪府/gmp_recjust.csv')) '記録: 本体が無ければ控えから戻す'
    $A = "$T/x4/エリア"; $d = New-Case 'x4' $A -clean; New-Item -ItemType Directory -Force $A | Out-Null
    [System.IO.File]::WriteAllText("$A/_移動の記録.txt", '途中で切れた行', $Utf8); New-Csv "$d/out/gmp_大阪府_1.csv" 100
    New-Csv "$A/近畿地方/大阪府/gmp_newer.csv" 40
    $null = Invoke-Case $d; $null = Invoke-Case $d
    ok ((Has $A '近畿地方/大阪府/gmp_大阪府_1.csv') -and @([System.IO.File]::ReadAllLines("$A/_移動の記録.txt") | Where-Object { $_.StartsWith('近畿地方\') }).Count -eq 1) '記録: 切れた行の後でも、新しい記録は別の行になる'

    # ---- ごみ箱の設定の読み取り(関数だけを取り出して確かめる) ----
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Get-Item $SRC).FullName, [ref]$null, [ref]$null)
    foreach ($name in 'Get-VolumeBinReason', 'Get-NoBinReason') { Invoke-Expression ($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)[0].Extent.Text) }
    function Get-RegValues([string]$path) {
        if ($script:regError) { throw 'access denied' }
        if ($path -like '*\Policies\Explorer') { return $script:policy }
        if ($path -like '*\Volume\*') { return $script:volume }
        return $script:base
    }
    function Get-VolumeGuid([string]$letter) { return $script:guid }
    $probe = "$T/probe.csv"; New-Csv $probe; $file = Get-Item $probe
    function Test-Bin($volume, $policy = $null, $base = $null, $guid = '{1}', [switch]$broken) {
        $script:volume = $volume; $script:policy = $policy; $script:base = $base; $script:guid = $guid; $script:regError = [bool]$broken
        return (Get-VolumeBinReason $file)
    }
    $good = [pscustomobject]@{ NukeOnDelete = 0; MaxCapacity = 100 }
    ok ((Test-Bin $good) -eq '') ('設定: 有効・上限以内なら使う: ' + (Test-Bin $good))
    ok ((Test-Bin $null) -ne '') '設定: ドライブの設定が無ければ残す'
    ok ((Test-Bin $good -guid '') -ne '') '設定: GUID が取れなければ残す'
    ok ((Test-Bin $good -broken) -ne '') '設定: 読めなければ残す'
    ok ((Test-Bin ([pscustomobject]@{ MaxCapacity = 100 })) -ne '') '設定: NukeOnDelete が無ければ残す'
    ok ((Test-Bin ([pscustomobject]@{ NukeOnDelete = 0 })) -ne '') '設定: 上限が無ければ残す'
    ok ((Test-Bin ([pscustomobject]@{ NukeOnDelete = 1; MaxCapacity = 100 })) -ne '') '設定: ごみ箱を使わない'
    ok ((Test-Bin ([pscustomobject]@{ NukeOnDelete = 0; MaxCapacity = 0 })) -ne '') '設定: 上限より大きい'
    ok ((Test-Bin $good -policy ([pscustomobject]@{ NoRecycleFiles = 1 })) -ne '') '設定: ポリシー'
    ok ((Test-Bin $good -base ([pscustomobject]@{ NukeOnDelete = 1 })) -ne '') '設定: 全体の設定'
    foreach ($a in 0x1000, 0x400000, 0x401620) { ok ((Get-NoBinReason ([pscustomobject]@{ Attributes = $a; IsReadOnly = $false; FullName = '/nonexistent' })) -match 'オンラインのみ') ('オンラインのみは残す ' + $a) }
} finally {
    Remove-Item -LiteralPath $T -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host ('gmp-upload(pwsh ' + $PSVersionTable.PSVersion + '): ' + $script:pass + ' passed, ' + $script:fail + ' failed')
if ($script:fail -gt 0) { exit 1 }
exit 0
