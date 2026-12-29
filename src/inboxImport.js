'use strict';

/**
 * 自動取り込み(cli/inbox-import.js)の中身。
 *   PC(自宅・会社・TOC回線)から送られてきた gmp_*.csv と、食べログ・HPB の CSV / TSV を、1ファイルずつ・メモリに余裕があるときだけ取り込む。
 *   取り込み方はファイル名で決める(gmp_ → cli/warehouse-import.js、tabelog_ / tb_csv_ / hpb_ / 美容サロン一覧_ → cli/source-import.js)。
 *   受け取りフォルダ: <inbox>/<PC名>/(tabelog・hpb という名前のフォルダでもよい)。取り込めたら <inbox>/_done/<YYYYMMDD>/<PC名>__<名前>、失敗したら <inbox>/_error/<PC名>__<名前> へ移す。
 *
 *   この中は「選び方・名前・判定」の純粋な関数と、道具(子プロセス・メモリ・時計・ロック)を差し込める run() だけ。
 *   管理画面(src/adminWarehouse.js)も、記録・待ちファイル・やり直しの関数をここから使う。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PREFECTURES } = require('./regions');
const { EXIT_TEMPFAIL } = require('./dbRetry');

const DEFAULT_INBOX = '/var/data/gmp-in/inbox'; // /var/data/gmp-in は gmpup(SFTP専用)の閉じ込め先。PCからは /inbox/<PC名>/ に見える
const DEFAULT_LOG = path.join(__dirname, '..', 'data', 'inbox_import_log.jsonl');
const MIN_AGE_MS = 2 * 60 * 1000; // 最終更新から2分以内のファイルは、送信の途中かもしれないので触らない
const DEFAULTS = { minFreeMb: 1500, maxFiles: 5, keepDays: 30 };
const PC_NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/; // PC名のフォルダ(note / stoc / toc など)
const MAX_RETRIES = 3; // データベースに接続できないときの自動のやり直し(同じファイルにつき)。超えたら _error
const SPECIAL_DIRS = new Set(['_done', '_error', '_work']);
// 受け取る名前: gmp_ の .csv / .zip、食べログ(tabelog_ と収集ツールの tb_csv_)・HPB(hpb_ と収集ツールの 美容サロン一覧_)の .csv / .tsv。ドット始まり(.tmp_ で送信中)・区切り文字・ワイルドカード・制御文字・".." は不可
const BODY = '[^\\/\\\\*?\\u0000-\\u001f\\u007f]+';
const TARGETS = [
  ['gbp', new RegExp(`^gmp_${BODY}\\.(csv|zip)$`, 'i')],
  ['tabelog', new RegExp(`^(tabelog|tb_csv)_${BODY}\\.(csv|tsv)$`, 'i')],
  ['hpb', new RegExp(`^(hpb|美容サロン一覧)_${BODY}\\.(csv|tsv)$`, 'i')],
];
const KIND_LABELS = { gbp: 'GBP', tabelog: '食べログ', hpb: 'HPB' };
const MAX_NAME = 150;

// PC側スクリプト(tools/pc/gmp-upload.ps1)は、日本語のファイル名を ASCII にして送る(例: gmp_大阪府_日時.csv → gmp_osaka_日時.csv)。
// 画面で県名を出すために、ローマ字 → 県名の対応をここに持つ(PC側の表と同じ並び=regions.js の PREFECTURES と同じ順)。
const ROMAJI = ['hokkaido', 'aomori', 'iwate', 'miyagi', 'akita', 'yamagata', 'fukushima', 'ibaraki', 'tochigi', 'gunma', 'saitama', 'chiba', 'tokyo', 'kanagawa',
  'niigata', 'toyama', 'ishikawa', 'fukui', 'yamanashi', 'nagano', 'gifu', 'shizuoka', 'aichi', 'mie', 'shiga', 'kyoto', 'osaka', 'hyogo', 'nara', 'wakayama',
  'tottori', 'shimane', 'okayama', 'hiroshima', 'yamaguchi', 'tokushima', 'kagawa', 'ehime', 'kochi', 'fukuoka', 'saga', 'nagasaki', 'kumamoto', 'oita', 'miyazaki', 'kagoshima', 'okinawa'];
const ROMAJI_TO_PREF = new Map(ROMAJI.map((r, i) => [r, PREFECTURES[i]]));

/** ファイル名から県名を読む(gmp_ / tabelog_ / hpb_ の後の <県名か ローマ字>_…)。分からなければ '' */
function prefectureFromName(name) {
  const m = /^(?:gmp|tabelog|hpb)_([^_]+)_/i.exec(String(name || '').normalize('NFC'));
  if (!m) return '';
  const k = m[1];
  if (PREFECTURES.includes(k)) return k;
  return ROMAJI_TO_PREF.get(k.toLowerCase()) || '';
}

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;

