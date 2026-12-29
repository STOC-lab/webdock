'use strict';
/**
 * PCから届いた gmp_*.csv の自動取り込み(src/inboxImport.js・cli/inbox-import.js)のテスト。DB・本物の取り込み・ネットワーク不要。
 *   子プロセス(warehouse-import)・メモリ・時計・ロックは偽物を差し込む。
 *   確かめること: 対象の選び方(ドット始まり・新しすぎる・パターン外・古い順・max-files) / メモリ不足で取り込まない /
 *   結果JSONの読み取りと成功の判定 / 移動先の名前 / _done の古い日付の削除判定 / 1ファイルずつ・失敗はそのまま _error /
 *   別の取り込みが動いていれば何もしない / ロック / --dry-run / ZIP / 県名の読み取り(PC側の表との一致)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const IM = require('../src/inboxImport');
const CLI = require('../cli/inbox-import');
const { PREFECTURES } = require('../src/regions');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);

const NOW = new Date(2026, 11, 21, 12, 0, 0); // 2026-12-21 12:00(ローカル)
const MIN = 60000;
const ent = (pc, name, ageMin, size = 100) => ({ pc, name, size, mtimeMs: NOW.getTime() - ageMin * MIN });

(async () => {
  // ---- 名前の判定 ----
  ok(IM.isTargetName('gmp_osaka_1.csv'), '名前: 通常のCSV');
  ok(IM.isTargetName('gmp_大阪府_20261217-135015.csv'), '名前: 日本語のCSV');
  ok(IM.isTargetName('gmp_all.ZIP'), '名前: zip(大文字小文字は問わない)');
  ok(!IM.isTargetName('.tmp_gmp_osaka_1.csv'), '名前: ドット始まりは対象外(送信中)');
  ok(!IM.isTargetName('.gmp_osaka_1.csv'), '名前: ドット始まりは対象外2');
  ok(!IM.isTargetName('osaka.csv'), '名前: gmp_ で始まらない');
  ok(!IM.isTargetName('gmp_a.txt'), '名前: 拡張子が違う');
  ok(!IM.isTargetName('gmp_a/b.csv') && !IM.isTargetName('gmp_a\\b.csv') && !IM.isTargetName('gmp_..a.csv') && !IM.isTargetName('gmp_a*.csv') && !IM.isTargetName('gmp_a?.csv'), '名前: 区切り・..・ワイルドカードは不可');
  ok(!IM.isTargetName('gmp_' + 'a'.repeat(200) + '.csv'), '名前: 長すぎる');
  ok(IM.isPcName('note') && IM.isPcName('toc') && IM.isPcName('pc-2') && !IM.isPcName('_done') && !IM.isPcName('_error') && !IM.isPcName('.x') && !IM.isPcName('Note') && !IM.isPcName('a/b') && !IM.isPcName(''), 'PC名の判定');

  // ---- 対象の選び方 ----
  const entries = [
    ent('note', 'gmp_c.csv', 30),
    ent('stoc', 'gmp_a.csv', 120),
    ent('note', '.tmp_gmp_x.csv', 500),    // ドット始まり
    ent('toc', 'gmp_new.csv', 1),          // 1分前 = 新しすぎ
    ent('toc', 'gmp_edge.csv', 2),         // ちょうど2分 = まだ(2分より前だけ)
    ent('toc', 'gmp_ok3.csv', 3),
    ent('toc', 'readme.txt', 300),         // パターン外
    ent('_done', 'gmp_old.csv', 300),      // PC名ではない
    ent('toc', 'gmp_empty.csv', 300, 0),   // 空
    ent('stoc', 'gmp_b.zip', 60),
  ];
  const sel = IM.selectCandidates(entries, { now: NOW.getTime() });
  eq(sel.map((e) => e.pc + '/' + e.name), ['stoc/gmp_a.csv', 'stoc/gmp_b.zip', 'note/gmp_c.csv', 'toc/gmp_ok3.csv'], '選び方: 外すもの・古い順');
  eq(IM.selectCandidates(entries, { now: NOW.getTime(), minAgeMs: 10 * MIN }).map((e) => e.name), ['gmp_a.csv', 'gmp_b.zip', 'gmp_c.csv'], '選び方: 新しさの下限を変えられる');
  eq(IM.selectCandidates([ent('b', 'gmp_1.csv', 10), ent('a', 'gmp_2.csv', 10), ent('a', 'gmp_1.csv', 10)], { now: NOW.getTime() }).map((e) => e.pc + e.name), ['agmp_1.csv', 'agmp_2.csv', 'bgmp_1.csv'], '同じ時刻なら PC名・名前の順');
  eq(IM.selectCandidates(null, { now: NOW.getTime() }), [], '選び方: null でも落ちない');
  eq(IM.pickBatch(sel, 2).map((e) => e.name), ['gmp_a.csv', 'gmp_b.zip'], 'max-files で先頭から');
  eq(IM.pickBatch(sel, 99).length, 4, 'max-files が多くても全部');
  eq(IM.pickBatch(sel, 0).length, 0, 'max-files 0');

  // ---- メモリ ----
  eq(IM.parseMemAvailableMb('MemTotal:       11534336 kB\nMemFree:  1000 kB\nMemAvailable:    3891200 kB\nBuffers: 1 kB\n'), 3800, 'MemAvailable をMBで読む');
  eq(IM.parseMemAvailableMb('MemTotal: 1 kB\n'), null, 'MemAvailable がなければ null');
  eq(IM.parseMemAvailableMb(''), null, '空は null');
  ok(IM.memoryOk(1500, 1500) && IM.memoryOk(2000, 1500), 'メモリ: しきい値以上なら取り込む');
  ok(!IM.memoryOk(1499, 1500) && !IM.memoryOk(null, 1500) && !IM.memoryOk(undefined, 1500), 'メモリ: 足りない・読めないときは取り込まない');
  eq(typeof CLI.memAvailableMb(), process.platform === 'linux' ? 'number' : 'object', '本物の /proc/meminfo が読める(linux)');

  // ---- 結果JSON・成功の判定 ----
  const good = ['[1/1] gmp_x.csv 読込100', '合計: ...', '取り込み結果JSON: {"dryRun":false,"phoneMatching":true,"files":1,"rows":132353,"cid":131974,"phone":0,"phoneUrlFilled":0,"phoneUrlDiffered":0,"exact":0,"held":0,"inserted":379,"skipped":0,"errors":0}', 'リンク完了: 549件を営業アプリの店舗に紐付けました'];
  const r1 = IM.parseResultLine(good);
  eq([r1.rows, r1.cid, r1.inserted, r1.errors, r1.held], [132353, 131974, 379, 0, 0], '結果JSON: 数字を読む');
  eq(IM.parseResultLine(['なし']), null, '結果JSON: なければ null');
  eq(IM.parseResultLine(['取り込み結果JSON: {こわれた']), null, '結果JSON: 壊れていれば null');
  eq(IM.parseResultLine(['取り込み結果JSON: {"rows":1,"errors":0}', '取り込み結果JSON: {"rows":2,"errors":0}']).rows, 2, '結果JSON: 最後の行を使う');
  eq(IM.judgeResult({ code: 0, lines: good }).ok, true, '判定: 終了コード0・結果あり・エラー0 → 成功');
  eq(IM.judgeResult({ code: 1, lines: good }).ok, false, '判定: 終了コード1 → 失敗');
  eq(IM.judgeResult({ code: null, lines: good }).ok, false, '判定: 強制終了 → 失敗');
  eq(IM.judgeResult({ code: 0, lines: ['何も出ない'] }).ok, false, '判定: 結果JSONなし → 失敗');
  eq(IM.judgeResult({ code: 0, lines: ['取り込み結果JSON: {"rows":10,"errors":1}'] }).ok, false, '判定: 結果JSONのエラーが1以上 → 失敗(終了コードは0でも)');
  eq(IM.judgeResult({ code: 0, lines: ['取り込み結果JSON: {"rows":0,"errors":0}'] }).ok, false, '判定: 読込0行 → 失敗');

  // ---- 移動先の名前・_done の削除判定 ----
  eq(IM.movedName('note', 'gmp_大阪府_1.csv'), 'note__gmp_大阪府_1.csv', '移動先の名前: <PC名>__<元の名前>');
  eq(IM.doneDirName(NOW), '20261221', '_done の日付フォルダ名');
  eq(IM.splitErrorName('note__gmp_a.csv'), { pc: 'note', name: 'gmp_a.csv' }, '_error の名前を分ける');
  eq(IM.splitErrorName('toc__gmp_大阪府_1.csv'), { pc: 'toc', name: 'gmp_大阪府_1.csv' }, '_error の名前を分ける(日本語)');
  for (const bad of ['', 'gmp_a.csv', '__gmp_a.csv', 'note__a.csv', 'note__gmp_a.txt', '../note__gmp_a.csv', 'note__../gmp_a.csv', 'note__gmp_a/b.csv', '.note__gmp_a.csv', '_done__gmp_a.csv', 'No te__gmp_a.csv']) eq(IM.splitErrorName(bad), null, '_error の名前: 不正は null ' + JSON.stringify(bad));
  eq(IM.expiredDoneDirs(['20261120', '20261121', '20261122', '20261221', 'memo', '2026112'], NOW, 30), ['20261120'], 'keep-days 30: 11/21(30日前)は残し、それより前を消す');
  eq(IM.expiredDoneDirs(['20261220', '20261214', '20261213'], NOW, 7), ['20261213'], 'keep-days 7');
  eq(IM.expiredDoneDirs(['20251231'], new Date(2026, 0, 5), 30), ['20251231'].filter(() => false), '年またぎ: 1/5 の30日前は 12/6');
  eq(IM.expiredDoneDirs(['20251205', '20251206'], new Date(2026, 0, 5), 30), ['20251205'], '年またぎ2');

  // ---- 県名 ----
  eq(IM.prefectureFromName('gmp_大阪府_20261217-135015.csv'), '大阪府', '県名: 日本語');
  eq(IM.prefectureFromName('gmp_osaka_20261217-135015.csv'), '大阪府', '県名: ローマ字');
  eq(IM.prefectureFromName('gmp_x_20261217.csv'), '', '県名: 分からなければ空');
  eq(IM.prefectureFromName('gmp_all.csv'), '', '県名: 区切りがなければ空');
  eq(IM.ROMAJI.length, PREFECTURES.length, 'ローマ字の表は47件');
  // PC側スクリプトの表(PrefJa / PrefEn)が、VPS側の表と同じ並びか
  const ps = fs.readFileSync(path.join(__dirname, '..', 'tools', 'pc', 'gmp-upload.ps1'), 'utf8');
  const arr = (name) => (new RegExp('\\$' + name + ' = @\\((.*)\\)').exec(ps)[1].match(/'([^']+)'/g) || []).map((x) => x.slice(1, -1));
  eq(arr('PrefJa'), PREFECTURES, 'PC側の表(日本語)が regions.js と同じ');
  eq(arr('PrefEn'), IM.ROMAJI, 'PC側の表(ローマ字)が src/inboxImport.js と同じ');
  eq(fs.readFileSync(path.join(__dirname, '..', 'tools', 'pc', 'gmp-upload.ps1.txt')).equals(fs.readFileSync(path.join(__dirname, '..', 'tools', 'pc', 'gmp-upload.ps1'))), true, 'gmp-upload.ps1.txt は .ps1 と同じ中身');
  eq(fs.readFileSync(path.join(__dirname, '..', 'tools', 'pc', 'gmp-upload.ps1')).subarray(0, 3).toString('hex'), 'efbbbf', 'PC側スクリプトはBOM付きUTF-8(PowerShell 5.1で日本語が化けない)');
  // 受け取りフォルダの既定(gmpup の閉じ込め先の中)と、PC側が sftp だけで送ること
  eq(IM.DEFAULT_INBOX, '/var/data/gmp-in/inbox', '受け取りフォルダの既定は閉じ込め先の中');
  ok(/\$RemoteBase = '\/inbox'/.test(ps), 'PC側: 閉じ込めの中のパス /inbox/<PC名>/ に送る');
  const psCode = ps.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  ok(/sftp\.exe/.test(psCode) && !/scp\.exe|ssh\.exe/.test(psCode) && /-b \$batch/.test(psCode) && /rename /.test(psCode) && /\.tmp_/.test(psCode) && /ls -l /.test(psCode), 'PC側: ssh/scp は使わず sftp のバッチ(put→rename→ls -l)で送る');
  ok(/\$stage\.Replace\('\\', '\/'\)/.test(psCode), 'PC側: バッチのローカルパスは / 区切りにする');
  eq(ps.includes('\r\n') && !/[^\r]\n/.test(ps), true, 'PC側スクリプトは CRLF');
  // 送ったあとの移動と、古い分の削除
  const box = ps.slice(0, ps.indexOf('# ========================================='));
  ok(/^\$ArchiveDir\s+= ''\s+#/m.test(box) && /^\$KeepDays\s+= 30\s+#/m.test(box), 'PC側: $ArchiveDir(既定は空)と $KeepDays(既定30)は PCごとの設定の枠の中');
  ok(/function Get-FilePref[\s\S]*Get-ContentPref \$file[\s\S]*return \$NoPref/.test(psCode), 'PC側: 県は名前から。無ければ中身、分からなければ県不明');
  const regions = psCode.slice(psCode.indexOf('$Regions = @{'), psCode.indexOf('function Join-Rel'));
  const inRegion = regions.split('\n').filter((l) => /地方' = @\(/.test(l)).flatMap((l) => l.split('@(')[1].match(/[^',()\r\n ]+/g));
  eq([...inRegion].sort(), PREFECTURES.filter((p) => p !== '北海道').sort(), 'PC側: 地方の表は北海道以外の46都府県を1回ずつ');
  ok(/'近畿地方' = @\('三重県'/.test(regions) && /'沖縄県'\)/.test(regions.split('\n').find((l) => l.includes('九州地方'))) && psCode.includes('\\茨木県'), 'PC側: 三重は近畿・沖縄は九州・茨木県のフォルダも使う');
  ok(psCode.indexOf('AppendAllText($SentFile') > 0 && psCode.indexOf('AppendAllText($SentFile') < psCode.indexOf('if ($recorded) { Move-Sent $f $root $key $sentHash }'), 'PC側: 送信の記録を書いてから移す');
  ok(/while \(Test-Path -LiteralPath \(Join-Path \$folder \$name\)\)/.test(psCode) && /File\]::Copy\(\$source, \$dest, \$false\)[\s\S]*\$hash -ne \(Get-Sha \$source\)[\s\S]*File\]::Delete\(\$source\)/.test(psCode), 'PC側: 上書きせず、コピー→中身の確認→元を消す');
  ok(/-not \(\$KeepDays -gt 0\) -or \$script:BinStop\) \{ return \}/.test(psCode) && /\$f\.Length -eq \$p\[1\]/.test(psCode) && /\$since -gt \$expire/.test(psCode), 'PC側: 0なら消さない・記録と同じ大きさ・日数で判断');
  ok(!/Remove-Item[^\r\n]*-Recurse|-File -Recurse|-Recurse -File/.test(psCode), 'PC側: フォルダごと消さない・下の階層を拾わない');
  ok(/^\$CleanOldArchive\s+= \$false\s+#/m.test(box) && /\$old = \$CleanOldArchive -and \$ArchiveDir/.test(psCode), 'PC側: 前からあるCSVは、既定では消さない・$ArchiveDir が空なら効かない');
  ok(/RecycleOption\]::SendToRecycleBin/.test(psCode) && !/RecycleOption\]::DeletePermanently/.test(psCode) && (psCode.match(/File\]::Delete\([^)]*\)/g) || []).join(' ') === 'File]::Delete($source) File]::Delete($markPath)', 'PC側: 古い分はごみ箱へ(File.Delete は移すときの元ファイルと停止の印だけ)');
  ok(psCode.indexOf('Add-MoveRecord $root (') > 0 && psCode.indexOf('Add-MoveRecord $root (') < psCode.indexOf('[System.IO.File]::Delete($source)'), 'PC側: 移した記録を書いてから元を消す');
  ok(/param\(\[switch\]\$ListOnly\)/.test(psCode) && /'Junction' -or \$i\.LinkType -eq 'SymbolicLink'/.test(psCode), 'PC側: -ListOnly がある・リンクの先はたどらない');
  // cron のひな形
  const cronT = fs.readFileSync(path.join(__dirname, '..', 'ops', 'cron.d', 'webdock-inbox-import.template'), 'utf8');
  ok(/^\*\/15 \* \* \* \* root cd \/var\/www\/webdock && @NODE@ cli\/inbox-import\.js >> \/var\/log\/webdock-inbox-import\.log 2>&1$/m.test(cronT) && !cronT.split('\n').filter((l) => !l.startsWith('#')).join('\n').includes('/usr/bin/node'), 'cron のひな形: node は @NODE@ のプレースホルダ');

  // ---- 引数 ----
  eq(CLI.parseArgs([]), { dryRun: false, minFreeMb: 1500, maxFiles: 5, keepDays: 30 }, '引数: 既定');
  eq(CLI.parseArgs(['--dry-run', '--min-free-mb', '2000', '--max-files=2', '--keep-days', '7']), { dryRun: true, minFreeMb: 2000, maxFiles: 2, keepDays: 7 }, '引数: 指定');
  for (const bad of [['--max-files', '0'], ['--max-files', 'x'], ['--keep-days', '0'], ['--min-free-mb', '-1'], ['--nothing']]) {
    let msg = null; try { CLI.parseArgs(bad); } catch (e) { msg = e.message; }
    ok(msg, '引数: 不正は拒否 ' + bad.join(' '));
  }

  // ---- 別の取り込みが動いているか(/proc の偽物) ----
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-proc-'));
  const fakeProc = (pid, args) => { fs.mkdirSync(path.join(proc, String(pid))); fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), args.join('\0') + '\0'); };
  fakeProc(100, ['node', 'src/server.js']);
  fakeProc(101, ['/usr/bin/vim', 'cli/warehouse-import.js.bak']);
  fs.mkdirSync(path.join(proc, 'self')); fs.mkdirSync(path.join(proc, 'abc'));
  eq(CLI.importRunning(proc), false, '別の取り込み: 動いていない');
  fakeProc(102, ['node', 'cli/warehouse-import.js', '--root', '/var/data/gmp/uploads/x', '--pattern', 'gmp_*.csv']);
  eq(CLI.importRunning(proc), true, '別の取り込み: 管理画面の取り込み(相対パス)を見つける');
  fs.rmSync(path.join(proc, '102'), { recursive: true });
  fakeProc(103, ['/opt/node/bin/node', '/var/www/webdock/cli/warehouse-import.js', '--link-only']);
  eq(CLI.importRunning(proc), true, '別の取り込み: 絶対パスも見つける');
  eq(CLI.importRunning(path.join(proc, 'nothing')), false, '別の取り込み: /proc が読めなければ false');
  fs.rmSync(proc, { recursive: true, force: true });

  // ---- 実行(偽物の道具で) ----
  const mk = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-run-'));
    const inbox = path.join(root, 'inbox');
    const put = (pc, name, ageMin, body = 'x'.repeat(50)) => {
      const f = path.join(inbox, pc, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body);
      const t = new Date(NOW.getTime() - ageMin * MIN); fs.utimesSync(f, t, t); return f;
    };
    return { root, inbox, put, logFile: path.join(root, 'log.jsonl') };
  };
  const goodLines = (rows, errors = 0) => ['取り込み結果JSON: ' + JSON.stringify({ dryRun: false, phoneMatching: true, files: 1, rows, cid: rows - 5, phone: 0, exact: 0, held: 0, inserted: 5, skipped: 0, errors })];
  const mkDeps = (env, over = {}) => {
    const calls = [], logs = [];
    let locked = false;
    const d = {
      calls, logs,
      now: () => NOW,
      memAvailableMb: () => 4000,
      importRunning: () => false,
      runImport: async ({ root, pattern }) => {
        const files = fs.readdirSync(root);
        calls.push({ root, pattern, files, content: fs.readFileSync(path.join(root, pattern), 'utf8').length });
        return { code: 0, lines: goodLines(1000 + calls.length) };
      },
      lock: () => { if (locked) return false; locked = true; return true; },
      unlock: () => { locked = false; },
      log: (m) => logs.push(m),
      extractZip: () => { throw new Error('使わない'); },
      isLocked: () => locked,
      ...over,
    };
    return d;
  };
  const optsOf = (env, o = {}) => ({ inboxDir: env.inbox, logFile: env.logFile, minFreeMb: 1500, maxFiles: 5, keepDays: 30, dryRun: false, ...o });
  const readLog = (env) => (fs.existsSync(env.logFile) ? fs.readFileSync(env.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

  // 正常: 古い順・1ファイルずつ・max-files・_done へ移動・記録
  {
    const env = mk();
    env.put('note', 'gmp_osaka_3.csv', 30);
    env.put('stoc', 'gmp_nara_2.csv', 120);
    env.put('toc', 'gmp_hyogo_1.csv', 60);
    env.put('note', '.tmp_gmp_kyoto.csv', 600);
    env.put('toc', 'gmp_new.csv', 1);
    env.put('toc', 'memo.txt', 600);
    const deps = mkDeps(env);
    const r = await IM.run(optsOf(env, { maxFiles: 2 }), deps);
    eq(r.status, 'done', '正常: done');
    eq([r.processed, r.failed], [2, 0], '正常: max-files 2 件だけ');
    eq(deps.calls.map((c) => c.pattern), ['gmp_nara_2.csv', 'gmp_hyogo_1.csv'], '正常: 古い順(stoc/nara → toc/hyogo)');
    ok(deps.calls.every((c) => c.files.length === 1 && c.files[0] === c.pattern), '正常: 取り込みに渡す一時フォルダにはそのファイルだけ(1ファイルずつ)');
    ok(deps.calls.every((c) => !c.root.startsWith(path.join(env.inbox, 'note'))), '正常: 受け取りフォルダそのものは渡さない');
    const d = IM.doneDirName(NOW);
    ok(fs.existsSync(path.join(env.inbox, '_done', d, 'stoc__gmp_nara_2.csv')) && fs.existsSync(path.join(env.inbox, '_done', d, 'toc__gmp_hyogo_1.csv')), '正常: _done/<日付>/<PC名>__<名前> へ移動');
    ok(!fs.existsSync(path.join(env.inbox, 'stoc', 'gmp_nara_2.csv')), '正常: 元の場所からはなくなる');
    ok(fs.existsSync(path.join(env.inbox, 'note', 'gmp_osaka_3.csv')) && fs.existsSync(path.join(env.inbox, 'note', '.tmp_gmp_kyoto.csv')) && fs.existsSync(path.join(env.inbox, 'toc', 'gmp_new.csv')) && fs.existsSync(path.join(env.inbox, 'toc', 'memo.txt')), '正常: 残り・ドット始まり・新しすぎ・パターン外は触らない');
    ok(!fs.existsSync(path.join(env.inbox, '_work', fs.existsSync(path.join(env.inbox, '_work')) ? fs.readdirSync(path.join(env.inbox, '_work'))[0] || 'x' : 'x')), '正常: 作業用の一時フォルダは片づく');
    const lg = readLog(env);
    eq(lg.length, 2, '記録: 2行');
    eq([lg[0].pc, lg[0].file, lg[0].ok, lg[0].rows, lg[0].cid, lg[0].inserted, lg[0].errors, lg[0].exitCode], ['stoc', 'gmp_nara_2.csv', true, 1001, 996, 5, 0, 0], '記録: PC・ファイル・結果・終了コード');
    ok(lg[0].startedAt && lg[0].endedAt && typeof lg[0].seconds === 'number', '記録: 開始・終了時刻と所要時間');
    ok(!deps.isLocked(), '正常: 終わったらロックを外す');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // 失敗: _error へ・次の回は自動でやり直さない・ほかのファイルは続ける
  {
    const env = mk();
    env.put('note', 'gmp_bad.csv', 100);
    env.put('note', 'gmp_good.csv', 50);
    const deps = mkDeps(env, {
      runImport: async ({ pattern }) => (pattern === 'gmp_bad.csv' ? { code: 1, lines: ['エラー: 倉庫のデータベースに接続できませんでした', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] } : { code: 0, lines: goodLines(500) }),
    });
    const r = await IM.run(optsOf(env), deps);
    eq([r.processed, r.failed], [1, 1], '失敗: 1件成功・1件失敗');
    ok(fs.existsSync(path.join(env.inbox, '_error', 'note__gmp_bad.csv')), '失敗: _error/<PC名>__<名前> へ移動');
    ok(!fs.existsSync(path.join(env.inbox, 'note', 'gmp_bad.csv')), '失敗: 受け取りフォルダには残さない(自動ではやり直さない)');
    const lg = readLog(env);
    eq([lg[0].ok, lg[0].exitCode, lg[0].reason], [false, 1, '終了コード 1(エラー: 倉庫のデータベースに接続できませんでした)'], '失敗: 記録に終了コードと理由');
    eq(lg[0].errorTail.length, 8, '失敗: エラーの末尾8行');
    eq(lg[0].errorTail[7], 'i', '失敗: 末尾が最後の行');
    eq(readLog(env)[1].ok, true, '失敗: 次のファイルは続けて取り込む');
    const deps2 = mkDeps(env);
    await IM.run(optsOf(env), deps2);
    eq(deps2.calls.length, 0, '失敗: 次の回に _error のファイルは取り込まない');
    // 戻す → 取り込む
    eq(IM.requeueError(env.inbox, 'note__gmp_bad.csv').ok, true, '失敗: 戻せる');
    const deps3 = mkDeps(env);
    await IM.run(optsOf(env), deps3);
    eq(deps3.calls.map((c) => c.pattern), ['gmp_bad.csv'], '失敗: 戻したら次の回で取り込む');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // 結果JSONのエラーが1以上なら終了コード0でも失敗
  {
    const env = mk();
    env.put('toc', 'gmp_e.csv', 100);
    const deps = mkDeps(env, { runImport: async () => ({ code: 0, lines: goodLines(10, 1) }) });
    const r = await IM.run(optsOf(env), deps);
    eq(r.failed, 1, 'エラーあり: 失敗扱い');
    ok(fs.existsSync(path.join(env.inbox, '_error', 'toc__gmp_e.csv')), 'エラーあり: _error へ');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // メモリ不足: その回は取り込まない / 途中で足りなくなったら残りは次回
  {
    const env = mk();
    env.put('note', 'gmp_a.csv', 100);
    const deps = mkDeps(env, { memAvailableMb: () => 1200 });
    const r = await IM.run(optsOf(env), deps);
    eq([r.status, deps.calls.length], ['lowmem', 0], 'メモリ不足: 取り込まない');
    ok(fs.existsSync(path.join(env.inbox, 'note', 'gmp_a.csv')) && !fs.existsSync(path.join(env.inbox, '_error')), 'メモリ不足: ファイルはそのまま(失敗扱いにしない)');
    ok(deps.logs.some((l) => /メモリ/.test(l) && /1200MB/.test(l)), 'メモリ不足: ログに理由');
    eq(readLog(env).length, 0, 'メモリ不足: 記録は増やさない');
    const deps0 = mkDeps(env, { memAvailableMb: () => null });
    eq((await IM.run(optsOf(env), deps0)).status, 'lowmem', 'メモリが読めなければ取り込まない');
    env.put('note', 'gmp_b.csv', 90); env.put('note', 'gmp_c.csv', 80);
    const mems = [4000, 4000, 1000]; // 最初の確認・1件目の後(OK)・2件目の後(足りない)
    const deps2 = mkDeps(env, { memAvailableMb: () => (mems.length > 1 ? mems.shift() : mems[0]) });
    const r2 = await IM.run(optsOf(env), deps2);
    eq([r2.status, r2.processed, deps2.calls.length], ['lowmem', 2, 2], '途中でメモリ不足: 3件のうち2件で止まり、残りは次回');
    ok(fs.existsSync(path.join(env.inbox, 'note', 'gmp_c.csv')) || fs.existsSync(path.join(env.inbox, 'note', 'gmp_a.csv')), '途中でメモリ不足: 残りは受け取りフォルダに残る');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // 別の取り込みが動いている / 途中で始まった
  {
    const env = mk();
    env.put('note', 'gmp_a.csv', 100); env.put('note', 'gmp_b.csv', 90);
    const deps = mkDeps(env, { importRunning: () => true });
    const r = await IM.run(optsOf(env), deps);
    eq([r.status, deps.calls.length], ['busy', 0], '別の取り込み中: 何もしない');
    ok(!deps.isLocked(), '別の取り込み中: ロックは外して終わる');
    let n = 0;
    const deps2 = mkDeps(env, { importRunning: () => ++n > 1 }); // 最初は動いていない、1件目の後から動いている
    const r2 = await IM.run(optsOf(env), deps2);
    eq([r2.status, deps2.calls.length], ['busy', 1], '途中で別の取り込みが始まったら、残りは次回');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // ロック中
  {
    const env = mk();
    env.put('note', 'gmp_a.csv', 100);
    const deps = mkDeps(env, { lock: () => false });
    const r = await IM.run(optsOf(env), deps);
    eq([r.status, deps.calls.length], ['locked', 0], 'ロック中: 何もしない');
    // 本物のロック(import-send-results と同じ作り)
    const { acquireLock, releaseLock } = require('../cli/import-send-results');
    const lp = path.join(env.root, 'x.lock');
    eq([acquireLock(lp), acquireLock(lp)], [true, false], 'ロックは二重に取れない');
    releaseLock(lp);
    eq(acquireLock(lp), true, 'ロックを外せばまた取れる');
    releaseLock(lp);
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // 待ちなし
  {
    const env = mk();
    fs.mkdirSync(env.inbox, { recursive: true });
    const deps = mkDeps(env);
    const r = await IM.run(optsOf(env), deps);
    eq([r.status, deps.calls.length], ['idle', 0], '待ちなし: 何もしない');
    ok(deps.logs.some((l) => /待ち.*ありません/.test(l)), '待ちなし: ログ');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // --dry-run
  {
    const env = mk();
    env.put('note', 'gmp_a.csv', 100); env.put('stoc', 'gmp_b.csv', 3); env.put('toc', 'gmp_c.csv', 1);
    const deps = mkDeps(env, { importRunning: () => true });
    const r = await IM.run(optsOf(env, { dryRun: true }), deps);
    eq([r.status, deps.calls.length], ['dryrun', 0], 'dry-run: 取り込まない');
    ok(fs.existsSync(path.join(env.inbox, 'note', 'gmp_a.csv')) && !fs.existsSync(path.join(env.inbox, '_done')) && !fs.existsSync(env.logFile) && !fs.existsSync(path.join(env.inbox, '_work')), 'dry-run: 何も動かさない・記録もしない');
    const text = deps.logs.join('\n');
    ok(/note\/gmp_a\.csv/.test(text) && /stoc\/gmp_b\.csv/.test(text) && /メモリ/.test(text) && /動いている/.test(text) && /対象外: 1件/.test(text), 'dry-run: 予定のファイル・メモリ・別の取り込みの状態を表示');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // _done の古い日付の削除
  {
    const env = mk();
    env.put('note', 'gmp_a.csv', 100);
    for (const d of ['20261101', '20261120', '20261121', '20261220']) { fs.mkdirSync(path.join(env.inbox, '_done', d), { recursive: true }); fs.writeFileSync(path.join(env.inbox, '_done', d, 'note__gmp_old.csv'), 'x'); }
    const deps = mkDeps(env);
    await IM.run(optsOf(env, { keepDays: 30 }), deps);
    eq(fs.readdirSync(path.join(env.inbox, '_done')).sort(), ['20261121', '20261220', '20261221'], 'keep-days: 30日より古い日付フォルダだけ消す');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // 同じ名前が _done にあっても上書きしない
  {
    const env = mk();
    const d = IM.doneDirName(NOW);
    fs.mkdirSync(path.join(env.inbox, '_done', d), { recursive: true });
    fs.writeFileSync(path.join(env.inbox, '_done', d, 'note__gmp_a.csv'), 'old');
    env.put('note', 'gmp_a.csv', 100, 'new-content-new-content');
    await IM.run(optsOf(env), mkDeps(env));
    eq(fs.readFileSync(path.join(env.inbox, '_done', d, 'note__gmp_a.csv'), 'utf8'), 'old', '同名: 前のものは上書きしない');
    ok(fs.existsSync(path.join(env.inbox, '_done', d, 'note__gmp_a_2.csv')), '同名: _2 を付ける');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // ZIP: 中のCSVを1つずつ。失敗したらZIPごと _error
  {
    const env = mk();
    env.put('stoc', 'gmp_pack.zip', 100);
    const extract = (zip, dest) => { fs.writeFileSync(path.join(dest, 'gmp_a.csv'), 'aaa'); fs.writeFileSync(path.join(dest, 'gmp_b.csv'), 'bbb'); return { saved: ['gmp_a.csv', 'gmp_b.csv'], skipped: 0 }; };
    const deps = mkDeps(env, { extractZip: extract });
    const r = await IM.run(optsOf(env), deps);
    eq(deps.calls.map((c) => c.pattern), ['gmp_a.csv', 'gmp_b.csv'], 'ZIP: 中のCSVを1つずつ取り込む');
    ok(deps.calls.every((c) => c.files.length === 1), 'ZIP: 1回に1ファイル');
    eq([r.processed, readLog(env).map((x) => x.file)], [1, ['gmp_pack.zip/gmp_a.csv', 'gmp_pack.zip/gmp_b.csv']], 'ZIP: 記録は中のCSVごと');
    ok(fs.existsSync(path.join(env.inbox, '_done', IM.doneDirName(NOW), 'stoc__gmp_pack.zip')), 'ZIP: 成功したらZIPを _done へ');
    // 2つ目で失敗
    env.put('stoc', 'gmp_pack2.zip', 100);
    const deps2 = mkDeps(env, { extractZip: extract, runImport: async ({ pattern }) => (pattern === 'gmp_b.csv' ? { code: 1, lines: ['x'] } : { code: 0, lines: goodLines(100) }) });
    const r2 = await IM.run(optsOf(env), deps2);
    eq(r2.failed, 1, 'ZIP: 途中で失敗 → 失敗');
    ok(fs.existsSync(path.join(env.inbox, '_error', 'stoc__gmp_pack2.zip')), 'ZIP: 失敗したらZIPごと _error へ');
    // 展開できないZIP
    env.put('stoc', 'gmp_broken.zip', 100);
    const deps3 = mkDeps(env, { extractZip: () => { throw new Error('ZIPファイルを開けませんでした'); } });
    const r3 = await IM.run(optsOf(env), deps3);
    eq([r3.failed, deps3.calls.length], [1, 0], 'ZIP: 展開できなければ取り込まず失敗');
    ok(fs.existsSync(path.join(env.inbox, '_error', 'stoc__gmp_broken.zip')), 'ZIP: 壊れたZIPは _error へ');
    fs.rmSync(env.root, { recursive: true, force: true });
  }
  // 本物の安全なZIP展開処理を使えること(adm-zip)
  {
    const { extractZip } = require('../src/adminWarehouse');
    const AdmZip = require('adm-zip');
    const env = mk();
    const z = new AdmZip(); z.addFile('sub/gmp_大阪府_1.csv', Buffer.from('屋号\nあ\n')); z.addFile('readme.txt', Buffer.from('x'));
    fs.mkdirSync(env.inbox, { recursive: true });
    z.writeZip(path.join(env.inbox, 'z.zip'));
    const dest = path.join(env.root, 'dest'); fs.mkdirSync(dest);
    const r = extractZip(path.join(env.inbox, 'z.zip'), dest);
    eq([r.saved, r.skipped], [['gmp_大阪府_1.csv'], 1], 'ZIP展開: gmp_*.csv だけ取り出す(adminWarehouse.extractZip を流用)');
    fs.rmSync(env.root, { recursive: true, force: true });
  }

  // ---- 記録の読み書き ----
  {
    const env = mk();
    fs.mkdirSync(env.root, { recursive: true });
    eq(IM.readLogTail(env.logFile, 50), [], '記録: ファイルがなければ空');
    for (let i = 0; i < 70; i++) IM.appendLog(env.logFile, { startedAt: NOW.toISOString(), pc: 'note', file: `gmp_osaka_${i}.csv`, ok: true, rows: i });
    fs.appendFileSync(env.logFile, '壊れた行\n');
    const t = IM.readLogTail(env.logFile, 50);
    eq([t.length, t[0].file, t[49].file], [50, 'gmp_osaka_69.csv', 'gmp_osaka_20.csv'], '記録: 直近50件・新しい順・壊れた行は飛ばす');
    const v = IM.viewRecord({ startedAt: NOW.toISOString(), pc: 'note', file: 'gmp_osaka_1.csv', ok: true, rows: '12', cid: 'x', errors: 0 });
    eq([v.prefecture, v.rows, v.cid, v.ok], ['大阪府', 12, 0, true], '記録の表示用: 県・数字は整える');
    fs.rmSync(env.root, { recursive: true, force: true });
  }

  console.log(`inbox: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
