'use strict';

/**
 * 倉庫の管理画面(/admin/warehouse)
 *   取り込み(ファイルを上げる)・取り出し(CSVを作る)・営業管理とつなぐ・状況の確認を、
 *   ブラウザだけでできるようにする。VPSでコマンドを打つ代わりの画面。
 *
 *   使い方: registerAdminWarehouse(app, deps)
 *     deps.jobs       作業実行係(src/adminJobs.js の createJobRunner)
 *     deps.queryStats 倉庫の件数を返す関数(テスト用に差し替え可能)
 *     deps.listPages  専用ページの一覧を返す関数 async ({filter, limit}) => ({rows, counts})(テスト用に差し替え可能。既定は stoc_master.webdock_pages)
 *     deps.uploadDir / deps.exportDir / deps.password / deps.allowIps / deps.secret
 *
 *   WAREHOUSE_ADMIN_PASS が未設定なら、/admin 以下はすべて 404(機能ごと無効)。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const ejs = require('ejs');
const multer = require('multer');
const AdmZip = require('adm-zip');
const { PREFECTURES } = require('./regions');
const WS = require('./warehouseSends');
const { createJobRunner } = require('./adminJobs');
const replaceCand = require('./replaceCandidates');
const inboxImport = require('./inboxImport');
const { anyImportRunning, LOCK_PATH: AUTO_LOCK_PATH } = require('../cli/inbox-import');
const { acquireLock, releaseLock } = require('../cli/import-send-results');
const sourceListings = require('./sourceListings');
const { createStatsRefresher, makeSnapshotStore, validators: statsValidators } = require('./adminStats');

const BASE = '/admin/warehouse';
const COOKIE = 'wh_admin';
const SESSION_MS = 12 * 60 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;
const MAX_UPLOAD_FILES = 200;
const MAX_ZIP_ENTRY_BYTES = 600 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 3 * 1024 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2000;
const MAX_CATEGORY_WORDS = 80; // 業種キーワードの語数の上限。業種グループを全部選ぶと74語になるため80
const IMPORT_PATTERN = 'gmp_*.csv';
const GMP_CSV = /^gmp_.+\.csv$/i;
const EXPORT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}\.csv$/;
// 「診断して文面も作る」のグループ別出力: <exportDir>/b2b_<YYYYMMDD-HHmmss>/ の中の決まった名前のファイルだけ扱う
// 送信リストだけ作る(b2b_)・送れる件数を数える(count_)は、同じ秒でも重ならないよう末尾に -xxxx(16進4桁)が付く
const GROUP_DIR = /^(?:b2b|count)_\d{8}-\d{6}(?:-[0-9a-f]{4})?$/;
// 件数を数えるフォルダ(count_)で渡してよいのは集計の2つだけ(宛先を含む送信用CSVなどは、もし残っていても渡さない)
const COUNT_DIR = /^count_/;
const COUNT_FILE = /^(?:まとめ\.txt|result\.json)$/;
const GROUP_FILE = /^(?:group_[a-z_]+_(?:\d+件(?:_確認用)?\.csv|本文\.txt|本文_短縮\.txt|件名\.txt)|まとめ\.txt)$/;
// 単一本文方式のフォルダ内: send_<STOCバッチコード>.csv / 確認用.csv / 本文.txt / まとめ.txt / result.json (バッチコードは sender_YYYYmmdd_HHMMSS_xxxx か DRYRUN, DRYRUN-2…)
// sender_… は営業管理経由、whd_… は倉庫から直接(src/warehouseSends.js)。要確認_freedial.csv は直接送信のフリーダイヤルのみ一致の店
const SINGLE_FILE = /^(?:send_(?:(?:sender|whd)_\d{8}_\d{6}_[0-9a-f]{4}|DRYRUN(?:-\d{1,2})?)\.csv|確認用\.csv|要確認_freedial\.csv|本文\.txt|まとめ\.txt|result\.json)$/;
const SENDER_CODE = /^(?:(?:sender|whd)_\d{8}_\d{6}_[0-9a-f]{4}|DRYRUN(?:-\d{1,2})?)$/;
const GROUP_TEXT_MAX = 64 * 1024; // 画面に出す本文の上限
const { INDUSTRY_GROUPS, DEFAULT_MAIN_CATEGORY, mergeKeywords } = require('./industryGroups'); // 既定は業種グループ factory と同じ並び
const VIEWS = path.join(__dirname, '..', 'views', 'admin');

// ---- 小さな道具 ----
const pad = (n) => String(n).padStart(2, '0');
/** 環境変数の「分」(1〜1440の整数)。不正なら既定値 */
function envMinutes(v, def) {
  const n = Number(String(v === undefined ? '' : v).trim());
  return Number.isInteger(n) && n >= 1 && n <= 1440 ? n : def;
}
/** 画面用: 「11月12日 14時05分」 */
function fmtAt(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}時${pad(d.getMinutes())}分`;
}
/** 出力フォルダ名: <prefix>_<日時>-<16進4桁>。同じ秒の別の作業・すでにあるフォルダと重ならない(重なったら引き直す) */
const issuedDirNames = new Set(); // この画面のプロセスで渡した名前(フォルダを作る前でも重ならないように)
function uniqueDirName(prefix, now, exportDir) {
  for (let i = 0; ; i++) {
    const name = `${prefix}_${stamp(now)}-${require('crypto').randomBytes(2).toString('hex')}`;
    if (!issuedDirNames.has(name) && !fs.existsSync(path.join(exportDir, name))) { issuedDirNames.add(name); return name; }
  }
}
function stamp(d, sep = '-') { return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${sep}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; }
function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function fmtSize(n) {
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n >= 1024) return Math.ceil(n / 1024) + ' KB';
  return n + ' B';
}
function sha(s) { return crypto.createHash('sha256').update(String(s)).digest(); }
function safeEqual(a, b) { return crypto.timingSafeEqual(sha(a), sha(b)); }
function toList(v) { return v === undefined || v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]; }
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) { try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch { /* 壊れたクッキーは無視 */ } }
  });
  return out;
}
function normIp(ip) { return String(ip || '').trim().replace(/^::ffff:/i, ''); }
const isLoopback = (ip) => ip === '127.0.0.1' || ip === '::1';
/**
 * 接続してきた相手のIP。直接つないできた相手のヘッダ(X-Forwarded-For等)は信用しない。
 * 同じ機械(127.0.0.1)のnginxから来たときだけ、nginxが付けた X-Real-IP(なければ X-Forwarded-For の最後)を使う。
 */
function clientIp(req) {
  const peer = normIp(req.socket && req.socket.remoteAddress);
  if (!isLoopback(peer)) return peer;
  const real = normIp(req.headers['x-real-ip']);
  if (real) return real;
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(normIp).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : peer;
}

// ---- ファイル名・ZIP ----

/** アップロードされたファイル名の検査。使えない名前なら null。日本語はそのまま残す。 */
function sanitizeFileName(raw) {
  const n = String(raw || '').normalize('NFC');
  if (!n || n.length > 150) return null;
  if (/[\/\\\u0000-\u001f\u007f]/.test(n)) return null; // フォルダ区切り・制御文字は不可
  if (n.startsWith('.') || n.includes('..')) return null;
  if (!/\.(csv|zip)$/i.test(n)) return null;
  return n;
}

/** 同じ名前があれば _2, _3 を付けて重ならない名前にする */
function uniqueName(dir, name) {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 2; i < 100000; i++) {
    const cand = `${base}_${i}${ext}`;
    if (!fs.existsSync(path.join(dir, cand))) return cand;
  }
  throw new Error('名前を決められません');
}

class UserError extends Error {
  constructor(message, status) { super(message); this.userSafe = true; this.status = status || 400; }
}

/** ZIPの中の名前が外へ出ようとしていないか(zip-slip)。怪しければ例外 */
function assertSafeEntryName(name) {
  const n = String(name).replace(/\\/g, '/');
  if (n.includes('\u0000') || n.startsWith('/') || /^[A-Za-z]:/.test(n) || n.split('/').includes('..')) {
    throw new UserError('ZIPの中に危険なファイル名が含まれていたため、取り込みを中止しました。');
  }
}

/**
 * ZIPを安全に展開する。取り出すのは gmp_*.csv だけ。フォルダ構造は捨てて destDir 直下に置く
 * (ファイル名は自分で決めるので、ZIPの中身のパスで外へ書き出されることはない)。
 */
function extractZip(zipPath, destDir, limits = {}) {
  const maxEntry = limits.maxEntry || MAX_ZIP_ENTRY_BYTES;
  const maxTotal = limits.maxTotal || MAX_ZIP_TOTAL_BYTES;
  let zip;
  try { zip = new AdmZip(zipPath); } catch { throw new UserError('ZIPファイルを開けませんでした: ' + path.basename(zipPath)); }
  const entries = zip.getEntries();
  if (entries.length > MAX_ZIP_ENTRIES) throw new UserError('ZIPの中のファイル数が多すぎます(' + MAX_ZIP_ENTRIES + '件まで)。');
  // 先に全部の名前を検査してから書き出す
  for (const e of entries) {
    assertSafeEntryName(e.entryName);
    try { assertSafeEntryName(e.rawEntryName ? e.rawEntryName.toString('latin1') : e.entryName); } catch (err) { throw err; }
  }
  const saved = [];
  let total = 0, skipped = 0;
  for (const e of entries) {
    if (e.isDirectory) continue;
    const last = String(e.entryName).replace(/\\/g, '/').split('/').pop().replace(/[\u0000-\u001f\u007f�]/g, '_');
    if (!GMP_CSV.test(last)) { skipped++; continue; }
    const size = e.header.size;
    if (size > maxEntry) throw new UserError(`ZIPの中のファイルが大きすぎます: ${last}`);
    total += size;
    if (total > maxTotal) throw new UserError('ZIPを展開したときの合計サイズが大きすぎます。');
    const data = e.getData();
    if (data.length > maxEntry) throw new UserError(`ZIPの中のファイルが大きすぎます: ${last}`);
    const name = uniqueName(destDir, last);
    fs.writeFileSync(path.join(destDir, name), data, { flag: 'wx' });
    saved.push(name);
  }
  return { saved, skipped };
}

// ---- 取り出し(promote)の引数づくり ----

/** 取り出し画面の主業種: 選んだ業種グループ(industry_group)と追加キーワード(main_category)を合成する。どちらも空なら空文字(呼び出し側で既定値)。 */
function mainCategoryFromBody(body) {
  return mergeKeywords(body.industry_group, body.main_category);
}

/** 取り出し画面のフォーム内容 → warehouse-promote.js に渡す引数の配列。入力が不正なら { error } */
function buildPromoteArgs(body, { mode, exportDir, now }) {
  const prefs = toList(body.pref).filter((p, i, a) => a.indexOf(p) === i);
  if (!prefs.length) return { error: '都道府県を1つ以上選んでください。' };
  if (prefs.some((p) => !PREFECTURES.includes(p))) return { error: '都道府県の指定が正しくありません。' };
  const preset = body.preset === 'b2b' ? 'b2b' : 'meo';
  const size = ['exclude_large', 'small_only', 'none'].includes(body.size) ? body.size : 'none';
  let limit = 5000;
  if (body.limit !== undefined && String(body.limit).trim() !== '') {
    limit = Number(String(body.limit).trim());
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000000) return { error: '上限件数は1以上の整数で入力してください。' };
  }
  const args = ['cli/warehouse-promote.js', '--prefecture', prefs.join(',')];
  if (preset === 'b2b') {
    const raw = mainCategoryFromBody(body) || DEFAULT_MAIN_CATEGORY;
    const cats = raw.split(/[,、，\s]+/).map((x) => x.trim()).filter(Boolean);
    if (!cats.length || cats.length > MAX_CATEGORY_WORDS || cats.some((c) => c.length > 20 || /[\u0000-\u001f]/.test(c))) {
      return { error: '業種キーワードの入力が正しくありません(カンマ区切り・1語20文字まで)。' };
    }
    args.push('--main-category', cats.join(','), '--no-rules');
  } else {
    args.push('--rules', 'MEO用');
  }
  if (body.form_found) args.push('--form-found');
  if (size === 'exclude_large') args.push('--exclude-large');
  else if (size === 'small_only') args.push('--small-only');
  args.push('--limit', String(limit));
  let exportFile = null;
  if (mode === 'report') {
    args.push('--report-only');
  } else {
    exportFile = `${preset === 'b2b' ? 'kojo' : 'meo'}_${stamp(now)}.csv`;
    args.push('--out', path.join(exportDir, exportFile), '--mark');
  }
  return { args, exportFile, preset };
}

/** チェック欄の値(チェックが付いたときだけ送られてくる。同じ名前が複数あれば最後の値) */
function isChecked(v) {
  return ['1', 'on', 'true'].includes(String(Array.isArray(v) ? v[v.length - 1] : v || '').trim().toLowerCase());
}

/**
 * 「診断して文面も作る」: 取り出し画面(工場・建設用)の絞り込みを batch-scan.js(--source warehouse --template b2b)に渡す引数にする。
 * 結果は b2b_scan_<日時>.csv(UTF-8・BOM付き)。倉庫には「出力済み」の印を付けない。
 * 送り方(body.send_mode): 営業管理経由(既定) / direct=倉庫から直接(営業管理に入れない・専用ページ付き。兵庫・岡山・徳島・香川・愛媛・高知は選べない。
 *   body.direct_days = 倉庫の送信履歴で外す日数、既定30)。
 */
function buildB2bScanArgs(body, { exportDir, now }) {
  const prefs = toList(body.pref).filter((p, i, a) => a.indexOf(p) === i);
  if (!prefs.length) return { error: '都道府県を1つ以上選んでください。' };
  if (prefs.some((p) => !PREFECTURES.includes(p))) return { error: '都道府県の指定が正しくありません。' };
  const direct = body.send_mode === 'direct';
  const onlyFailed = isChecked(body.only_failed);
  // 再送用(前に送れなかった店だけ)は倉庫から直接のときだけ。営業管理経由で黙って無視すると全部の店に送ってしまうので、止める
  if (onlyFailed && !direct) return { error: '「前に送れなかった店だけを送る(再送用)」は、送り方が「倉庫から直接」のときだけ使えます。' };
  let days = WS.DEFAULT_MIN_DAYS_WH;
  if (direct) {
    const pe = WS.directPrefectureError(prefs);
    if (pe) return { error: pe };
    if (body.direct_days !== undefined && String(body.direct_days).trim() !== '') {
      days = Number(String(body.direct_days).trim());
      if (!Number.isInteger(days) || days < 0 || days > 3650) return { error: '倉庫の送信履歴で外す日数は0以上3650以下の整数で入力してください。' };
    }
  }
  const size = ['exclude_large', 'small_only', 'none'].includes(body.size) ? body.size : 'none';
  let limit = 5000;
  if (body.limit !== undefined && String(body.limit).trim() !== '') {
    limit = Number(String(body.limit).trim());
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000000) return { error: '上限件数は1以上の整数で入力してください。' };
  }
  const raw = mainCategoryFromBody(body) || DEFAULT_MAIN_CATEGORY;
  const cats = raw.split(/[,、，\s]+/).map((x) => x.trim()).filter(Boolean);
  if (!cats.length || cats.length > MAX_CATEGORY_WORDS || cats.some((c) => c.length > 20 || /[\u0000-\u001f]/.test(c))) {
    return { error: '業種キーワードの入力が正しくありません(カンマ区切り・1語20文字まで)。' };
  }
  const args = ['cli/batch-scan.js', '--source', 'warehouse', '--template', 'b2b', '--prefecture', prefs.join(','), '--main-category', cats.join(',')];
  const withPage = direct || !!body.with_page; // 倉庫から直接は専用ページを必ず付ける
  if (body.form_found) args.push('--form-found');
  if (size === 'exclude_large') args.push('--exclude-large');
  else if (size === 'small_only') args.push('--small-only');
  const exportFile = `b2b_scan_${stamp(now)}.csv`;
  const singleDir = `b2b_${stamp(now)}`;
  args.push('--limit', String(limit), '--concurrency', '5', '--out', path.join(exportDir, exportFile), '--single-out', path.join(exportDir, singleDir));
  if (withPage) args.push('--with-page');
  if (direct) args.push('--direct', '--min-days-since-sent-wh', String(days));
  if (onlyFailed) args.push('--only-failed');
  return { args, exportFile, singleDir, withPage, preset: 'b2b', estimateHours: Math.max(1, Math.round(limit / 2000)), ...(direct ? { direct: true, days } : {}), ...(onlyFailed ? { onlyFailed: true } : {}) };
}

/**
 * 「送信リストだけ作る(診断なし・倉庫から直接)」: 工場・建設用の絞り込みを batch-scan.js(--direct --no-scan)に渡す引数にする。
 * 診断も専用ページも作らず、送信用CSVだけを作る(送ったことは倉庫の送信履歴に記録)。フォームが見つかった店だけが対象(--form-found は常に付く)。
 * 兵庫・岡山・徳島・香川・愛媛・高知は選べない。body.direct_days = 倉庫の送信履歴で外す日数、既定30。
 */
function buildListOnlyArgs(body, { exportDir, now, dryRun = false }) {
  if (body.preset === 'stocsent') return { error: '「送信リストだけ作る」は工場・建設用だけです(送信成功済みの店では使えません)。' };
  const prefs = toList(body.pref).filter((p, i, a) => a.indexOf(p) === i);
  if (!prefs.length) return { error: '都道府県を1つ以上選んでください。' };
  if (prefs.some((p) => !PREFECTURES.includes(p))) return { error: '都道府県の指定が正しくありません。' };
  const pe = WS.directPrefectureError(prefs);
  if (pe) return { error: pe };
  let days = WS.DEFAULT_MIN_DAYS_WH;
  if (body.direct_days !== undefined && String(body.direct_days).trim() !== '') {
    days = Number(String(body.direct_days).trim());
    if (!Number.isInteger(days) || days < 0 || days > 3650) return { error: '倉庫の送信履歴で外す日数は0以上3650以下の整数で入力してください。' };
  }
  const size = ['exclude_large', 'small_only', 'none'].includes(body.size) ? body.size : 'none';
  let limit = 5000;
  if (body.limit !== undefined && String(body.limit).trim() !== '') {
    limit = Number(String(body.limit).trim());
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000000) return { error: '上限件数は1以上の整数で入力してください。' };
  }
  const raw = mainCategoryFromBody(body) || DEFAULT_MAIN_CATEGORY;
  const cats = raw.split(/[,、，\s]+/).map((x) => x.trim()).filter(Boolean);
  if (!cats.length || cats.length > MAX_CATEGORY_WORDS || cats.some((c) => c.length > 20 || /[\u0000-\u001f]/.test(c))) {
    return { error: '業種キーワードの入力が正しくありません(カンマ区切り・1語20文字まで)。' };
  }
  const args = ['cli/batch-scan.js', '--source', 'warehouse', '--template', 'b2b', '--prefecture', prefs.join(','), '--main-category', cats.join(','), '--form-found'];
  if (size === 'exclude_large') args.push('--exclude-large');
  else if (size === 'small_only') args.push('--small-only');
  const singleDir = uniqueDirName(dryRun ? 'count' : 'b2b', now, exportDir);
  args.push('--limit', String(limit), '--single-out', path.join(exportDir, singleDir), '--direct', '--no-scan', '--min-days-since-sent-wh', String(days));
  const onlyFailed = isChecked(body.only_failed); // 再送用: 前に送れなかった店だけ(件数を数えるときも同じ条件で数える)
  if (onlyFailed) args.push('--only-failed');
  if (dryRun) args.push('--dry-run', '--count-only'); // 数えるだけ: 倉庫の送信履歴に何も書かず、送信用CSVも作らない
  // お店発見伝用: [param3] に店IDを入れる(送信リストを作るときだけ。件数を数えるときはCSVを作らないので付けない)
  const param3ShopId = !!body.param_shop_id && !dryRun;
  if (param3ShopId) args.push('--param3-shop-id');
  return { args, singleDir, withPage: false, preset: 'b2b', estimateHours: 1, direct: true, listOnly: true, days, ...(dryRun ? { dryRun: true } : {}), ...(param3ShopId ? { param3ShopId: true } : {}), ...(onlyFailed ? { onlyFailed: true } : {}) };
}

/**
 * 「電話営業リストを作る」: cli/phone-list.js に渡す引数にする。
 * 点数が範囲内のサイトだけ更新日を調べ、直近N日以内に更新があった会社を phone_list_<日時>.csv(UTF-8・BOM付き)に出す。
 * 業種キーワードは空なら絞らない。倉庫には「出力済み」の印を付けない。
 */
function buildPhoneListArgs(body, { exportDir, now }) {
  const prefs = toList(body.pref).filter((p, i, a) => a.indexOf(p) === i);
  if (!prefs.length) return { error: '都道府県を1つ以上選んでください。' };
  if (prefs.some((p) => !PREFECTURES.includes(p))) return { error: '都道府県の指定が正しくありません。' };
  const size = ['exclude_large', 'small_only', 'none'].includes(body.size) ? body.size : 'none';
  const num = (v, def, min, max, label) => {
    if (v === undefined || v === null || String(v).trim() === '') return def;
    const n = Number(String(v).trim());
    if (!Number.isInteger(n) || n < min || n > max) return { error: `${label}は${min}以上${max}以下の整数で入力してください。` };
    return n;
  };
  const minScore = num(body.min_score, 50, 0, 100, '点数の下限');
  if (minScore.error) return minScore;
  const maxScore = num(body.max_score, 70, 0, 100, '点数の上限');
  if (maxScore.error) return maxScore;
  if (minScore > maxScore) return { error: '点数の下限は上限以下にしてください。' };
  const days = num(body.days, 7, 1, 365, '更新日数');
  if (days.error) return days;
  const limit = num(body.limit, 3000, 1, 1000000, '上限件数');
  if (limit.error) return limit;
  const args = ['cli/phone-list.js', '--prefecture', prefs.join(',')];
  const raw = String(body.main_category || '').trim();
  if (raw) {
    const cats = raw.split(/[,、，\s]+/).map((x) => x.trim()).filter(Boolean);
    if (!cats.length || cats.length > MAX_CATEGORY_WORDS || cats.some((c) => c.length > 20 || /[\u0000-\u001f]/.test(c))) {
      return { error: '業種キーワードの入力が正しくありません(カンマ区切り・1語20文字まで)。' };
    }
    args.push('--main-category', cats.join(','));
  }
  if (size === 'exclude_large') args.push('--exclude-large');
  else if (size === 'small_only') args.push('--small-only');
  const exportFile = `phone_list_${stamp(now)}.csv`;
  // チェックボックス「Googleマップ(GBP)の更新も調べる」。チェックが付いたときだけ送られてくる
  const gbp = ['1', 'on', 'true'].includes(String(Array.isArray(body.gbp) ? body.gbp[body.gbp.length - 1] : body.gbp || '').trim().toLowerCase());
  args.push('--min-score', String(minScore), '--max-score', String(maxScore), '--days', String(days), '--limit', String(limit),
    '--concurrency', '5');
  if (gbp) args.push('--gbp');
  args.push('--out', path.join(exportDir, exportFile));
  return { args, exportFile, preset: 'phonelist', minScore, maxScore, days, limit, gbp, estimateHours: Math.max(1, Math.round(limit / 2000)) };
}

/**
 * 「診断して文面も作る」(送信成功済みの店・営業管理の全業種): batch-scan.js --source stoc-sent に渡す引数にする。
 * 県を選ぶか、「全国」を明示するか、どちらか一方(何も選ばないまま全国で動かさない)。
 */
function buildStocSentScanArgs(body, { exportDir, now }) {
  // 再送用(前に送れなかった店だけ)は倉庫から直接のときだけ。直接のPOSTで届いても、黙って無視せず止める
  if (isChecked(body.only_failed)) return { error: '「前に送れなかった店だけを送る(再送用)」は、工場・建設用の「倉庫から直接」のときだけ使えます(送信成功済みの店では使えません)。' };
  const prefs = toList(body.pref).filter((p, i, a) => a.indexOf(p) === i);
  const nationwide = !!body.nationwide;
  if (prefs.length && nationwide) return { error: '都道府県を選ぶか「全国」にするか、どちらか一方にしてください。' };
  if (!prefs.length && !nationwide) return { error: '都道府県を1つ以上選ぶか、「全国」にチェックを入れてください。' };
  if (prefs.some((p) => !PREFECTURES.includes(p))) return { error: '都道府県の指定が正しくありません。' };
  let limit = 2000;
  if (body.limit_stoc !== undefined && String(body.limit_stoc).trim() !== '') {
    limit = Number(String(body.limit_stoc).trim());
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000000) return { error: '上限件数は1以上の整数で入力してください。' };
  }
  let days = 14;
  if (body.min_days !== undefined && String(body.min_days).trim() !== '') {
    days = Number(String(body.min_days).trim());
    if (!Number.isInteger(days) || days < 0 || days > 3650) return { error: '最終送信からの日数は0以上の整数で入力してください。' };
  }
  const withPage = !!body.with_page_stoc;
  const args = ['cli/batch-scan.js', '--source', 'stoc-sent', '--template', 'b2b'];
  if (nationwide) args.push('--nationwide'); else args.push('--prefecture', prefs.join(','));
  args.push('--min-days-since-sent', String(days));
  if (body.exclude_hospital) args.push('--exclude-category-like', '病院');
  const exportFile = `b2b_scan_${stamp(now)}.csv`;
  const singleDir = `b2b_${stamp(now)}`;
  args.push('--limit', String(limit), '--concurrency', '5', '--out', path.join(exportDir, exportFile), '--single-out', path.join(exportDir, singleDir));
  if (withPage) args.push('--with-page');
  return { args, exportFile, singleDir, withPage, preset: 'stocsent', estimateHours: Math.max(1, Math.round(limit / 2000)) };
}

/**
 * 「WEB入れ替え候補」の点数の取得: cli/score-scan.js に渡す引数にする。
 * 倉庫の記録(wd_score等)を更新するだけで、CSVは作らない。画面からは --loop なしの1回実行。
 */
function buildScoreScanArgs(body) {
  const prefs = toList(body.pref).filter((p, i, a) => a.indexOf(p) === i);
  if (!prefs.length) return { error: '都道府県を1つ以上選んでください。' };
  if (prefs.some((p) => !PREFECTURES.includes(p))) return { error: '都道府県の指定が正しくありません。' };
  const args = ['cli/score-scan.js', '--prefecture', prefs.join(','), '--concurrency', '6'];
  let rescan = 30;
  if (body.rescan_days !== undefined && String(body.rescan_days).trim() !== '') {
    rescan = Number(String(body.rescan_days).trim());
    if (!Number.isInteger(rescan) || rescan < 1 || rescan > 365) return { error: '再調査までの日数は1以上365以下の整数で入力してください。' };
  }
  args.push('--rescan-days', String(rescan));
  let limit = 0;
  if (body.scan_limit !== undefined && String(body.scan_limit).trim() !== '') {
    limit = Number(String(body.scan_limit).trim());
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000000) return { error: '上限件数は1以上の整数で入力してください。' };
    args.push('--limit', String(limit));
  }
  return { args, prefs, rescan, limit };
}

// ---- 倉庫の件数(読み取り専用) ----
function createDefaultQueryStats() {
  let pool = null;
  return async function queryStats() {
    if (!pool) {
      pool = require('mysql2/promise').createPool({
        host: process.env.WH_DB_HOST || '127.0.0.1', port: Number(process.env.WH_DB_PORT || 3306),
        user: process.env.WH_DB_USER, password: process.env.WH_DB_PASS, charset: 'utf8mb4', connectionLimit: 2,
      });
    }
    const web = "SUM(website_url IS NOT NULL AND website_url <> '')";
    const base = `SELECT IFNULL(NULLIF(prefecture, ''), '(不明)') AS prefecture, COUNT(*) AS total, ${web} AS web, SUM(stoc_store_id IS NOT NULL) AS linked, SUM(form_status = 'url_found') AS form`;
    let rows, sizeAvailable = true;
    try {
      [rows] = await pool.query({ sql: `${base}, SUM(size_class IS NOT NULL) AS size_checked, SUM(size_class = 'small') AS small, SUM(size_class = 'large') AS large FROM stoc_master.shops GROUP BY 1`, timeout: 120000 });
    } catch (e) {
      if (e && e.errno === 1054) { // size_class 列がまだない(migrate_003 未適用)
        sizeAvailable = false;
        [rows] = await pool.query({ sql: `${base} FROM stoc_master.shops GROUP BY 1`, timeout: 120000 });
      } else throw e;
    }
    const list = rows.map((r) => ({
      prefecture: r.prefecture, total: Number(r.total), web: Number(r.web), linked: Number(r.linked), form: Number(r.form),
      sizeChecked: sizeAvailable ? Number(r.size_checked) : null, small: sizeAvailable ? Number(r.small) : null, large: sizeAvailable ? Number(r.large) : null,
    })).sort((a, b) => b.total - a.total);
    return { total: list.reduce((s, r) => s + r.total, 0), rows: list.slice(0, 47), sizeAvailable };
  };
}

// ---- 集計結果の保存先(stoc_master.admin_stats_snapshot。表が無ければプロセス内だけ) ----
function createDefaultStatsStore() {
  let store = null;
  const get = () => {
    if (!store) {
      const pool = require('mysql2/promise').createPool({
        host: process.env.WH_DB_HOST || '127.0.0.1', port: Number(process.env.WH_DB_PORT || 3306),
        user: process.env.WH_DB_USER, password: process.env.WH_DB_PASS, charset: 'utf8mb4', connectionLimit: 1,
      });
      store = makeSnapshotStore(pool);
    }
    return store;
  };
  return { readAll: () => get().readAll(), write: (k, v, at) => get().write(k, v, at) };
}

// ---- 夜間フォーム探し(設定の読み書きと集計) ----
/** 食べログ・HPB の掲載の集計(取り込み画面用)。画面を開くたびに数え直さないよう5分覚えておく */
function createDefaultListingStats() {
  let pool = null, cache = null;
  return async function listingStats() {
    if (cache && Date.now() - cache.at < 5 * 60 * 1000) return cache.value;
    if (!pool) {
      pool = require('mysql2/promise').createPool({
        host: process.env.WH_DB_HOST || '127.0.0.1', port: Number(process.env.WH_DB_PORT || 3306),
        user: process.env.WH_DB_USER, password: process.env.WH_DB_PASS, charset: 'utf8mb4', connectionLimit: 1,
      });
    }
    const value = await sourceListings.listingStats(pool);
    if (value.every((s) => s.ready)) cache = { at: Date.now(), value };
    return value;
  };
}

function createDefaultNightStore() {
  let pool = null;
  const night = require('./nightGuard');
  const get = () => {
    if (!pool) {
      pool = require('mysql2/promise').createPool({
        host: process.env.WH_DB_HOST || '127.0.0.1', port: Number(process.env.WH_DB_PORT || 3306),
        user: process.env.WH_DB_USER, password: process.env.WH_DB_PASS, charset: 'utf8mb4', connectionLimit: 2,
      });
    }
    return pool;
  };
  return {
    async schedule() { const rows = await night.makeSettingsStore(get()).read(); return { ...night.scheduleFromRows(rows, process.env), tableReady: rows !== null }; },
    async save(map) { await night.makeSettingsStore(get()).write(map); },
    async stats(sched, now) { return night.queryNightStats(get(), sched, now); },
    pool: get,
  };
}

/** 画面の入力(時 0-23・開始日時)を検証して、書き込む値にする。不正なら { error } */
function parseNightForm(body) {
  const night = require('./nightGuard');
  const start = night.parseHour(body.start);
  const end = night.parseHour(body.end);
  if (start === null || end === null) return { error: '開始・終了の時刻は 0〜23 の整数で入力してください。' };
  const fromRaw = String(body.from || '').trim();
  if (fromRaw && !night.parseFrom(fromRaw)) return { error: '「この日時から動かす」は 2026-11-09 22:00 の形で入力してください(空なら制限なし)。' };
  return { values: { night_start: String(start), night_end: String(end), night_enabled: body.enabled ? '1' : '0', night_from: fromRaw } };
}

/** 取り込み(cli/warehouse-import.js)のログから、最後の「取り込み結果JSON: {...}」の行を読む。なければ・壊れていれば null */
function parseImportSummary(log) {
  const lines = Array.isArray(log) ? log : [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^取り込み結果JSON: (\{.*\})\s*$/.exec(String(lines[i]));
    if (!m) continue;
    try {
      const o = JSON.parse(m[1]);
      const n = (k) => (Number.isFinite(Number(o[k])) ? Number(o[k]) : 0);
      return {
        dryRun: !!o.dryRun, phoneMatching: o.phoneMatching !== false, files: n('files'), rows: n('rows'), cid: n('cid'), phone: n('phone'),
        phoneUrlFilled: n('phoneUrlFilled'), phoneUrlDiffered: n('phoneUrlDiffered'), exact: n('exact'), held: n('held'),
        inserted: n('inserted'), skipped: n('skipped'), errors: n('errors'), warning: String(o.warning || '').slice(0, 200),
      };
    } catch { return null; }
  }
  return null;
}

// ---- 本体 ----
function registerAdminWarehouse(app, deps = {}) {
  const password = deps.password !== undefined ? deps.password : process.env.WAREHOUSE_ADMIN_PASS || '';
  const router = express.Router();
  const allowIps = (deps.allowIps !== undefined ? deps.allowIps : process.env.ADMIN_ALLOW_IPS || '')
    .split(',').map(normIp).filter(Boolean);
  if (!password || !allowIps.length) {
    // パスワードか許可IPのどちらかが未設定なら機能ごと無効(存在しないものとして404)
    app.use('/admin', (req, res) => res.status(404).type('text/plain').send('Not Found'));
    return { enabled: false };
  }
  const secret = deps.secret || process.env.WEBDOCK_SECRET || 'dev-insecure-secret-change-me';
  if (!deps.secret && !process.env.WEBDOCK_SECRET) console.warn('[admin] WEBDOCK_SECRET が未設定です。必ず設定してください。');
  if (password.length < 8) console.warn('[admin] WAREHOUSE_ADMIN_PASS が短すぎます(8文字以上を推奨)。');
  const key = crypto.createHmac('sha256', secret).update('admin-key:' + password).digest(); // パスワードを変えると全員ログアウト
  const uploadDir = path.resolve(deps.uploadDir || process.env.WAREHOUSE_UPLOAD_DIR || '/var/data/gmp/uploads');
  const exportDir = path.resolve(deps.exportDir || process.env.WAREHOUSE_EXPORT_DIR || path.join(__dirname, '..', 'data', 'exports'));
  const jobs = deps.jobs || createJobRunner();
  // 自動取り込み(cli/inbox-import.js)の受け取りフォルダと記録
  const inboxDir = path.resolve(deps.inboxDir || process.env.WAREHOUSE_INBOX_DIR || inboxImport.DEFAULT_INBOX);
  const inboxLog = path.resolve(deps.inboxLog || process.env.WAREHOUSE_INBOX_LOG || inboxImport.DEFAULT_LOG);
  const queryStats = deps.queryStats || createDefaultQueryStats();
  const nightStore = deps.nightStore || createDefaultNightStore();
  const listingStats = deps.listingStats || createDefaultListingStats();
  let pagePool = null;
  const listPages = deps.listPages || (async (q) => {
    if (!pagePool) pagePool = require('./stocBatch').createStocPool();
    return require('./pages').createPageStore(pagePool).listRecent(q);
  });
  const now = deps.now || (() => new Date());
  let replacePool = null;
  const replaceStore = deps.replaceStore || (() => {
    let store = null;
    const get = () => {
      if (!store) { if (!replacePool) replacePool = require('../cli/warehouse-import').makePool(); store = replaceCand.createStore(replacePool); }
      return store;
    };
    return { search: (...a) => get().search(...a), each: (...a) => get().each(...a), mark: (...a) => get().mark(...a), caps: () => get().caps() };
  })();

  // --- 署名つきセッション(有効期限を署名の中に入れる) ---
  const sign = (s) => crypto.createHmac('sha256', key).update(s).digest('hex');
  function makeSession() {
    const exp = Date.now() + SESSION_MS;
    const nonce = crypto.randomBytes(12).toString('hex');
    return `${exp}.${nonce}.${sign('session:' + exp + '.' + nonce)}`;
  }
  function sessionValue(req) {
    const v = parseCookies(req)[COOKIE];
    if (!v) return null;
    const m = /^(\d{10,16})\.([0-9a-f]{24})\.([0-9a-f]{64})$/.exec(v);
    if (!m) return null;
    if (Number(m[1]) < Date.now()) return null;
    const want = sign('session:' + m[1] + '.' + m[2]);
    return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[3])) ? v : null;
  }
  const csrfFor = (sess) => sign('csrf:' + sess).slice(0, 32);
  function csrfOk(req, token) {
    const sess = sessionValue(req);
    if (!sess || typeof token !== 'string' || !token) return false;
    return safeEqual(csrfFor(sess), token);
  }
  function cookieHeader(req, value, maxAge) {
    const secure = req.secure ? '; Secure' : '';
    return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}; Path=/admin${secure}`;
  }

  // --- ログイン失敗の回数制限(IPごと・メモリ上) ---
  const fails = new Map();
  function failsOf(ip) {
    const t = Date.now();
    const arr = (fails.get(ip) || []).filter((x) => t - x < LOGIN_WINDOW_MS);
    if (arr.length) fails.set(ip, arr); else fails.delete(ip);
    return arr;
  }

  // --- 画面の描画 ---
  async function page(req, res, view, data = {}, status = 200) {
    const sess = sessionValue(req);
    const html = await ejs.renderFile(path.join(VIEWS, view + '.ejs'), {
      BASE, fmtTime, fmtAt, fmtSize, authed: !!sess, csrf: sess ? csrfFor(sess) : '', error: null, notice: null, nav: '', ...data,
    });
    res.status(status).type('html').send(html);
  }
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  const defaultStatsStore = deps.statsStore !== undefined ? deps.statsStore : createDefaultStatsStore();
  // --- 集計の裏実行と保存結果(画面は保存結果を読むだけ。集計は同時に1つ、既定5分・夜間10分おき) ---
  const statsRefresher = deps.statsRefresher || createStatsRefresher({
    jobs: {
      status: () => queryStats(),
      night: async () => nightStore.stats(await nightStore.schedule(), now()),
    },
    store: deps.statsStore !== undefined ? deps.statsStore : defaultStatsStore,
    getSchedule: () => nightStore.schedule(),
    validate: statsValidators,
    now: () => now().getTime(),
    dayMs: envMinutes(process.env.ADMIN_STATS_MINUTES, 5) * 60000,
    nightMs: envMinutes(process.env.ADMIN_STATS_NIGHT_MINUTES, 10) * 60000,
    onError: (key, e) => console.error(`[admin] stats(${key}) error:`, e && e.message),
  });
  // 裏実行は server.js が autoRefresh: true で明示したときだけ始める(テストなどでは勝手にDBへ接続しない)
  if (deps.autoRefresh === true && !deps.statsRefresher) statsRefresher.start().catch((e) => console.error('[admin] stats start error:', e && e.message));

  // --- 「夜間フォーム探しで調べる残り」: 60分に1回だけ裏で数える(画面は保存済みの結果を読むだけ)。server.js が autoRefresh: true のときだけ始める ---
  // WAREHOUSE_FINDER_RULES: 夜間フォーム探し(pm2)の --finder-rules と同じ名前。無ければ基本ルールだけで数える
  const rulesCounter = deps.rulesCounter || (() => {
    const { createRulesCounter, scanNightRules } = require('./nightRulesCount');
    const finderRules = String(process.env.WAREHOUSE_FINDER_RULES || '').trim() || null;
    return createRulesCounter({
      getPool: () => nightStore.pool(),
      store: deps.statsStore !== undefined ? deps.statsStore : defaultStatsStore,
      scan: (pool) => scanNightRules({ pool, finderRules }),
      accept: (v) => (v.finderRules || '') === (finderRules || ''),
      intervalMs: envMinutes(process.env.ADMIN_RULES_COUNT_MINUTES, 60) * 60000,
      onError: (e) => console.error('[admin] rulesCount error:', e && e.message),
    });
  })();
  if (deps.autoRefresh === true && !deps.rulesCounter && nightStore.pool) rulesCounter.start().catch((e) => console.error('[admin] rulesCount start error:', e && e.message));

  /** 画面用: 保存済みの集計。{ stats(画面の値。無ければ ok:false+message), info(「○時○分時点」用) } */
  let loadWaitGaveUp = false;
  async function readSnapshot(key, failMessage) {
    // 再起動直後で、まだ表示できる結果が無いときだけ、保存済みの結果の読み込みを少し待つ(最大3秒。一度あきらめたら待たない。集計は待たない)
    if (!statsRefresher.get(key).value && !loadWaitGaveUp) {
      let gaveUp = false;
      await Promise.race([statsRefresher.whenLoaded(), new Promise((r) => { const t = setTimeout(() => { gaveUp = true; r(); }, 3000); if (t.unref) t.unref(); })]);
      if (gaveUp) loadWaitGaveUp = true;
    }
    const s = statsRefresher.get(key);
    const info = { at: s.at, running: s.running, failed: !!s.error, hasValue: !!s.value };
    if (s.value) return { stats: { ok: true, ...s.value, at: s.at }, info };
    const message = s.running ? '集計中です。しばらくしてから画面を開き直してください。' : s.error ? failMessage : 'まだ集計がありません。「今すぐ更新」を押すか、しばらくお待ちください。';
    return { stats: { ok: false, message }, info };
  }

  function listExports() {
    try {
      return fs.readdirSync(exportDir).filter((n) => EXPORT_NAME.test(n)).map((n) => {
        const st = fs.statSync(path.join(exportDir, n));
        return { name: n, size: st.size, mtime: st.mtimeMs };
      }).filter((x) => x.size >= 0).sort((a, b) => b.mtime - a.mtime).slice(0, 30);
    } catch { return []; }
  }
  /** 診断グループの出力フォルダ(新しい順・10件まで)と、その中の検証済みファイル名 */
  function listGroupDirs() {
    try {
      return fs.readdirSync(exportDir).filter((n) => GROUP_DIR.test(n)).sort().reverse().slice(0, 10).map((n) => {
        const g = readGroupDir(n);
        return g ? { name: n, files: g.names.sort().map((f) => ({ name: f, url: `${BASE}/exports/${n}/${encodeURIComponent(f)}` })) } : null;
      }).filter(Boolean);
    } catch { return []; }
  }
  const exportExists = (name) => {
    if (!name || !EXPORT_NAME.test(name)) return false;
    try { return fs.statSync(path.join(exportDir, name)).isFile(); } catch { return false; }
  };

  /** グループ出力フォルダの中身(検証済みの名前だけ)。フォルダ名が不正・無ければ null */
  function readGroupDir(dirName) {
    if (!dirName || !GROUP_DIR.test(dirName)) return null;
    const dir = path.join(exportDir, dirName);
    try {
      if (path.dirname(dir) !== exportDir || !fs.lstatSync(dir).isDirectory()) return null;
      return { dir, names: fs.readdirSync(dir).filter((n) => (GROUP_FILE.test(n) || SINGLE_FILE.test(n)) && (!COUNT_DIR.test(dirName) || COUNT_FILE.test(n)) && fs.lstatSync(path.join(dir, n)).isFile()) };
    } catch { return null; }
  }
  const readText = (dir, name) => {
    try {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      return st.isFile() && st.size <= GROUP_TEXT_MAX ? fs.readFileSync(full, 'utf8') : '';
    } catch { return ''; }
  };
  /** 画面用: グループごとの { key, count, csv, body, short, subject, bodyText, shortText, subjectText } と まとめ */
  function groupView(dirName) {
    const g = readGroupDir(dirName);
    if (!g) return null;
    const url = (n) => `${BASE}/exports/${dirName}/${encodeURIComponent(n)}`;
    const groups = [];
    for (const n of g.names) {
      const m = n.match(/^group_([a-z_]+)_(\d+)件\.csv$/);
      if (!m) continue;
      const key = m[1];
      const checkName = `group_${key}_${m[2]}件_確認用.csv`;
      const nm = { body: `group_${key}_本文.txt`, short: `group_${key}_本文_短縮.txt`, subject: `group_${key}_件名.txt` };
      const has = (x) => g.names.includes(x);
      groups.push({
        key, count: Number(m[2]), csv: { name: n, url: url(n) },
        check: g.names.includes(checkName) ? { name: checkName, url: url(checkName) } : null,
        body: has(nm.body) ? { name: nm.body, url: url(nm.body), text: readText(g.dir, nm.body) } : null,
        short: has(nm.short) ? { name: nm.short, url: url(nm.short), text: readText(g.dir, nm.short) } : null,
        subject: has(nm.subject) ? { name: nm.subject, url: url(nm.subject), text: readText(g.dir, nm.subject) } : null,
      });
    }
    return {
      dirName, groups,
      summary: g.names.includes('まとめ.txt') ? { name: 'まとめ.txt', url: url('まとめ.txt'), text: readText(g.dir, 'まとめ.txt') } : null,
    };
  }

  /** 単一本文の画面用: 本文・送信CSV(バッチごと)・確認用・まとめ・登録したSTOCバッチコード。result.json が無い/壊れていれば null */
  function singleView(dirName) {
    const g = readGroupDir(dirName);
    if (!g || !g.names.includes('result.json')) return null;
    let r;
    try { r = JSON.parse(readText(g.dir, 'result.json')); } catch { return null; }
    if (!r || !Array.isArray(r.batches)) return null;
    const url = (n) => `${BASE}/exports/${dirName}/${encodeURIComponent(n)}`;
    const batches = r.batches.filter((b) => b && SENDER_CODE.test(String(b.code)) && g.names.includes(`send_${b.code}.csv`))
      .map((b) => ({ code: b.code, count: Number(b.count) || 0, file: `send_${b.code}.csv`, url: url(`send_${b.code}.csv`) }));
    const link = (n) => (g.names.includes(n) ? { name: n, url: url(n) } : null);
    return {
      dirName, dryRun: !!r.dryRun, withPage: !!r.withPage, direct: !!r.direct, listOnly: !!r.listOnly, param3ShopId: !!r.param3ShopId, onlyFailed: !!r.onlyFailed, failedExcluded: Number(r.failedExcluded) || 0, count: Number(r.count) || 0, batches,
      freedial: link('要確認_freedial.csv'), reviewCount: Number(r.reviewCount) || 0,
      limit: Number(r.limit) || 0, available: Number(r.available) || 0,
      byPref: Array.isArray(r.byPref) ? r.byPref.filter((x) => Array.isArray(x) && x.length === 2).map(([pref, n]) => ({ pref: String(pref), n: Number(n) || 0 })) : [], // [[県, 件数], ...]
      body: g.names.includes('本文.txt') ? { ...link('本文.txt'), text: readText(g.dir, '本文.txt') } : null,
      check: link('確認用.csv'),
      summary: g.names.includes('まとめ.txt') ? { ...link('まとめ.txt'), text: readText(g.dir, 'まとめ.txt') } : null,
    };
  }

  // 取り込みの作業は、自動取り込みと重ならないときだけ始める。自動取り込みと同じロックを持ったまま確認と開始をするので、
  // その間に自動取り込みが始まることはない(始まった子プロセスは、次の自動取り込みが /proc で見つけて見送る)
  const autoImport = {
    lock: () => acquireLock(AUTO_LOCK_PATH), unlock: () => releaseLock(AUTO_LOCK_PATH), running: () => anyImportRunning(), ...deps.autoImport,
  };
  const AUTO_BUSY = '自動取り込みが動いています。数分後にもう一度押してください。';
  function startImportJob(spec) {
    if (jobs.running()) return jobs.start(spec); // 画面の作業が実行中なら、いつもの「別の作業が実行中」で断られる
    if (!autoImport.lock()) return { ok: false, message: AUTO_BUSY };
    try {
      return autoImport.running() ? { ok: false, message: AUTO_BUSY } : jobs.start(spec);
    } finally { autoImport.unlock(); }
  }

  function startJob(req, res, spec, backTo, backView) {
    const r = jobs.start(spec);
    if (!r.ok) return page(req, res, backView, { nav: backTo, error: r.message, runningId: r.runningId, ...(spec.formData || {}) }, 409);
    return res.redirect(303, `${BASE}/jobs/${r.id}`);
  }

  // ===== 入り口の守り(IP制限 → 余計なヘッダ) =====
  router.use((req, res, next) => {
    if (!allowIps.includes(clientIp(req))) return res.status(404).type('text/plain').send('Not Found');
    res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    next();
  });
  router.use(express.urlencoded({ extended: false }));

  // ===== ログイン・ログアウト =====
  router.get('/login', wrap(async (req, res) => {
    if (sessionValue(req)) return res.redirect(BASE);
    await page(req, res, 'login');
  }));
  router.post('/login', wrap(async (req, res) => {
    const ip = clientIp(req);
    if (failsOf(ip).length >= LOGIN_MAX_FAILS) {
      return page(req, res, 'login', { error: '失敗が続いたため、しばらくログインできません。15分ほど待ってからやり直してください。' }, 429);
    }
    const pass = String((req.body && req.body.password) || '');
    if (!safeEqual(pass, password)) {
      const arr = failsOf(ip); arr.push(Date.now()); fails.set(ip, arr);
      return page(req, res, 'login', { error: 'パスワードが違います。' }, 401);
    }
    fails.delete(ip);
    res.setHeader('Set-Cookie', cookieHeader(req, makeSession(), SESSION_MS / 1000));
    res.redirect(303, BASE);
  }));
  router.post('/logout', (req, res) => {
    if (!csrfOk(req, req.body && req.body._csrf)) return res.status(403).type('text/plain').send('確認用の情報が正しくありません。ページを開き直してください。');
    res.setHeader('Set-Cookie', cookieHeader(req, '', 0));
    res.redirect(303, BASE + '/login');
  });

  // ===== ここから先はログイン必須 =====
  router.use((req, res, next) => {
    if (sessionValue(req)) return next();
    if (req.method === 'GET' || req.method === 'HEAD') return res.redirect(BASE + '/login');
    return res.status(401).type('text/plain').send('ログインが必要です。');
  });
  // POSTは確認用の合言葉(CSRF)を必須にする。ファイルのアップロード(multipart)だけは受け取りの途中で自分で確認する
  router.use((req, res, next) => {
    if (req.method !== 'POST') return next();
    if (/^multipart\/form-data/i.test(req.headers['content-type'] || '')) return next();
    if (!csrfOk(req, req.body && req.body._csrf)) return res.status(403).type('text/plain').send('確認用の情報が正しくありません。ページを開き直してやり直してください。');
    next();
  });

  // ===== 状況 =====
  router.get('/', wrap(async (req, res) => {
    const { stats, info } = await readSnapshot('status', '倉庫の件数を読み込めませんでした。倉庫のデータベース接続(WH_DB_*)を確認してください。');
    await page(req, res, 'dashboard', { nav: 'status', stats, statsInfo: { ...info, back: 'status' }, jobs: jobs.list().slice(0, 10) });
  }));
  // 「今すぐ更新」: 集計を裏で始めて、すぐ画面に戻る(実行中なら新しく始めない)
  router.post('/stats/refresh', (req, res) => {
    statsRefresher.refreshAll();
    res.redirect(303, BASE + (req.body && req.body.back === 'night' ? '/night' : '/'));
  });

  // ===== 取り込み(アップロード) =====
  // 自動取り込みの記録(直近50件)・待っているファイル・失敗して _error にあるファイル
  // 食べログ・HPB の掲載の集計。数えられなくても取り込み画面は出す(5秒で打ち切る)
  async function listingData() {
    let timer;
    try {
      const value = await Promise.race([listingStats(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 5000); })]);
      return { listings: value };
    } catch (e) {
      console.warn('[admin] 掲載の集計を読めませんでした: ' + e.message);
      return { listings: null };
    } finally { clearTimeout(timer); }
  }
  async function inboxData() {
    const nowMs = now().getTime();
    const waiting = inboxImport.scanInbox(inboxDir)
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
      .map((e) => ({ ...e, kindLabel: inboxImport.KIND_LABELS[inboxImport.kindOfName(e.name)], prefecture: inboxImport.prefectureFromName(e.name), fresh: nowMs - e.mtimeMs <= inboxImport.MIN_AGE_MS }));
    const errors = inboxImport.listErrorFiles(inboxDir).map((e) => ({ ...e, kindLabel: inboxImport.KIND_LABELS[inboxImport.kindOfName(e.name)], prefecture: inboxImport.prefectureFromName(e.name) }));
    const records = inboxImport.readLogTail(inboxLog, 50).map(inboxImport.viewRecord);
    return { inbox: { waiting, errors, records }, ...(await listingData()) };
  }
  router.get('/import', wrap(async (req, res) => page(req, res, 'import', { nav: 'import', maxFiles: MAX_UPLOAD_FILES, maxMb: MAX_UPLOAD_BYTES / 1024 / 1024, ...(await inboxData()) })));
  // 失敗して _error にあるファイルを、受け取りフォルダに戻すだけ(次の自動取り込みで取り込む)。CSRFは上の共通の確認で済み
  router.post('/inbox/retry', wrap(async (req, res) => {
    const r = inboxImport.requeueError(inboxDir, String((req.body && req.body.name) || ''));
    return page(req, res, 'import', { nav: 'import', maxFiles: MAX_UPLOAD_FILES, maxMb: MAX_UPLOAD_BYTES / 1024 / 1024, ...(await inboxData()), ...(r.ok ? { notice: r.message } : { error: r.message }) }, r.ok ? 200 : 400);
  }));

  const storage = multer.diskStorage({
    destination(req, file, cb) {
      try {
        if (!req._upDir) {
          fs.mkdirSync(uploadDir, { recursive: true });
          const base = stamp(now());
          let dir = path.join(uploadDir, base);
          for (let i = 2; ; i++) {
            try { fs.mkdirSync(dir); break; } catch (e) { if (e.code !== 'EEXIST') throw e; dir = path.join(uploadDir, `${base}-${i}`); }
          }
          req._upDir = dir;
        }
        cb(null, req._upDir);
      } catch (e) { cb(e); }
    },
    filename(req, file, cb) {
      const clean = sanitizeFileName(file.originalname);
      if (!clean) return cb(new UserError('使えないファイル名です(.csv か .zip のみ。フォルダ区切りや特殊な文字は使えません): ' + String(file.originalname).slice(0, 80)));
      try { cb(null, uniqueName(req._upDir, clean)); } catch (e) { cb(e); }
    },
  });
  const upload = multer({
    storage,
    defParamCharset: 'utf8',
    limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_UPLOAD_FILES, fields: 20, parts: MAX_UPLOAD_FILES + 30 },
    fileFilter(req, file, cb) {
      // 確認用の情報(_csrf)はフォームの先頭にあるので、ファイルを保存する前に確かめられる
      if (!csrfOk(req, req.body && req.body._csrf)) return cb(new UserError('確認用の情報が正しくありません。ページを開き直してやり直してください。', 403));
      cb(null, true);
    },
  }).array('files', MAX_UPLOAD_FILES);

  const rmDir = (dir) => { if (dir && dir.startsWith(uploadDir + path.sep)) fs.rmSync(dir, { recursive: true, force: true }); };

  router.post('/import', (req, res, next) => {
    upload(req, res, (err) => {
      handleUpload(req, res, err).catch(next);
    });
  });
  async function handleUpload(req, res, err) {
    const fail = async (msg, status) => { rmDir(req._upDir); return page(req, res, 'import', { nav: 'import', error: msg, maxFiles: MAX_UPLOAD_FILES, maxMb: MAX_UPLOAD_BYTES / 1024 / 1024, ...(await inboxData()) }, status || 400); };
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return fail(`ファイルが大きすぎます(1ファイル ${MAX_UPLOAD_BYTES / 1024 / 1024}MBまで)。大きいときはZIPにまとめるか、分けてください。`);
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') return fail(`ファイルが多すぎます(${MAX_UPLOAD_FILES}個まで)。ZIPにまとめてください。`);
      if (err.userSafe) return fail(err.message, err.status);
      console.error('[admin] upload error:', err.message);
      return fail('アップロードに失敗しました。もう一度お試しください。', 400);
    }
    if (!csrfOk(req, req.body && req.body._csrf)) return fail('確認用の情報が正しくありません。ページを開き直してやり直してください。', 403);
    const files = req.files || [];
    if (!files.length) return fail('ファイルを選んでください。');
    const dir = req._upDir;
    try {
      const notes = [];
      for (const f of files) {
        const full = path.join(dir, f.filename);
        if (/\.zip$/i.test(f.filename)) {
          const r = extractZip(full, dir);
          fs.rmSync(full, { force: true });
          notes.push(`${f.filename}: CSV ${r.saved.length}個を展開` + (r.skipped ? `(gmp_*.csv 以外 ${r.skipped}個は除外)` : ''));
        } else if (!GMP_CSV.test(f.filename)) {
          throw new UserError(`CSVのファイル名は gmp_ で始めてください: ${f.filename}`);
        }
      }
      const csvCount = fs.readdirSync(dir).filter((n) => GMP_CSV.test(n)).length;
      if (!csvCount) throw new UserError('取り込める gmp_*.csv が見つかりませんでした。');
      const dry = !!req.body.dry_run;
      const args = ['cli/warehouse-import.js', '--root', dir, '--pattern', IMPORT_PATTERN];
      if (dry) args.push('--dry-run');
      const r = startImportJob({ title: `取り込み${dry ? '(試し取り込み・倉庫には書き込まない)' : ''}: ${path.basename(dir)}(${csvCount}ファイル)`, args, meta: { uploadDir: dir } });
      if (!r.ok) {
        rmDir(dir);
        return page(req, res, 'import', { nav: 'import', error: r.message, runningId: r.runningId, maxFiles: MAX_UPLOAD_FILES, maxMb: MAX_UPLOAD_BYTES / 1024 / 1024, ...(await inboxData()) }, 409);
      }
      return res.redirect(303, `${BASE}/jobs/${r.id}`);
    } catch (e) {
      if (e && e.userSafe) return fail(e.message, e.status);
      console.error('[admin] import error:', e && e.message);
      return fail('取り込みの準備に失敗しました。', 500);
    }
  }

  // ===== 取り出し(CSVを作る) =====
  // 取り出しフォームの条件を保存する(ブラウザの「戻る」で条件が消えないように)。
  // 作業の記録(メモリ)に付ける + 「最後に使った条件」をJSONファイルに残す(再起動しても残る。管理画面は1人で使う前提)
  const lastFormFile = path.resolve(deps.lastFormFile || process.env.WAREHOUSE_LAST_FORM_FILE || path.join(__dirname, '..', 'data', 'export_last_form.json'));
  function pickForm(body) {
    const out = {};
    for (const [k, v] of Object.entries(body || {})) {
      if (k === '_csrf' || k === 'action' || !/^[a-z_]{1,40}$/.test(k)) continue;
      const vals = (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string').map((x) => x.slice(0, 500)).slice(0, 100);
      if (!vals.length) continue;
      out[k] = Array.isArray(v) ? vals : vals[0];
    }
    return out;
  }
  function loadLastForm() {
    try {
      const o = JSON.parse(fs.readFileSync(lastFormFile, 'utf8'));
      return o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length ? pickForm(o) : null;
    } catch { return null; }
  }
  function saveLastForm(form) {
    try {
      fs.mkdirSync(path.dirname(lastFormFile), { recursive: true });
      const tmpFile = lastFormFile + '.tmp';
      fs.writeFileSync(tmpFile, JSON.stringify(form), 'utf8');
      fs.renameSync(tmpFile, lastFormFile);
    } catch (e) { console.error('[admin] 取り出し条件を保存できませんでした:', e && e.message); }
  }
  // 取り出しフォームから作業を始める(条件を作業の記録と「最後の条件」に残す)
  function startExportJob(req, opts) {
    const form = pickForm(req.body);
    const r = jobs.start({ ...opts, form });
    if (r.ok) saveLastForm(form);
    return r;
  }
  const exportPage = (req, res, extra = {}, status = 200) => page(req, res, 'export', {
    nav: 'export', prefectures: PREFECTURES, industryGroups: INDUSTRY_GROUPS, exports: listExports(), groupDirs: listGroupDirs(), form: {}, phoneForm: null, isChecked, ...extra,
  }, status);
  router.get('/export', wrap((req, res) => {
    // ?reset=1 は初期状態。?from=<作業ID> はその作業の条件。何も無ければ最後に使った条件(「戻る」対策。サーバー側で埋める)
    if (req.query.reset) return exportPage(req, res);
    if (req.query.from !== undefined) {
      const j = /^\d{1,9}$/.test(String(req.query.from)) ? jobs.get(req.query.from) : null;
      if (j && j.form && Object.keys(j.form).length) return exportPage(req, res, { form: j.form, restored: 'job', restoredId: j.id });
      return exportPage(req, res);
    }
    const last = loadLastForm();
    return exportPage(req, res, last ? { form: last, restored: 'last' } : {});
  }));
  router.post('/export', wrap(async (req, res) => {
    // 電話営業リスト(別フォーム)。preset の判定より前に分岐する
    if (req.body.action === 'phonelist') {
      const pb = buildPhoneListArgs(req.body, { exportDir, now: now() });
      if (pb.error) return exportPage(req, res, { error: pb.error, phoneForm: req.body }, 400);
      const pr = jobs.start({ title: '電話営業リストを作る', args: pb.args, meta: { exportFile: pb.exportFile } });
      if (!pr.ok) return exportPage(req, res, { error: pr.message, runningId: pr.runningId, phoneForm: req.body }, 409);
      return res.redirect(303, `${BASE}/jobs/${pr.id}`);
    }
    if (req.body.preset === 'stocsent' && req.body.action !== 'scan') {
      return exportPage(req, res, { error: '「送信成功済みの店」は「診断して文面も作る」だけです(CSVの書き出しはありません)。', form: req.body }, 400);
    }
    if (req.body.action === 'listonly') {
      const lb = buildListOnlyArgs(req.body, { exportDir, now: now() });
      if (lb.error) return exportPage(req, res, { error: lb.error, form: req.body }, 400);
      const lr = startExportJob(req, {
        title: '送信リストだけ作る(診断なし・倉庫から直接)' + (lb.onlyFailed ? '【再送用】' : ''),
        args: lb.args, meta: { singleDir: lb.singleDir, withPage: false, direct: true, listOnly: true, ...(lb.param3ShopId ? { param3ShopId: true } : {}), ...(lb.onlyFailed ? { onlyFailed: true } : {}) },
      });
      if (!lr.ok) return exportPage(req, res, { error: lr.message, runningId: lr.runningId, form: req.body }, 409);
      return res.redirect(303, `${BASE}/jobs/${lr.id}`);
    }
    if (req.body.action === 'listcount') {
      const cb = buildListOnlyArgs(req.body, { exportDir, now: now(), dryRun: true });
      if (cb.error) return exportPage(req, res, { error: cb.error, form: req.body }, 400);
      const cr = startExportJob(req, {
        title: '送れる件数を数える(記録しない)' + (cb.onlyFailed ? '【再送用】' : ''),
        args: cb.args, meta: { singleDir: cb.singleDir, withPage: false, direct: true, listOnly: true, dryRun: true, countOnly: true, ...(cb.onlyFailed ? { onlyFailed: true } : {}) },
      });
      if (!cr.ok) return exportPage(req, res, { error: cr.message, runningId: cr.runningId, form: req.body }, 409);
      return res.redirect(303, `${BASE}/jobs/${cr.id}`);
    }
    if (req.body.action === 'scan') {
      // 「送信成功済みの店」は営業管理の店が対象なので、倉庫から直接は選べない
      if (req.body.preset === 'stocsent' && req.body.send_mode === 'direct') {
        return exportPage(req, res, { error: '「送信成功済みの店」では「倉庫から直接」は選べません(営業管理経由だけです)。', form: req.body }, 400);
      }
      const sb = req.body.preset === 'stocsent' ? buildStocSentScanArgs(req.body, { exportDir, now: now() }) : buildB2bScanArgs(req.body, { exportDir, now: now() });
      if (sb.error) return exportPage(req, res, { error: sb.error, form: req.body }, 400);
      const sr = startExportJob(req, {
        title: (sb.direct ? '診断して文面も作る(倉庫から直接・御社専用ページ付き)' : (sb.withPage ? '診断して文面も作る(御社専用ページ付き)' : '診断して文面も作る')) + (sb.onlyFailed ? '【再送用】' : ''),
        args: sb.args, meta: { exportFile: sb.exportFile, singleDir: sb.singleDir, withPage: sb.withPage, ...(sb.direct ? { direct: true } : {}), ...(sb.onlyFailed ? { onlyFailed: true } : {}) },
      });
      if (!sr.ok) return exportPage(req, res, { error: sr.message, runningId: sr.runningId, form: req.body }, 409);
      return res.redirect(303, `${BASE}/jobs/${sr.id}`);
    }
    const mode = req.body.action === 'make' ? 'make' : 'report';
    const built = buildPromoteArgs(req.body, { mode, exportDir, now: now() });
    if (built.error) return exportPage(req, res, { error: built.error, form: req.body }, 400);
    const title = mode === 'report' ? '件数の確認' : (built.preset === 'b2b' ? '工場・建設用CSVを作る' : 'MEO用CSVを作る');
    const r = startExportJob(req, { title, args: built.args, meta: { exportFile: built.exportFile } });
    if (!r.ok) return exportPage(req, res, { error: r.message, runningId: r.runningId, form: req.body }, 409);
    res.redirect(303, `${BASE}/jobs/${r.id}`);
  }));

  // ===== WEB入れ替え候補(点数 × ブログ/Googleマップの更新) =====
  const replacePage = async (req, res, extra = {}, status = 200) => {
    const parsed = replaceCand.parseQuery(extra.query !== undefined ? extra.query : req.query);
    const opts = parsed.opts || replaceCand.parseQuery({}).opts;
    let result = null, error = parsed.error || extra.error || null;
    if (!parsed.error && opts.submitted && !extra.noSearch) {
      try { result = await replaceStore.search(opts, opts.page); } catch (e) {
        console.error('[admin] replace search error:', e && e.message);
        error = '検索できませんでした。sql/warehouse_migrate_008.sql を適用したか、倉庫のデータベース接続(WH_DB_*)を確認してください。';
      }
    }
    const noCols = !!(result && result.caps && !result.caps.hasScore);
    await page(req, res, 'replace', {
      nav: 'replace', prefectures: PREFECTURES, opts, result, noCols, pageSize: replaceCand.PAGE_SIZE,
      qs: (o, e) => replaceCand.toQueryString(o, e), ser: (o) => replaceCand.serialize(o),
      scanForm: extra.scanForm || {}, runningId: extra.runningId, ...(error ? { error } : {}),
    }, status);
  };
  router.get('/replace', wrap((req, res) => replacePage(req, res)));
  router.post('/replace/scan', wrap(async (req, res) => {
    const b = buildScoreScanArgs(req.body);
    if (b.error) return replacePage(req, res, { error: b.error, scanForm: req.body, query: {}, noSearch: true }, 400);
    const r = jobs.start({ title: `点数とブログ更新を調べる(${b.prefs.join('・')})`, args: b.args, meta: {} });
    if (!r.ok) return replacePage(req, res, { error: r.message, runningId: r.runningId, scanForm: req.body, query: {}, noSearch: true }, 409);
    res.redirect(303, `${BASE}/jobs/${r.id}`);
  }));
  // 一覧CSV(UTF-8・BOM付き)。検索条件はURLに載せたものをそのまま使う
  router.get('/replace/list.csv', wrap(async (req, res) => {
    const parsed = replaceCand.parseQuery(req.query);
    if (parsed.error) return res.status(400).type('text/plain').send(parsed.error);
    res.set({ 'Content-Type': 'text/csv; charset=UTF-8', 'Content-Disposition': `attachment; filename="replace_candidates_${stamp(now())}.csv"` });
    res.write(replaceCand.listCsvHeader());
    try { await replaceStore.each(parsed.opts, async (rows) => { res.write(rows.map(replaceCand.listCsvRow).join('')); }); } catch (e) {
      console.error('[admin] replace csv error:', e && e.message);
    }
    res.end();
  }));
  // 営業管理取込用CSV(Shift_JIS・11列)。営業管理に未登録の店だけ。「出力済みにする」を選んだときだけ promoted_at を付ける(POST)
  router.post('/replace/promote.csv', wrap(async (req, res) => {
    const parsed = replaceCand.parseQuery(req.body);
    if (parsed.error) return res.status(400).type('text/plain').send(parsed.error);
    const { HEADERS, rowToCsv, isNoPhone } = require('../cli/warehouse-promote');
    const wh = require('./warehouse');
    const mark = ['1', 'on', 'true'].includes(String(Array.isArray(req.body.mark) ? req.body.mark[req.body.mark.length - 1] : req.body.mark || '').toLowerCase());
    const ids = [];
    let noPhone = 0; // 電話番号なしで除外した件数(固定条件。出力せず promoted_at も付けない)
    const chunks = [wh.encodeShiftJis(HEADERS.map((h) => h).join(',') + '\r\n')];
    try {
      await replaceStore.each(parsed.opts, async (rows) => {
        chunks.push(wh.encodeShiftJis(rows.map((r) => { if (isNoPhone(r.phone)) { noPhone++; return ''; } ids.push(r.id); return rowToCsv(r); }).join('')));
      }, { onlyNotInStoc: true });
      if (mark && ids.length) await replaceStore.mark(ids);
    } catch (e) {
      console.error('[admin] replace promote csv error:', e && e.message);
      return res.status(500).type('text/plain').send('CSVを作れませんでした。');
    }
    res.set({ 'Content-Type': 'text/csv; charset=Shift_JIS', 'Content-Disposition': `attachment; filename="replace_promote_${stamp(now())}.csv"`, 'X-Excluded-No-Phone': String(noPhone) });
    res.send(Buffer.concat(chunks));
  }));

  // ===== 御社専用ページの一覧(閲覧・申込) =====
  router.get('/pages', wrap(async (req, res) => {
    const filter = ['all', 'viewed', 'human', 'lead', 'optout'].includes(req.query.filter) ? req.query.filter : 'all';
    let data = { rows: [], counts: null }, error = null;
    try { data = await listPages({ filter, limit: 200 }); } catch (e) {
      console.error('[admin] pages list error:', e && e.message);
      error = '専用ページの一覧を読み込めませんでした。sql/warehouse_migrate_006.sql を適用したか、倉庫のデータベース接続(WH_DB_*)を確認してください。';
    }
    const baseUrl = require('./pageCore').baseUrl();
    await page(req, res, 'pages', { nav: 'pages', error, filter, rows: data.rows, counts: data.counts, variants: data.variants || [], pageBase: baseUrl });
  }));

  // ===== 見本ページ(営業提案用。作成・一覧・編集・写真) =====
  require('./adminSamples').register(router, { BASE, page, wrap, csrfOk, now, stamp, sampleStore: deps.sampleStore, sampleExportDir: deps.sampleExportDir });

  // ===== 夜間フォーム探し =====
  async function nightPage(req, res, extra = {}, status = 200) {
    let sched = null, error = extra.error || null;
    try {
      sched = await nightStore.schedule(); // 設定の表を読むだけ(軽い)。進み具合は保存済みの集計を使う
    } catch (e) {
      console.error('[admin] night settings error:', e && e.message);
      if (!error) error = '夜間フォーム探しの設定を読み込めませんでした。sql/warehouse_migrate_009.sql を適用したか、倉庫のデータベース接続(WH_DB_*)を確認してください。';
    }
    const snap = await readSnapshot('night', '夜間フォーム探しの件数を読み込めませんでした。sql/warehouse_migrate_009.sql を適用したか、倉庫のデータベース接続(WH_DB_*)を確認してください。');
    await page(req, res, 'night', { nav: 'night', sched, stats: snap.stats.ok ? snap.stats : null, statsMessage: snap.stats.ok ? null : snap.stats.message, statsInfo: { ...snap.info, back: 'night' }, rulesCount: rulesCounter.get(), ...extra, error }, status);
  }
  router.get('/night', wrap((req, res) => nightPage(req, res)));
  router.post('/night/settings', wrap(async (req, res) => {
    const r = parseNightForm(req.body || {});
    if (r.error) return nightPage(req, res, { error: r.error, form: req.body || {} }, 400);
    try { await nightStore.save(r.values); } catch (e) {
      console.error('[admin] night settings save error:', e && e.message);
      return nightPage(req, res, { error: '設定を保存できませんでした。sql/warehouse_migrate_009.sql を適用したか確認してください。', form: req.body || {} }, 500);
    }
    await nightPage(req, res, { notice: '夜間の時間帯を保存しました(動いているプロセスには30秒ほどで反映されます)。' });
  }));

  // ===== 営業管理とつなぐ =====
  router.get('/link', wrap((req, res) => page(req, res, 'link', { nav: 'link' })));
  router.post('/link', wrap(async (req, res) => {
    const r = startImportJob({ title: '営業管理とつなぐ', args: ['cli/warehouse-import.js', '--link-only', '--carry-forms'] });
    if (!r.ok) return page(req, res, 'link', { nav: 'link', error: r.message, runningId: r.runningId }, 409);
    res.redirect(303, `${BASE}/jobs/${r.id}`);
  }));

  // ===== 作業の様子 =====
  function jobView(j) {
    const v = { ...j };
    v.downloadUrl = j.status === 'success' && j.meta && exportExists(j.meta.exportFile) ? `${BASE}/exports/${j.meta.exportFile}` : null;
    v.exportFile = j.meta ? j.meta.exportFile || null : null;
    v.groupDir = j.status === 'success' && j.meta && j.meta.groupDir && readGroupDir(j.meta.groupDir) ? j.meta.groupDir : null;
    v.singleDir = j.status === 'success' && j.meta && j.meta.singleDir && readGroupDir(j.meta.singleDir) ? j.meta.singleDir : null;
    v.importSummary = j.meta && j.meta.uploadDir ? parseImportSummary(j.log) : null; // 取り込みの作業だけ
    return v;
  }
  router.get('/jobs/:id', wrap(async (req, res) => {
    const j = jobs.get(req.params.id);
    if (!j) return page(req, res, 'dashboard', { nav: 'status', stats: await getStats(), jobs: jobs.list().slice(0, 10), error: 'その作業の記録が見つかりません(サーバーを再起動すると消えます)。' }, 404);
    const jv = jobView(j);
    await page(req, res, 'job', { nav: '', job: jv, groupView: jv.groupDir ? groupView(jv.groupDir) : null, singleView: jv.singleDir ? singleView(jv.singleDir) : null });
  }));
  router.get('/jobs/:id/json', (req, res) => {
    const j = jobs.get(req.params.id);
    if (!j) return res.status(404).json({ error: 'not found' });
    res.json(jobView(j));
  });

  // ===== 書き出したCSVのダウンロード =====
  router.get('/exports/:file', (req, res) => {
    const name = req.params.file;
    if (!EXPORT_NAME.test(name)) return res.status(404).type('text/plain').send('Not Found');
    const full = path.join(exportDir, name);
    if (path.dirname(full) !== exportDir) return res.status(404).type('text/plain').send('Not Found');
    let st;
    try { st = fs.lstatSync(full); } catch { return res.status(404).type('text/plain').send('Not Found'); }
    if (!st.isFile()) return res.status(404).type('text/plain').send('Not Found');
    res.set({
      // 診断結果(b2b_scan_*)・電話営業リスト(phone_list_*)はUTF-8(BOM付き)、取り出しCSVはShift_JIS
      'Content-Type': name.startsWith('b2b_scan_') || name.startsWith('phone_list_') ? 'text/csv; charset=UTF-8' : 'text/csv; charset=Shift_JIS',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Content-Length': String(st.size),
    });
    fs.createReadStream(full).on('error', () => res.destroy()).pipe(res);
  });

  // グループ別の本文・宛先CSV: exports/b2b_<日時>/<決まった名前>
  router.get('/exports/:dir/:file', (req, res) => {
    const { dir: dirName, file: name } = req.params;
    const nf = () => res.status(404).type('text/plain').send('Not Found');
    if (!GROUP_DIR.test(dirName) || !(GROUP_FILE.test(name) || SINGLE_FILE.test(name))) return nf();
    if (COUNT_DIR.test(dirName) && !COUNT_FILE.test(name)) return nf(); // 件数確認のフォルダは集計ファイルしか渡さない
    const dir = path.join(exportDir, dirName);
    const full = path.join(dir, name);
    if (path.dirname(dir) !== exportDir || path.dirname(full) !== dir) return nf();
    let st;
    try { if (!fs.lstatSync(dir).isDirectory()) return nf(); st = fs.lstatSync(full); } catch { return nf(); }
    if (!st.isFile()) return nf();
    res.set({
      'Content-Type': name.endsWith('.csv') ? 'text/csv; charset=UTF-8' : name.endsWith('.json') ? 'application/json; charset=UTF-8' : 'text/plain; charset=UTF-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Content-Length': String(st.size),
    });
    fs.createReadStream(full).on('error', () => res.destroy()).pipe(res);
  });

  // ===== エラー処理(内部の詳細は画面に出さない) =====
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    console.error('[admin] error:', err && err.message);
    if (res.headersSent) return res.end();
    res.status(500).type('text/plain').send('エラーが発生しました。');
  });

  app.use('/admin', (req, res, next) => { if (!req.path.startsWith('/warehouse')) return res.status(404).type('text/plain').send('Not Found'); next(); });
  app.use(BASE, router);
  return { enabled: true, uploadDir, exportDir, jobs, statsRefresher, rulesCounter };
}

module.exports = {
  parseNightForm, parseImportSummary, registerAdminWarehouse, clientIp, buildScoreScanArgs, buildPromoteArgs, buildB2bScanArgs, buildListOnlyArgs, buildPhoneListArgs, buildStocSentScanArgs, sanitizeFileName, extractZip, assertSafeEntryName, EXPORT_NAME, GROUP_DIR, GROUP_FILE, SINGLE_FILE, DEFAULT_MAIN_CATEGORY, IMPORT_PATTERN };