/** ファイル名から取り込み方を決める: 'gbp' | 'tabelog' | 'hpb'。受け取らない名前(ドット始まり・怪しい文字・長すぎる名前を含む)は null */
function kindOfName(name) {
  const n = String(name || '');
  if (!n || n.length > MAX_NAME || n.startsWith('.') || n.includes('..')) return null;
  const hit = TARGETS.find(([, rx]) => rx.test(n));
  return hit ? hit[0] : null;
}
/** 受け取る名前か */
function isTargetName(name) { return kindOfName(name) !== null; }
function isPcName(name) { return PC_NAME.test(String(name || '')) && !SPECIAL_DIRS.has(name); }

/**
 * 取り込む候補を選ぶ(純粋)。entries: [{ pc, name, size, mtimeMs }]
 *   外すもの: PC名が不正・ドット始まり・パターン外・最終更新から minAgeMs 以内・サイズ0。 並び: 古い順(同じなら PC名・名前)。
 */
function selectCandidates(entries, { now, minAgeMs = MIN_AGE_MS } = {}) {
  const t = Number(now);
  return (entries || [])
    .filter((e) => e && isPcName(e.pc) && isTargetName(e.name) && Number(e.size) > 0 && t - Number(e.mtimeMs) > minAgeMs)
    .slice()
    .sort((a, b) => a.mtimeMs - b.mtimeMs || (a.pc < b.pc ? -1 : a.pc > b.pc ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** 今回の分だけに絞る(古い順に maxFiles 件) */
function pickBatch(candidates, maxFiles) {
  const n = Number.isInteger(maxFiles) && maxFiles >= 0 ? maxFiles : DEFAULTS.maxFiles;
  return candidates.slice(0, n);
}

/** /proc/meminfo の文字列から MemAvailable(MB)。読めなければ null */
function parseMemAvailableMb(text) {
  const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(String(text || ''));
  return m ? Math.floor(Number(m[1]) / 1024) : null;
}
/** メモリが足りているか。読めない(null)ときは安全側で「足りない」 */
function memoryOk(availMb, minFreeMb) { return availMb !== null && availMb !== undefined && availMb >= minFreeMb; }

/** warehouse-import / source-import の出力から、最後の「取り込み結果JSON: {...}」を読む。なければ・壊れていれば null */
function parseResultLine(lines) {
  const arr = Array.isArray(lines) ? lines : [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = /取り込み結果JSON: (\{.*\})\s*$/.exec(String(arr[i]));
    if (!m) continue;
    try {
      const o = JSON.parse(m[1]);
      const n = (k) => (Number.isFinite(Number(o[k])) ? Number(o[k]) : 0);
      return { files: n('files'), rows: n('rows'), cid: n('cid'), phone: n('phone'), exact: n('exact'), held: n('held'), inserted: n('inserted'), updated: n('updated'), duplicates: n('duplicates'), skipped: n('skipped'), errors: n('errors'), dryRun: !!o.dryRun, message: String(o.message || '').slice(0, 200), warning: String(o.warning || '').slice(0, 200) };
    } catch { return null; }
  }
  return null;
}

/** 記録・ログ・画面に出す文から、パスワードや接続文字列の認証部分を伏せる */
function maskSecrets(text, env = process.env) {
  let t = String(text === undefined || text === null ? '' : text)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s\/]+@/gi, '$1***@')
    .replace(/((?:password|passwd|pwd|pass|secret|token|api[_-]?key)["']?\s*[=:]\s*)(?!YES\b|NO\b)("[^"]*"|'[^']*'|[^\s,;)]+)/gi, '$1***');
  for (const k of ['WH_DB_PASS', 'DB_PASS']) if (env[k] && env[k].length >= 4) t = t.split(env[k]).join('***');
  return t;
}

/** 出力の中の最後の「エラー…」の行(秘密を伏せて、長さを切る)。なければ '' */
function errorLineOf(lines) {
  const arr = Array.isArray(lines) ? lines : [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const s = String(arr[i]).trim();
    if (/^エラー(?=[\s:：])/.test(s)) return maskSecrets(s).slice(0, 150);
  }
  return '';
}

/**
 * 取り込みの出力と終了コードから、成功か失敗かを決める(純粋)。
 * warehouse-import は、1ファイルの読み込みに失敗しても終了コード0で終わる(結果JSONの errors に数える)ので、
 * 「終了コード0 かつ 結果JSONがある かつ errors が0 かつ 読込が1行以上」のときだけ成功にする。
 */
function judgeResult({ code, lines }) {
  const r = parseResultLine(lines);
  const line = errorLineOf(lines);
  const ng = (reason) => ({ ok: false, reason: maskSecrets(line ? `${reason}(${line})` : reason), result: r });
  if (code === EXIT_TEMPFAIL) return { ...ng('データベースに接続できませんでした'), transient: true };
  if (code !== 0) return ng(`終了コード ${code === null ? '(強制終了)' : code}`);
  if (!r) return ng('取り込み結果が出力されませんでした');
  if (r.errors > 0) return ng(`取り込みでエラー ${r.errors}件${r.message ? ': ' + r.message : ''}`);
  if (r.rows < 1) return ng('読み込めた行が0件でした');
  return { ok: true, reason: '', result: r };
}

/** _done / _error に置くときの名前 */
function movedName(pc, name) { return `${pc}__${name}`; }
function doneDirName(date) { return ymd(date); }
/** _error の名前を PC名 と元の名前に分ける。不正なら null(「もう一度取り込む」の入口の検証にも使う) */
function splitErrorName(n) {
  const s = String(n || '');
  if (!s || s.length > MAX_NAME + 40 || s.startsWith('.') || /[\/\\\u0000-\u001f\u007f]/.test(s) || s.includes('..')) return null;
  const i = s.indexOf('__');
  if (i < 1) return null;
  const pc = s.slice(0, i), name = s.slice(i + 2);
  if (!isPcName(pc) || !isTargetName(name)) return null;
  return { pc, name };
}

/** _done の日付フォルダのうち、keepDays 日より古いもの(純粋)。今日を0日目として、keepDays 日前より前の日付を消す */
function expiredDoneDirs(dirNames, now, keepDays) {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - keepDays);
  const limit = ymd(d);
  return dirNames.filter((n) => /^\d{8}$/.test(n) && n < limit);
}

/** 同じ名前があれば _2, _3 を付けて重ならない名前にする */
function freeName(dir, name) {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 2; i < 100000; i++) {
    const c = `${base}_${i}${ext}`;
    if (!fs.existsSync(path.join(dir, c))) return c;
  }
  throw new Error('名前を決められません: ' + name);
}

// ---------- フォルダの読み取り(管理画面とCLIで共通) ----------

/** inbox/<PC名>/ の中の受け取り対象を全部読む(新しさ・パターンの判定はしない) */
function scanInbox(inboxDir) {
  const out = [];
  let pcs = [];
  try { pcs = fs.readdirSync(inboxDir, { withFileTypes: true }); } catch { return out; }
  for (const p of pcs) {
    if (!p.isDirectory() || !isPcName(p.name)) continue;
    let files = [];
    try { files = fs.readdirSync(path.join(inboxDir, p.name), { withFileTypes: true }); } catch { continue; }
    for (const f of files) {
      if (!f.isFile() || !isTargetName(f.name)) continue;
      try {
        const st = fs.statSync(path.join(inboxDir, p.name, f.name));
        out.push({ pc: p.name, name: f.name, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* 消えたファイルは無視 */ }
    }
  }
  return out;
}

/** _error にあるファイル [{ pc, name, size, mtimeMs, errName }](新しい順) */
function listErrorFiles(inboxDir) {
  const dir = path.join(inboxDir, '_error');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    const s = splitErrorName(n);
    if (!s) continue;
    try { const st = fs.statSync(path.join(dir, n)); if (st.isFile()) out.push({ ...s, errName: n, size: st.size, mtimeMs: st.mtimeMs }); } catch { /* 無視 */ }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 「もう一度取り込む」: _error/<PC名>__<名前> を inbox/<PC名>/<名前> に戻すだけ。
 * errName は検証してから使う(/ や .. を含む名前・形の違う名前は拒否)。戻り: { ok, message, pc?, name? }
 */
function requeueError(inboxDir, errName) {
  const s = splitErrorName(errName);
  if (!s) return { ok: false, message: 'ファイル名が正しくありません。' };
  const from = path.join(inboxDir, '_error', errName);
  const pcDir = path.join(inboxDir, s.pc);
  const real = path.resolve(from);
  if (path.dirname(real) !== path.resolve(inboxDir, '_error')) return { ok: false, message: 'ファイル名が正しくありません。' };
  let st;
  try { st = fs.lstatSync(from); } catch { return { ok: false, message: 'そのファイルは見つかりませんでした(すでに戻したかもしれません)。' }; }
  if (!st.isFile()) return { ok: false, message: 'そのファイルは戻せません。' };
  try { fs.mkdirSync(pcDir, { recursive: true }); } catch (e) { return { ok: false, message: '戻し先のフォルダを作れませんでした。' }; }
  const dest = freeName(pcDir, s.name);
  try { fs.renameSync(from, path.join(pcDir, dest)); } catch (e) { return { ok: false, message: '戻せませんでした: ' + e.message }; }
  return { ok: true, message: `${s.pc} の受け取りフォルダへ戻しました。次の自動取り込み(15分ごと)で取り込みます。`, pc: s.pc, name: dest };
}

// ---------- 自動のやり直しの回数 ----------
// _work(root だけが見られる)に1ファイル1つ。別名に書いてから rename するので、途中で落ちても壊れた内容は残らない。
// 同じ名前でも大きさ・更新時刻が違えば(送り直されたファイル)、0回から数え直す
const retryFile = (inbox, pc, name) => path.join(inbox, '_work', `retry_${crypto.createHash('sha1').update(movedName(pc, name)).digest('hex')}.json`);
function retryCount(inbox, e) {
  try {
    const o = JSON.parse(fs.readFileSync(retryFile(inbox, e.pc, e.name), 'utf8'));
    return o.size === e.size && o.mtimeMs === e.mtimeMs && Number.isInteger(o.count) ? o.count : 0;
  } catch { return 0; }
}
function saveRetryCount(inbox, e, count) {
  const file = retryFile(inbox, e.pc, e.name);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file + '.tmp', JSON.stringify({ size: e.size, mtimeMs: e.mtimeMs, count }), 'utf8');
  fs.renameSync(file + '.tmp', file);
}
function clearRetryCount(inbox, e) { try { fs.unlinkSync(retryFile(inbox, e.pc, e.name)); } catch { /* なくてよい */ } }

/** 記録(JSON Lines)の最後の n 件(新しい順)。壊れた行は飛ばす。大きなファイルは後ろの部分だけ読む */
function readLogTail(file, n = 50) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (size > len) text = text.slice(text.indexOf('\n') + 1); // 途中から読んだので最初の欠けた行は捨てる
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { const o = JSON.parse(line); if (o && typeof o === 'object') out.push(o); } catch { /* 壊れた行 */ }
    }
    return out.slice(-n).reverse();
  } catch { return []; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 無視 */ } }
}

