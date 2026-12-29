'use strict';
/**
 * PCから届いた gmp_*.csv と食べログ・HPB の CSV / TSV を、倉庫へ自動で取り込む(cron で15分ごと。ops/cron.d/webdock-inbox-import.template)。
 *   node cli/inbox-import.js [--dry-run] [--min-free-mb 1500] [--max-files 5] [--keep-days 30]
 *
 *   受け取りフォルダ: 環境変数 WAREHOUSE_INBOX_DIR(既定 /var/data/gmp-in/inbox)の下の <PC名>/(note / stoc / toc など)
 *   対象: gmp_*.csv と gmp_*.zip、食べログの tabelog_* / tb_csv_*、HPB の hpb_* / 美容サロン一覧_*(.csv / .tsv。tabelog / hpb は cli/source-import.js で掲載の表へ)。ドットで始まるファイル(送信中の .tmp_)と、最終更新から2分以内のファイルは触らない。
 *   1ファイルずつ、古い順に cli/warehouse-import.js(営業管理とのひも付けも含む既存の取り込み)を子プロセスで実行する。
 *   ひも付けはファイルごとに行われる(既存CLIに「ひも付けだけ後回し」の指定はないため。既存の動作は変えない)。
 *   取り込めたら _done/<YYYYMMDD>/<PC名>__<名前>、失敗したら _error/<PC名>__<名前> へ移す(自動ではやり直さない。管理画面の「もう一度取り込む」で戻す)。
 *   データベースに接続できない・切れたときだけは受け取りフォルダに残し、次の回にやり直す(同じファイルは3回まで。超えたら _error)。
 *   記録: data/inbox_import_log.jsonl(WAREHOUSE_INBOX_LOG で変更可)に1ファイル1行。
 *   やらないとき: MemAvailable が --min-free-mb 未満 / 管理画面の取り込みや別の warehouse-import が動いている / 前回の実行がまだ動いている。
 *   --dry-run: 何も動かさず、取り込む予定のファイルとメモリの状態だけ表示する。
 * 終了コード: 0(取り込めた・待ちなし・見送り・次の回にやり直す)、1(取り込みに失敗したファイルがあった・設定の誤り)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const IM = require('../src/inboxImport');
const { acquireLock, releaseLock, stamp } = require('./import-send-results');

const LOCK_PATH = path.join(os.tmpdir(), 'webdock-inbox-import.lock');
const IMPORT_TIMEOUT_MS = 3 * 3600 * 1000;

function parseArgs(argv) {
  const o = { dryRun: false, minFreeMb: IM.DEFAULTS.minFreeMb, maxFiles: IM.DEFAULTS.maxFiles, keepDays: IM.DEFAULTS.keepDays };
  const intArg = (name, v, min) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) throw new Error(`${name} は${min}以上の整数にしてください`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let m;
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--min-free-mb') o.minFreeMb = intArg(a, argv[++i], 0);
    else if (a === '--max-files') o.maxFiles = intArg(a, argv[++i], 1);
    else if (a === '--keep-days') o.keepDays = intArg(a, argv[++i], 1);
    else if ((m = /^(--min-free-mb|--max-files|--keep-days)=(.*)$/.exec(a))) {
      const key = { '--min-free-mb': 'minFreeMb', '--max-files': 'maxFiles', '--keep-days': 'keepDays' }[m[1]];
      o[key] = intArg(m[1], m[2], m[1] === '--min-free-mb' ? 0 : 1);
    } else throw new Error('不明なオプション: ' + a);
  }
  return o;
}

/** /proc を見て、cli/warehouse-import.js か cli/source-import.js が動いているか(管理画面の取り込みも同じ子プロセスなのでここで分かる)。この実行の自分自身は数えない(自分の子は、1ファイル終わってから次を始める間は動いていない) */
function importRunning(procDir = '/proc', rx = /(^|[\/\\])cli[\/\\](warehouse|source)-import\.js$/) {
  let ents;
  try { ents = fs.readdirSync(procDir); } catch { return false; }
  for (const e of ents) {
    if (!/^\d+$/.test(e) || Number(e) === process.pid) continue;
    try {
      const cmd = fs.readFileSync(path.join(procDir, e, 'cmdline'), 'utf8').split('\0');
      if (cmd.some((x) => rx.test(x))) return true;
    } catch { /* 終わったプロセス・読めないプロセスは無視 */ }
  }
  return false;
}

/** 管理画面から取り込みを始める前の確認用。自動取り込み(inbox-import。ファイルの合間も含む)も数える */
const anyImportRunning = (procDir = '/proc') => importRunning(procDir, /(^|[\/\\])cli[\/\\](inbox|warehouse|source)-import\.js$/);

function memAvailableMb() {
  try { return IM.parseMemAvailableMb(fs.readFileSync('/proc/meminfo', 'utf8')); } catch { return null; }
}

/** 種類ごとの取り込みコマンドの引数(GBP は今までと同じ) */
function importArgs({ root, pattern, kind }) {
  if (kind === 'tabelog' || kind === 'hpb') return [path.join(__dirname, 'source-import.js'), '--source', kind, '--file', path.join(root, pattern)];
  return [path.join(__dirname, 'warehouse-import.js'), '--root', root, '--pattern', pattern];
}

/** 取り込みを子プロセスで実行して、出力の行と終了コードを返す */
function runImport(job) {
  return new Promise((resolve) => {
    const lines = [];
    let rest = '';
    const push = (chunk) => {
      rest += chunk.toString('utf8');
      const parts = rest.split(/\r\n|\n|\r/);
      rest = parts.pop();
      for (const p of parts) if (p !== '') { lines.push(p); if (lines.length > 400) lines.splice(0, 200); }
    };
    let child;
    try {
      child = spawn(process.execPath, importArgs(job), {
        cwd: path.join(__dirname, '..'), env: process.env, stdio: ['ignore', 'pipe', 'pipe'], shell: false,
      });
    } catch (e) { return resolve({ code: null, lines: ['起動できませんでした: ' + e.message] }); }
    const timer = setTimeout(() => { lines.push('時間切れのため強制終了しました'); child.kill('SIGKILL'); }, IMPORT_TIMEOUT_MS);
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, lines: [...lines, '起動できませんでした: ' + e.message] }); });
    child.on('close', (code) => { clearTimeout(timer); if (rest) lines.push(rest); resolve({ code, lines }); });
  });
}

async function main() {
  try { require('dotenv').config(); } catch { /* なくても動く */ }
  const o = parseArgs(process.argv.slice(2));
  const inboxDir = path.resolve(process.env.WAREHOUSE_INBOX_DIR || IM.DEFAULT_INBOX);
  const logFile = path.resolve(process.env.WAREHOUSE_INBOX_LOG || IM.DEFAULT_LOG);
  const log = (m) => console.log(`${stamp()} ${m}`);
  const r = await IM.run({ ...o, inboxDir, logFile }, {
    now: () => new Date(),
    memAvailableMb,
    importRunning: () => importRunning(),
    runImport,
    lock: () => acquireLock(LOCK_PATH),
    unlock: () => releaseLock(LOCK_PATH),
    log,
    extractZip: (zip, dest) => require('../src/adminWarehouse').extractZip(zip, dest),
  });
  if (r.failed) log(`失敗 ${r.failed}件(管理画面の「取り込み」から内容を確かめて、もう一度取り込めます)`);
  return r.failed ? 1 : 0;
}

module.exports = { parseArgs, anyImportRunning, importRunning, memAvailableMb, importArgs, runImport, LOCK_PATH };
if (require.main === module) main().then((c) => process.exit(c)).catch((e) => { console.error('エラー: ' + e.message); process.exit(1); });