function appendLog(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
}

/** 管理画面に出す形にそろえる(JSONの値は信用せず、文字・数に直す) */
function viewRecord(o) {
  const s = (v, max = 200) => String(v === undefined || v === null ? '' : v).slice(0, max);
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const kind = Object.prototype.hasOwnProperty.call(KIND_LABELS, o.kind) ? o.kind : kindOfName(String(o.file || '').split('/')[0]) || 'gbp'; // 種類のない古い記録は GBP
  // 理由にエラーの行がない古い記録は、出力の末尾から拾う
  let reason = s(o.reason, 300);
  const line = o.ok === true ? '' : errorLineOf(o.errorTail);
  if (line && !reason.includes('エラー:')) reason = `${reason}(${line})`;
  return {
    warning: s(o.warning), retryLater: o.retryLater === true,
    kind, kindLabel: KIND_LABELS[kind], updated: n(o.updated), duplicates: n(o.duplicates), skipped: n(o.skipped),
    at: s(o.startedAt, 40), pc: s(o.pc, 40), file: s(o.file), prefecture: prefectureFromName(String(o.file || '').split('/').pop()),
    rows: n(o.rows), cid: n(o.cid), inserted: n(o.inserted), errors: n(o.errors), ok: o.ok === true, dryRun: o.dryRun === true, reason: maskSecrets(reason).slice(0, 300),
    seconds: n(o.seconds),
  };
}

// ---------- 取り込みの実行 ----------

/**
 * 1回分の実行。道具は deps で差し替えられる(テストでは偽物を入れる)。
 *   opts: { inboxDir, minFreeMb, maxFiles, keepDays, dryRun, logFile }
 *   deps: { now(): Date, memAvailableMb(): number|null, importRunning(): boolean, runImport({root, pattern}): Promise<{code, lines}>,
 *           lock(): boolean, unlock(), log(msg), extractZip(zipPath, destDir): {saved:[names]} }
 * 戻り: { status: 'locked'|'busy'|'lowmem'|'idle'|'dbdown'|'done', processed, failed, retried, remaining }
 */
async function run(opts, deps) {
  const o = { ...DEFAULTS, dryRun: false, ...opts };
  const log = deps.log || (() => {});
  const inbox = o.inboxDir;
  const now = () => deps.now();
  const result = { status: 'idle', processed: 0, failed: 0, retried: 0, remaining: 0 };

  const mem = deps.memAvailableMb();
  const candidates = selectCandidates(scanInbox(inbox), { now: now().getTime() });
  const plan = pickBatch(candidates, o.maxFiles);
  result.remaining = candidates.length;

  if (o.dryRun) {
    log(`[試し] 受け取りフォルダ: ${inbox}`);
    log(`[試し] メモリ: 使える分 ${mem === null ? '不明' : mem + 'MB'} / 必要 ${o.minFreeMb}MB → ${memoryOk(mem, o.minFreeMb) ? '取り込める' : '足りないので取り込まない'}`);
    log(`[試し] 別の取り込み(管理画面・warehouse-import): ${deps.importRunning() ? '動いている → 今回は何もしない' : '動いていない'}`);
    log(`[試し] 取り込み待ち ${candidates.length}件 / 今回の対象 ${plan.length}件(最大${o.maxFiles}件、古い順)`);
    for (const e of plan) log(`[試し]   ${e.pc}/${e.name} (${Math.round(e.size / 1024)}KB)`);
    const waiting = scanInbox(inbox).length - candidates.length;
    if (waiting > 0) log(`[試し] 届いたばかり(2分以内)などで今回は対象外: ${waiting}件`);
    return { ...result, status: 'dryrun' };
  }

  if (!candidates.length) { log('取り込み待ちのファイルはありません。'); return result; }
  if (!deps.lock()) { log('前回の自動取り込みがまだ動いています(ロック中)。何もせず終わります。'); return { ...result, status: 'locked' }; }
  try {
    if (deps.importRunning()) { log('管理画面のアップロード取り込み、または別の取り込み(cli/warehouse-import.js)が動いています。重ならないよう、今回は何もしません。'); return { ...result, status: 'busy' }; }
    if (!memoryOk(mem, o.minFreeMb)) {
      log(`メモリの空きが足りません(使える分 ${mem === null ? '不明' : mem + 'MB'} / 必要 ${o.minFreeMb}MB)。取り込みを見送ります(待ち ${candidates.length}件。次回また確かめます)。`);
      return { ...result, status: 'lowmem' };
    }
    log(`取り込み待ち ${candidates.length}件のうち、古い順に最大${o.maxFiles}件を1ファイルずつ取り込みます。`);
    const doneRoot = path.join(inbox, '_done', doneDirName(now()));
    const errRoot = path.join(inbox, '_error');
    for (let i = 0; i < plan.length; i++) {
      const e = plan[i];
      if (i > 0) {
        if (deps.importRunning()) { log('別の取り込みが始まったので、残りは次回に回します。'); result.status = 'busy'; break; }
        const m = deps.memAvailableMb();
        if (!memoryOk(m, o.minFreeMb)) { log(`メモリの空きが足りなくなりました(使える分 ${m === null ? '不明' : m + 'MB'} / 必要 ${o.minFreeMb}MB)。残りは次回に回します。`); result.status = 'lowmem'; break; }
      }
      const src = path.join(inbox, e.pc, e.name);
      const startedAt = now();
      log(`[${i + 1}/${plan.length}] ${e.pc}/${e.name} (${Math.round(e.size / 1024)}KB) を取り込みます…`);
      const kind = kindOfName(e.name);
      const out = await importOne(src, e, o, deps, log);
      const endedAt = now();
      const seconds = Math.round((endedAt.getTime() - startedAt.getTime()) / 1000);
      // データベースに接続できなかったときは、受け取りフォルダに残して次の回にやり直す(MAX_RETRIES 回まで)
      let retryNo = 0;
      if (!out.ok && out.transient) {
        const n = retryCount(inbox, e) + 1;
        if (n <= MAX_RETRIES) {
          try { saveRetryCount(inbox, e, n); retryNo = n; } catch (err) { log('警告: やり直しの回数を記録できないため、_error へ移します: ' + err.message); }
        } else {
          out.reason = `やり直し${MAX_RETRIES}回でも取り込めませんでした: ${out.reason}`;
          for (const item of out.items) if (!item.ok) item.reason = out.reason;
        }
      }
      for (const item of out.items) {
        try {
          appendLog(o.logFile, {
            startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), seconds, pc: e.pc, kind, file: item.label, ok: item.ok, exitCode: item.code,
            rows: item.result ? item.result.rows : 0, cid: item.result ? item.result.cid : 0, phone: item.result ? item.result.phone : 0,
            inserted: item.result ? item.result.inserted : 0, updated: item.result ? item.result.updated : 0,
            skipped: item.result ? item.result.skipped : 0, duplicates: item.result ? item.result.duplicates : 0, errors: item.result ? item.result.errors : 0, held: item.result ? item.result.held : 0,
            reason: item.reason, errorTail: item.ok ? [] : item.tail,
            warning: item.result && item.ok ? item.result.warning : '', retryLater: retryNo > 0 && !item.ok,
          });
        } catch (err) { log('警告: 記録を書けませんでした: ' + err.message); }
      }
      if (retryNo) {
        log(`  → 取り込み失敗: ${out.reason}。受け取りフォルダに残し、次の回にやり直します(${retryNo}/${MAX_RETRIES}回目の予定)。残りのファイルも次の回にします。`);
        result.retried++;
        result.status = 'dbdown';
        break;
      }
      try {
        const destDir = out.ok ? doneRoot : errRoot;
        fs.mkdirSync(destDir, { recursive: true });
        const dest = path.join(destDir, freeName(destDir, movedName(e.pc, e.name)));
        fs.renameSync(src, dest);
        clearRetryCount(inbox, e);
        const warning = out.ok ? [...new Set(out.items.map((x) => x.result && x.result.warning).filter(Boolean))].join(' / ') : '';
        log(`  → ${out.ok ? '取り込み完了。' + (warning ? '注意: ' + warning + '。' : '') : '取り込み失敗: ' + out.reason + '。'}${path.relative(inbox, dest)} へ移しました(${seconds}秒)。`);
      } catch (err) {
        // 移せなかったときは、次回また同じファイルを取り込んでしまうので、ここで止める
        log(`エラー: ${e.name} を移せませんでした(${err.message})。二重に取り込まないよう、今回はここで止めます。`);
        result.failed++;
        result.status = 'done';
        return result;
      }
      if (out.ok) result.processed++; else result.failed++;
      result.status = 'done';
      if (out.transient) { log('データベースに接続できないため、残りのファイルは次の回にします。'); result.status = 'dbdown'; break; }
    }
    cleanDone(inbox, now(), o.keepDays, log);
    return { ...result, status: result.status === 'idle' ? 'done' : result.status, remaining: Math.max(0, candidates.length - result.processed - result.failed) };
  } finally {
    deps.unlock();
  }
}

/** 1つの受け取りファイル(csv か zip)を取り込む。zip は安全に展開して、中のCSVを1つずつ。戻り: { ok, reason, items:[{label, ok, code, result, reason, tail}] } */
async function importOne(src, e, o, deps, log) {
  const workBase = path.join(o.inboxDir, '_work');
  fs.mkdirSync(workBase, { recursive: true, mode: 0o700 }); // gmpup(閉じ込め先から見える)に作業中の中身を見せない
  const work = fs.mkdtempSync(path.join(workBase, 'w-'));
  try {
    let csvs = [];
    if (/\.zip$/i.test(e.name)) {
      const zdir = path.join(work, 'zip');
      fs.mkdirSync(zdir);
      try {
        const r = deps.extractZip(src, zdir);
        csvs = r.saved.map((n) => ({ label: `${e.name}/${n}`, file: path.join(zdir, n), name: n }));
      } catch (err) {
        return { ok: false, reason: 'ZIPを展開できませんでした: ' + err.message, items: [{ label: e.name, ok: false, code: null, result: null, reason: 'ZIPを展開できませんでした: ' + err.message, tail: [String(err.message)] }] };
      }
      if (!csvs.length) return { ok: false, reason: 'ZIPの中に gmp_*.csv がありません', items: [{ label: e.name, ok: false, code: null, result: null, reason: 'ZIPの中に gmp_*.csv がありません', tail: [] }] };
    } else {
      csvs = [{ label: e.name, file: src, name: e.name }];
    }
    const items = [];
    for (let k = 0; k < csvs.length; k++) {
      const c = csvs[k];
      if (k > 0) {
        // ZIPの中のCSVも1つずつ。続ける前にメモリを見る
        const m = deps.memAvailableMb();
        if (!memoryOk(m, o.minFreeMb)) {
          items.push({ label: c.label, ok: false, code: null, result: null, reason: 'メモリ不足で見送り(ZIPの途中)', tail: [] });
          log('  ZIPの途中でメモリの空きが足りなくなりました。このZIPは失敗として _error へ移します(管理画面から戻せます)。');
          return { ok: false, reason: 'ZIPの途中でメモリ不足', items };
        }
      }
      // そのファイルだけを入れた一時フォルダを作って、既存の取り込みに渡す(元のファイルは動かさない)
      const root = path.join(work, 'r' + k);
      fs.mkdirSync(root);
      const link = path.join(root, c.name);
      try { fs.symlinkSync(c.file, link); } catch { fs.copyFileSync(c.file, link); }
      const kind = kindOfName(c.name) || 'gbp';
      const r = await deps.runImport({ root, pattern: c.name, kind });
      const j = judgeResult(r);
      items.push({ label: c.label, ok: j.ok, code: r.code, result: j.result, reason: j.reason, tail: (r.lines || []).slice(-8).map((x) => maskSecrets(x).slice(0, 300)) });
      if (!j.ok) return { ok: false, reason: j.reason, transient: !!j.transient, items };
      log(kind === 'gbp'
        ? `  ${c.label}: 読込${j.result.rows} CIDで一致${j.result.cid} 新規${j.result.inserted} エラー${j.result.errors}`
        : `  ${c.label}: ${KIND_LABELS[kind]} 読込${j.result.rows} 新規${j.result.inserted} 更新${j.result.updated} 重複${j.result.duplicates} スキップ${j.result.skipped}`);
    }
    return { ok: true, reason: '', items };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** _done の古い日付フォルダを消す */
function cleanDone(inbox, now, keepDays, log) {
  const dir = path.join(inbox, '_done');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of expiredDoneDirs(names, now, keepDays)) {
    try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); log(`古い取り込み済みを削除しました: _done/${n}(${keepDays}日より前)`); } catch (e) { log('警告: 削除できませんでした: ' + n + ' ' + e.message); }
  }
}

module.exports = {
  DEFAULT_INBOX, DEFAULT_LOG, MIN_AGE_MS, DEFAULTS, ROMAJI, prefectureFromName, kindOfName, KIND_LABELS, isTargetName, isPcName, selectCandidates, pickBatch,
  MAX_RETRIES, maskSecrets, errorLineOf, parseMemAvailableMb, memoryOk, parseResultLine, judgeResult, movedName, doneDirName, splitErrorName, expiredDoneDirs, freeName,
  scanInbox, listErrorFiles, requeueError, readLogTail, appendLog, viewRecord, run, importOne, cleanDone,
};
