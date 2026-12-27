'use strict';
/**
 * 一括診断(問い合わせ営業用)
 * node cli/batch-scan.js --in list.tsv --out result.csv [--group-out dir | --single-out dir [--dry-run-stoc] [--with-page] (b2bのみ。--outは省略可)] [--concurrency 5] [--limit N] [--template west|east|auto|b2b] [--resume]
 * 入力は TSV/CSV(UTF-8 または Shift_JIS。warehouse-promote の11列CSVもそのまま使える)。
 * グループ本文の差し込みタグ: --merge-tags '{"会社名":"%company%","ドメイン":"%domain%"}' (省略時は outreach-config.json の「差し込みタグ」)
 * 倉庫から直接: node cli/batch-scan.js --source warehouse --prefecture 兵庫県 --main-category 製造,建設 [--exclude-large|--small-only]
 *              [--form-found] --template b2b --out result.csv   (WH_DB_* が必要)
 * 営業管理の送信成功済みの店から(業種不問): node cli/batch-scan.js --source stoc-sent --template b2b --single-out dir (--prefecture 兵庫県,大阪府 | --nationwide) [--category-like a,b] [--exclude-category-like 病院] [--min-days-since-sent 14] [--limit N]
 * 倉庫から直接送る(営業管理に入れない): node cli/batch-scan.js --source warehouse --template b2b --single-out dir --direct --prefecture 大阪府,京都府 [--min-days-since-sent-wh 30] [--dry-run] [--limit N]
 *   専用ページ付き(--with-page を含む)。バッチは倉庫の送信履歴(stoc_master.webdock_sends)に記録し、営業管理(stoc_sales)へは書かない(読むだけ)。
 *   兵庫・岡山・徳島・香川・愛媛・高知は対象外(営業管理経由に限る)。--dry-run は倉庫にも何も書かない試し(sql/warehouse_migrate_010.sql が必要)。
 * B2B(建設・製造向け): --template b2b [--subject 1|2|3] [--max-chars N]
 * 御社専用ページ(単一本文のみ): --single-out dir --with-page  会社ごとの専用ページ(/r/<token>)を作り、CSVの4列目にそのURLを入れる(sql/warehouse_migrate_006.sql が必要)
 */
const fs = require('fs');
const path = require('path');
const { JUDGE, pickFinding, shouldSend, regionOf, fillTemplate, loadTemplates, buildB2bMessage } = require('../src/outreach');
const wh = require('../src/warehouse');
const { writeGroupFiles } = require('../src/outreachGroups');
const EX = require('../src/exclusions');
const { siteHostOf } = require('../src/siteHost');

const SCAN_TIMEOUT_MS = 45000;

const COLUMNS = ['store_id', '店名', '都道府県', '業種', 'URL', 'ドメイン', '判定', '点数', '証明書', 'https転送', '暗号方式',
  'ヘッダー', 'Cookie', '混在', 'CMS露出', 'JSライブラリ', '外部スクリプト', 'なりすまし対策', '指摘種別', '指摘', '困ること',
  '送信推奨', '本文', 'エラー', '診断日時'];
// B2Bモードだけ末尾に足す列
const B2B_COLUMNS = ['業種区分', '件名', '本文文字数', '短縮本文', '使用本文', '問い合わせURL', '画像認証', '営業お断り', '電話番号', '住所', 'stoc_store_id'];
// 既存の列順を変えないため、PHP関連は最後に足す(PHPの判定と、表示されていた版)
const PHP_COLUMNS = ['PHP', 'PHP版'];
const ITEM_KEYS = ['cert', 'https_redirect', 'tls_version', 'headers', 'cookies', 'mixed', 'cms', 'js_libs', 'ext_scripts', 'mail'];

const ALIASES = {
  store_id: ['store_id', 'id', '店舗id'],
  name: ['name', '店名', '会社名', 'shop_name', '屋号'],
  url: ['url', 'website_url', 'ウェブサイト', '登録url'],
  prefecture: ['prefecture', '都道府県'],
  category: ['category', '業種'],
  phone: ['phone', '電話番号', '電話'],
  stoc: ['stoc_store_id', 'stoc_id'], // 営業管理(STOC)の店舗ID。--single-out のとき必須
  address: ['address', '住所', 'address_raw'], // 都道府県の列がないとき、先頭の都道府県名から補う
};

/* ---------- CSV/TSV ---------- */

function parseDelimited(text, delim) {
  const rows = [];
  let row = [], field = '', inQ = false, i = 0;
  const s = String(text).replace(/^﻿/, '');
  while (i < s.length) {
    const c = s[i];
    if (inQ) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === '') { inQ = true; i++; continue; }
    if (c === delim) { row.push(field); field = ''; i++; continue; }
    if (c === '\r' || c === '\n') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = ''; i++; continue;
    }
    field += c; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

function parseInput(text) {
  const s = String(text).replace(/^﻿/, '');
  const firstLine = s.split(/\r?\n/, 1)[0] || '';
  const delim = firstLine.includes('\t') ? '\t' : ',';
  const table = parseDelimited(s, delim);
  if (!table.length) return [];
  const header = table[0].map((h) => h.trim().toLowerCase());
  const idx = {};
  for (const [canon, names] of Object.entries(ALIASES)) {
    idx[canon] = header.findIndex((h) => names.includes(h));
  }
  const cell = (r, k) => {
    if (idx[k] < 0) return '';
    const v = (r[idx[k]] || '').trim();
    return v === 'NULL' ? '' : v;
  };
  return table.slice(1).map((r) => ({
    store_id: cell(r, 'store_id'), name: cell(r, 'name'), url: cell(r, 'url'),
    prefecture: cell(r, 'prefecture') || wh.prefectureOf(cell(r, 'address')) || '', category: cell(r, 'category'),
    phone: cell(r, 'phone'), address: cell(r, 'address'), stocStoreId: cell(r, 'stoc'),
  }));
}

/** 入力ファイルの中身(Buffer)を読む。UTF-8でなければ Shift_JIS として読む */
function parseInputBuffer(buf) {
  return parseInput(wh.decodeBuffer(buf));
}

/* ---------- 倉庫から読む ---------- */

function likeEsc(c) { return '%' + String(c).replace(/[\\%_]/g, '\\$&') + '%'; }

/** 営業管理(STOC)のDB名。warehouse-import の linkStep と同じく既定は stoc_sales(STOC_DB_NAME で上書き可) */
function stocDbName() {
  const n = process.env.STOC_DB_NAME || 'stoc_sales';
  if (!/^[A-Za-z0-9_]+$/.test(n)) throw new Error('STOC_DB_NAME が不正です: ' + n);
  return n;
}

/**
 * クレーム登録済みの店を「除外する」ための条件(営業管理 CallVocabulary::notClaimSqlFor と同じ定義)。
 * 倉庫の stoc_store_id が NULL(営業管理に未登録)の行は対象外=通す。
 * 返す2つ: notClaim(NOT EXISTS ...: 通す条件) / isClaim(EXISTS ...: 除外される条件。件数表示用)
 */
function claimConditions({ storeFlags = false, db = stocDbName() } = {}) {
  const parts = [`EXISTS (SELECT 1 FROM ${db}.sales_logs clm WHERE clm.store_id = stoc_store_id AND clm.deleted_at IS NULL AND clm.call_result = 'クレーム')`];
  if (storeFlags) parts.push(`EXISTS (SELECT 1 FROM ${db}.store_flags f WHERE f.store_id = stoc_store_id AND f.flag = 'クレーム' AND f.cleared_at IS NULL)`);
  return {
    isClaim: 'stoc_store_id IS NOT NULL AND (' + parts.join(' OR ') + ')',
    notClaim: parts.map((x) => 'NOT ' + x),
  };
}

/** WH_DB_USER 等から GRANT 文を作る(未設定なら 'stoc_wh'@'localhost') */
function grantStatements(env = process.env, db = stocDbName()) {
  const user = env.WH_DB_USER || 'stoc_wh';
  const host = env.WH_DB_HOST;
  const h = !host || host === '127.0.0.1' || host === '::1' ? 'localhost' : host;
  return [`GRANT SELECT ON ${db}.sales_logs TO '${user}'@'${h}';`, `GRANT SELECT ON ${db}.store_flags TO '${user}'@'${h}';`];
}

function claimPermissionMessage(db, cause, env = process.env) {
  return `クレーム登録店を除外するために ${db}.sales_logs / ${db}.store_flags を読む必要がありますが、倉庫DBユーザーに権限がありません(${cause})。\n`
    + 'クレーム除外なしで営業先リストを出すことはできないため、処理を中止しました。root で次を実行してください:\n'
    + grantStatements(env, db).join('\n');
}

/**
 * クレーム除外に必要なテーブルを読めるか確認し、store_flags の有無を返す。読めなければ中止(例外)。
 * store_flags は情報スキーマ(権限がない表は見えない)で調べ、見えないときは直接SELECTして「権限なし」と「表がない」を区別する。
 */
async function checkClaimAccess(pool, env = process.env) {
  const db = stocDbName();
  try {
    await pool.query(`SELECT 1 FROM ${db}.sales_logs LIMIT 1`);
  } catch (e) {
    throw Object.assign(new Error(claimPermissionMessage(db, e.message, env)), { claimCheck: true });
  }
  let storeFlags = false;
  try {
    const [r] = await pool.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [db, 'store_flags']);
    storeFlags = Number(r[0].n) > 0;
  } catch { /* 下の直接確認へ */ }
  if (!storeFlags) {
    try {
      await pool.query(`SELECT 1 FROM ${db}.store_flags LIMIT 1`);
      storeFlags = true;
    } catch (e) {
      // 1146 = 表がない(旧版の営業管理)→ sales_logs のみで判定。それ以外(権限なし等)は中止
      if (!(e && (e.errno === 1146 || e.code === 'ER_NO_SUCH_TABLE'))) {
        throw Object.assign(new Error(claimPermissionMessage(db, e.message, env)), { claimCheck: true });
      }
    }
  }
  return { storeFlags, db };
}

function warehouseWhere(a, { noSalesCol, storeFlags } = {}) {
  const where = ["website_url IS NOT NULL AND website_url <> ''",
    "(business_status IS NULL OR (business_status NOT LIKE '%閉業%' AND business_status NOT LIKE '%閉店%'))"];
  const params = [];
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const prefs = list(a.prefecture);
  if (prefs.length) { where.push('prefecture IN (?)'); params.push(prefs); }
  const cats = list(a.mainCategory);
  if (cats.length) {
    where.push('(' + cats.map(() => 'category_main LIKE ?').join(' OR ') + ')');
    for (const c of cats) params.push(likeEsc(c));
  }
  if (a.smallOnly) where.push("size_class = 'small'");
  else if (a.excludeLarge) where.push("(size_class IS NULL OR size_class <> 'large')");
  if (a.formFound) where.push("form_status = 'url_found'");
  // 送信用の文面を作るので、フォームがある店は「営業お断りの記載なし」と確認済み(=0)のものだけにする。
  // 未確認(NULL: 取得失敗・robots除外など)は送らない。find-forms --no-sales-only で確認できる。
  if (noSalesCol) where.push(a.formFound ? 'form_no_sales = 0' : '(form_no_sales IS NULL OR form_no_sales = 0)');
  return { where, params };
}

/**
 * --source warehouse の検索SQL。noSalesCol=true なら form_no_sales 列も読み、営業お断りの店を外す。
 * クレーム登録店の除外(NOT EXISTS)は常に付ける。storeFlags=true なら store_flags の「クレーム」フラグも見る。
 */
function buildWarehouseQuery(a, { noSalesCol, storeFlags } = {}) {
  const { where, params } = warehouseWhere(a, { noSalesCol, storeFlags });
  where.push(...claimConditions({ storeFlags }).notClaim);
  let sql = `SELECT id AS store_id, stoc_store_id, name, website_url AS url, prefecture, category_main AS category, form_url, form_captcha, phone, address_raw${noSalesCol ? ', form_no_sales' : ''}, cid, place_id, gmap_url
FROM stoc_master.shops WHERE ${where.join(' AND ')}
ORDER BY review_count IS NULL, review_count DESC, id`;
  if (a.limit > 0) { sql += '\nLIMIT ?'; params.push(a.limit); }
  return { sql, params };
}

/** 「クレーム登録で除外」の件数SQL(他の絞り込みは同じで、クレーム条件だけ反対。LIMIT は付けない) */
function buildClaimExcludedCountQuery(a, { noSalesCol, storeFlags } = {}) {
  const { where, params } = warehouseWhere(a, { noSalesCol, storeFlags });
  where.push(claimConditions({ storeFlags }).isClaim);
  return { sql: `SELECT COUNT(*) AS n FROM stoc_master.shops WHERE ${where.join(' AND ')}`, params };
}

/**
 * 倉庫から選ぶ(SQLの絞り込み + クレーム除外)。--limit は診断前の除外(送信済み・チェーン・除外ドメイン)のあとに数えたいので、ここでは付けない。
 * 戻り: { rows, claimExcluded, chain:{hosts:Set, available} }。chain は「同じサイトのホスト名を3店舗以上が使っている」ホスト名の集合
 */
async function loadWarehouseRows(a) {
  try { require('dotenv').config(); } catch { /* なくても動く */ }
  const { createWarehousePool } = require('./find-forms');
  const pool = createWarehousePool();
  try {
    const noSalesCol = await wh.columnExists(pool, 'shops', 'form_no_sales');
    if (!noSalesCol) console.error('警告: shops.form_no_sales 列がないため「営業お断り」の除外ができません。先に sql/warehouse_migrate_004.sql を適用してください。');
    // クレーム除外は必須。読めなければここで例外(黙ってスキップしない)
    const { storeFlags } = await checkClaimAccess(pool);
    const q = buildWarehouseQuery({ ...a, limit: 0 }, { noSalesCol, storeFlags });
    const [rows] = await pool.query(q.sql, q.params);
    const cq = buildClaimExcludedCountQuery(a, { noSalesCol, storeFlags });
    const [[cr]] = await pool.query(cq.sql, cq.params);
    const mapped = rows.map((r) => ({
      store_id: String(r.store_id), name: r.name || '', url: r.url || '', prefecture: r.prefecture || '', category: r.category || '',
      formUrl: r.form_url || '', captcha: r.form_captcha === null || r.form_captcha === undefined ? '' : (Number(r.form_captcha) ? 'あり' : 'なし'),
      noSales: Number(r.form_no_sales) === 1 ? 'あり' : '',
      phone: r.phone || '', address: r.address_raw || '', cid: r.cid ? String(r.cid) : '', placeId: r.place_id || '', gmapUrl: r.gmap_url || '', stocStoreId: r.stoc_store_id === null || r.stoc_store_id === undefined ? '' : String(r.stoc_store_id),
    }));
    // チェーン判定: 候補のホスト名ごとに、倉庫全体(全都道府県)での店舗数を数える
    const chain = await EX.loadChainHosts(pool, mapped.map((r) => siteHostOf(r.url)), { columnExists: wh.columnExists });
    return { rows: mapped, claimExcluded: Number(cr.n), chain };
  } finally { await pool.end(); }
}

/**
 * 診断前の除外をまとめて行う(送信済み・送信予定 → 除外ドメイン指定 → チェーン・共通ドメイン)→ そのあと --limit。
 * ctx: { resendSet, excludeList, chainHosts }。戻り: { rows, counts }
 */
function selectForScan(rows, ctx, limit = 0) {
  const r = EX.applyPreScanExclusions(rows, ctx);
  return { rows: limit > 0 ? r.rows.slice(0, limit) : r.rows, counts: r.counts };
}

function csvField(v) {
  const s = v === undefined || v === null ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function csvLine(values) { return values.map(csvField).join(',') + '\r\n'; }

/* ---------- 診断 ---------- */

async function scanOne(url) {
  const { fetchHomepage, withHttpProbe } = require('../src/safeFetch');
  const { runChecks } = require('../src/checks');
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(Object.assign(new Error('タイムアウトしました。'), { userSafe: true })), SCAN_TIMEOUT_MS);
  });
  try {
    return await Promise.race([(async () => runChecks(await withHttpProbe(await fetchHomepage(url))))(), timeout]);
  } finally { clearTimeout(timer); }
}

function domainOf(url) {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
}

function jstNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

function readDoneIds(file) {
  if (!fs.existsSync(file)) return new Set();
  const table = parseDelimited(fs.readFileSync(file, 'utf8'), ',');
  if (!table.length) return new Set();
  const i = table[0].indexOf('store_id');
  const set = new Set();
  if (i >= 0) for (const r of table.slice(1)) if (r[i]) set.add(r[i]);
  return set;
}

/** PHPの版を隠しているだけの要確認(noScore)か。点数に入れないので判定欄は「—」にする */
function phpNoScore(rec) {
  const r = (rec.results || []).find((x) => x.key === 'php');
  return !!(r && r.noScore);
}

/** 表示されていたPHPの版(X.Y.Z)。判定が出ていなければ空 */
function phpVerOf(rec) {
  const r = (rec.results || []).find((x) => x.key === 'php');
  const v = r && r.status !== 'unknown' ? require('../src/phpVersions').parsePhpVersion(r.evidence) : null;
  return v ? v.text : '';
}

/* ---------- バッチ本体 ---------- */

let stopRequested = false;

async function runBatch({ rows, scan, out, templates, concurrency = 5, templateMode = 'auto', resume = false, isStopped, log, subject, maxChars = 0 }) {
  const b2b = templateMode === 'b2b';
  const columns = [...(b2b ? [...COLUMNS, ...B2B_COLUMNS] : COLUMNS), ...PHP_COLUMNS];
  const say = log || ((m) => process.stderr.write(m + '\n'));
  const jsonl = out + '.jsonl';
  const exists = fs.existsSync(out) && fs.statSync(out).size > 0;
  const done = resume && exists ? readDoneIds(out) : new Set();
  if (resume && exists) {
    if (!fs.existsSync(jsonl)) fs.writeFileSync(jsonl, '');
  } else {
    fs.writeFileSync(out, '﻿' + csvLine(columns));
    fs.writeFileSync(jsonl, '');
  }
  const todo = rows.filter((r) => !(r.store_id && done.has(r.store_id)));
  const total = todo.length;
  const cache = new Map(); // domain -> Promise<{scanResult}|{error}>
  const stats = { total, done: 0, send: 0, errors: 0, skipped: rows.length - total };
  const started = Date.now();
  let next = 0;

  async function check(url) {
    try { return { res: await scan(url) }; }
    catch (e) { return { error: e && e.userSafe ? e.message : '診断できませんでした' }; }
  }

  const seqOf = new Map(todo.map((r, i) => [r, i]));

  async function processRow(row) {
    const rec = { ...row, domain: '', grade: '', score: '', results: null, error: '', findingType: '', 指摘: '', 困ること: '', send: false, body: '', b2b: null, reason: '' };
    let url = row.url;
    if (!url) rec.error = 'URLなし';
    else {
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'https://' + url;
      try { rec.domain = domainOf(url); } catch (_) { rec.error = 'URLが不正です'; }
    }
    if (!rec.error) {
      if (!cache.has(rec.domain)) cache.set(rec.domain, check(url));
      const r = await cache.get(rec.domain);
      if (r.error) rec.error = r.error;
      else {
        const { results, grade, score } = r.res;
        rec.results = results; rec.grade = grade; rec.score = score;
        if (b2b) {
          // 件名の巡回は store_id(数字なら)、なければ処理順。どちらでも同じ入力なら同じ結果
          const idNum = /^\d+$/.test(String(row.store_id || '')) ? Number(row.store_id) : seqOf.get(row);
          rec.b2b = buildB2bMessage(templates, {
            name: row.name, category: row.category, domain: rec.domain, results, scannedAt: new Date(), seq: idNum, subjectNo: subject, maxChars,
          });
          rec.findingType = rec.b2b.findingType; rec['指摘'] = rec.b2b.指摘; rec['困ること'] = rec.b2b.困ること;
          rec.send = rec.b2b.send; rec.reason = rec.b2b.reason; rec.body = rec.b2b.body;
        } else {
        rec.findingType = pickFinding(results) || '';
        rec.send = shouldSend(grade, rec.findingType);
        const f = (templates.findings || {})[rec.findingType];
        if (f) { rec['指摘'] = f['指摘']; rec['困ること'] = f['困ること']; }
        if (rec.send) {
          const region = templateMode === 'west' || templateMode === 'east' ? templateMode : regionOf(row.prefecture);
          rec.body = fillTemplate(templates[region], {
            ...(templates.config || {}), 会社名: row.name, ドメイン: rec.domain, 指摘: rec['指摘'], 困ること: rec['困ること'],
          });
        }
        }
      }
    }
    rec.scannedAt = jstNow();
    const byKey = {};
    const noScoreKeys = new Set();
    for (const x of rec.results || []) { byKey[x.key] = x.status; if (x.noScore) noScoreKeys.add(x.key); }
    // 点数に入れない項目(版不明・見つからない等)は判定欄を「—」にする
    const items = ITEM_KEYS.map((k) => (byKey[k] ? (noScoreKeys.has(k) ? '—' : JUDGE[byKey[k]]) : ''));
    let sendCell = rec.send ? 'はい' : 'いいえ';
    let extra = [];
    if (b2b) {
      if (!rec.send) sendCell = '送らない' + (rec.error ? ':診断できず' : rec.reason ? ':' + rec.reason : '');
      const m = rec.b2b;
      extra = [m ? m.industry : '', m ? m.subject : '', m ? m.length : '', m ? m.shortBody : '', m ? m.use : '',
        row.formUrl || '', row.captcha || '', row.noSales || '', row.phone || '', row.address || '', row.stocStoreId || ''];
    }
    fs.appendFileSync(out, csvLine([
      row.store_id, row.name, row.prefecture, row.category, row.url, rec.domain, rec.grade, rec.score, ...items,
      rec.findingType, rec['指摘'], rec['困ること'], sendCell, rec.body, rec.error, rec.scannedAt, ...extra,
      byKey.php ? (phpNoScore(rec) ? '—' : JUDGE[byKey.php]) : '', phpVerOf(rec),
    ]));
    fs.appendFileSync(jsonl, JSON.stringify({
      store_id: row.store_id, name: row.name, prefecture: row.prefecture, category: row.category, url: row.url, domain: rec.domain,
      grade: rec.grade, score: rec.score, findingType: rec.findingType, send: rec.send, error: rec.error, scannedAt: rec.scannedAt,
      results: rec.results,
    }) + '\n');
    stats.done++;
    if (rec.send) stats.send++;
    if (rec.error) stats.errors++;
    if (stats.done % 20 === 0) {
      const mins = Math.ceil(((Date.now() - started) / stats.done) * (total - stats.done) / 60000);
      say(`[${stats.done}/${total}] 送信推奨 ${stats.send}件 / エラー ${stats.errors}件 / 残り約${mins}分`);
    }
  }

  async function worker() {
    while (next < todo.length && !stopRequested && !(isStopped && isStopped())) {
      await processRow(todo[next++]);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return stats;
}

/**
 * 診断の記録(<out>.jsonl)から、店(倉庫の store_id)ごとの診断項目を読む。専用ページに載せる項目(key,title,status,summary,remedy)だけにする。
 * 同じ店の行が複数あれば(--resume)後のものを使う。
 */
function loadResultsByStore(jsonlFile) {
  const map = new Map();
  if (!fs.existsSync(jsonlFile)) return map;
  const { summarizeFindings } = require('../src/pages');
  for (const line of fs.readFileSync(jsonlFile, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j && j.store_id !== undefined && Array.isArray(j.results)) map.set(String(j.store_id), summarizeFindings(j.results));
    } catch { /* 壊れた行は読み飛ばす */ }
  }
  return map;
}

/* ---------- CLI ---------- */

function parseArgs(argv) {
  const a = { concurrency: 5, template: 'auto', resume: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--in') a.in = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--concurrency') a.concurrency = parseInt(argv[++i], 10) || 5;
    else if (k === '--limit') a.limit = parseInt(argv[++i], 10);
    else if (k === '--template') a.template = argv[++i];
    else if (k === '--group-out') a.groupOut = argv[++i];
    else if (k === '--single-out') a.singleOut = argv[++i];
    else if (k === '--dry-run-stoc') a.dryRunStoc = true;
    else if (k === '--with-page') a.withPage = true;
    else if (k === '--merge-tags') a.mergeTags = argv[++i];
    else if (k === '--resume') a.resume = true;
    else if (k === '--source') a.source = argv[++i];
    else if (k === '--prefecture') a.prefecture = argv[++i];
    else if (k === '--main-category') a.mainCategory = argv[++i];
    else if (k === '--exclude-large') a.excludeLarge = true;
    else if (k === '--small-only') a.smallOnly = true;
    else if (k === '--form-found') a.formFound = true;
    else if (k === '--subject') a.subject = parseInt(argv[++i], 10);
    else if (k === '--max-chars') a.maxChars = parseInt(argv[++i], 10) || 0;
    else if (k === '--nationwide') a.nationwide = true;
    else if (k === '--category-like') a.categoryLike = argv[++i];
    else if (k === '--exclude-category-like') a.excludeCategoryLike = argv[++i];
    else if (k === '--min-days-since-sent') a.minDaysSinceSent = parseInt(argv[++i], 10);
    else if (k === '--direct') a.direct = true;
    else if (k === '--no-scan') a.noScan = true;
    else if (k === '--param3-shop-id') a.param3ShopId = true; // お店発見伝用: [param3] に店IDを入れる(送信リストだけ作るときだけ)
    else if (k === '--only-failed') a.onlyFailed = true; // 再送用: 前に送れなかった店だけでリストを作る(--direct のときだけ)
    else if (k === '--min-days-since-sent-wh') a.minDaysSinceSentWh = parseInt(argv[++i], 10);
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--count-only') { a.countOnly = true; a.dryRun = true; } // 件数だけ数える(送信用CSVも作らず、倉庫にも書かない)
  }
  if (a.direct && !a.noScan) a.withPage = true; // 倉庫から直接は専用ページ付きだけ(--no-scan の送信リストだけは診断も専用ページもなし)
  return a;
}

/**
 * --direct の引数の検査(診断どころかDBに触る前に止める)。問題があればメッセージ、なければ null。
 * 対象外の県(兵庫・岡山・徳島・香川・愛媛・高知)が含まれていたらエラー。県を指定しないと全県になり対象外の県が含まれるので、--prefecture は必須。
 */
function directArgsError(a) {
  if (!String(a.prefecture || '').trim()) return '--direct には --prefecture が必要です(県を指定しないと対象外の県が含まれます)。';
  return require('../src/warehouseSends').directPrefectureError(a.prefecture);
}

/** --no-scan(診断なし・送信リストだけ)は --direct と一緒のときだけ。問題があればメッセージ、なければ null */
function noScanArgsError(a) {
  if (a.noScan && !a.direct) return '--no-scan は --direct と一緒のときだけ使えます。';
  if (a.countOnly && !(a.direct && a.noScan)) return '--count-only は --direct --no-scan と一緒のときだけ使えます。';
  if (a.param3ShopId && !(a.direct && a.noScan)) return '--param3-shop-id は --direct --no-scan(送信リストだけ作る)と一緒のときだけ使えます。';
  if (a.onlyFailed && !a.direct) return '--only-failed は --direct(倉庫から直接)と一緒のときだけ使えます。';
  return null;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const fromWh = a.source === 'warehouse';
  const fromStoc = a.source === 'stoc-sent';
  // --group-out(b2bのみ)があれば --out は省略可。省略時は <group-out>/scan_all.csv に全件の診断結果を書く
  if (a.groupOut && !a.out && a.template === 'b2b') a.out = path.join(a.groupOut, 'scan_all.csv');
  if (a.singleOut && !a.out && a.template === 'b2b') a.out = path.join(a.singleOut, 'scan_all.csv');
  if ((!a.in && !fromWh && !fromStoc) || !a.out || (a.groupOut && a.template !== 'b2b') || (a.singleOut && (a.template !== 'b2b' || a.groupOut)) || (a.dryRunStoc && !a.singleOut) || (a.withPage && !a.singleOut) || !['west', 'east', 'auto', 'b2b'].includes(a.template) || (a.source && !fromWh && !fromStoc)
    || (a.subject !== undefined && !(a.subject >= 1 && a.subject <= 3))
    || (fromStoc && (a.template !== 'b2b' || !a.singleOut || a.in)) // stoc-sent は b2b の単一本文(--single-out)だけ
    || (fromStoc && !a.nationwide && !String(a.prefecture || '').trim()) // 全国は --nationwide を明示(うっかり全国で動かさない)
    || (fromStoc && a.nationwide && String(a.prefecture || '').trim())
    || (a.minDaysSinceSent !== undefined && !(Number.isInteger(a.minDaysSinceSent) && a.minDaysSinceSent >= 0 && a.minDaysSinceSent <= 3650))
    // 倉庫から直接: --source warehouse --template b2b --single-out と一緒のときだけ。試し(--dry-run)は --direct のときだけ。
    // 倉庫の送信履歴で外す日数(--min-days-since-sent-wh)は --direct と、営業管理経由の --single-out で使う
    || (a.direct && (!fromWh || a.template !== 'b2b' || !a.singleOut || a.groupOut || a.dryRunStoc))
    || (a.dryRun && !a.direct)
    || noScanArgsError(a)
    || (a.minDaysSinceSentWh !== undefined && (!(a.direct || a.singleOut) || !(Number.isInteger(a.minDaysSinceSentWh) && a.minDaysSinceSentWh >= 0 && a.minDaysSinceSentWh <= 3650)))) {
    console.error('使い方: node cli/batch-scan.js (--in list.tsv | --source warehouse --prefecture 兵庫県 [--main-category 製造,建設] [--exclude-large|--small-only] [--form-found])\n'
      + '        --out result.csv [--group-out dir | --single-out dir [--dry-run-stoc] [--with-page] (b2bのみ。--outは省略可)] [--concurrency 5] [--limit N] [--template west|east|auto|b2b] [--subject 1-3] [--max-chars N] [--resume]\n'
      + '        営業管理の送信成功済みの店から: --source stoc-sent --template b2b --single-out dir (--prefecture 兵庫県,大阪府 | --nationwide) [--category-like a,b] [--exclude-category-like 病院] [--min-days-since-sent 14] [--limit N]\n'
      + '        倉庫から直接(営業管理に入れない): --source warehouse --template b2b --single-out dir --direct --prefecture 大阪府,京都府 [--min-days-since-sent-wh 30] [--dry-run] [--limit N]\n'
      + '        診断なしで送信リストだけ(倉庫から直接。無料掲載の案内など): 上の倉庫から直接に --no-scan を付ける(--direct 必須。専用ページは作らない)\n'
      + '        再送用(倉庫から直接のときだけ): --only-failed を足すと、前に送れなかった店(送信履歴に失敗・スキップがあり成功がない店)だけでリストを作る。付けないときは、前に送れなかった店は外す\n'
      + '        お店発見伝用(送信リストだけ作るときだけ): --no-scan に --param3-shop-id を足すと、[param3] に評価・口コミの代わりに店ID(w123)が入る');
    process.exit(2);
  }
  const directErr = a.direct ? directArgsError(a) : null;
  if (directErr) { console.error('エラー: ' + directErr); process.exit(2); }
  let mergeTags;
  if (a.mergeTags !== undefined) {
    try {
      mergeTags = JSON.parse(a.mergeTags);
      if (!mergeTags || typeof mergeTags !== 'object' || Array.isArray(mergeTags) || !Object.values(mergeTags).every((v) => typeof v === 'string')) throw new Error('形式不正');
    } catch {
      console.error('--merge-tags は {"会社名":"%company%","ドメイン":"%domain%"} のようなJSONで指定してください。');
      process.exit(2);
    }
  }
  // 単一本文: STOC営業管理に書けるか、診断(数時間かかる)の前に確認する。書けなければここで中止
  let stocPool = null;
  if (a.singleOut) {
    try { require('dotenv').config(); } catch { /* なくても動く */ }
    stocPool = require('../src/stocBatch').createStocPool();
    try {
      if (a.direct) {
        // 倉庫から直接: 営業管理は読み取りだけ。倉庫の送信履歴・専用ページへの書き込みを確認する(--dry-run は倉庫にも書かないので読み取りだけ)
        await require('../src/warehouseSends').checkDirectAccess(stocPool, { dryRun: !!a.dryRun, omiseni: !!a.noScan, checkPages: a.noScan ? undefined : require('../src/pages').checkWarehousePageAccess });
      } else {
        await require('../src/stocBatch').checkStocAccess(stocPool, { readOnly: !!a.dryRunStoc });
        // 専用ページ版: ページの表と、STOCの見込み客・閲覧への書き込み権限も、診断の前に確認する(試しのときはページを作らないので確認しない)
        if (a.withPage && !a.dryRunStoc) await require('../src/pages').checkPageAccess(stocPool);
      }
    } catch (e) { await stocPool.end(); throw e; }
  }
  let rows;
  let directInfo = null; // --direct のとき { matchedByShop, reviewRows, days }
  const preExcluded = {};
  try {
    let loaded;
    if (fromWh) loaded = await loadWarehouseRows(a);
    else if (fromStoc) {
      // 営業管理の「送信成功済みの店」。クレーム除外に必要な権限を確認してから読む(読めなければ中止)
      const { storeFlags } = await checkClaimAccess(stocPool);
      const sc = await require('../src/stocSentSource').loadStocSentRows(stocPool, a, { storeFlags });
      console.error(`営業管理の送信成功済みの店: ${sc.total}件を選びました。`);
      loaded = { rows: sc.rows, claimExcluded: 0, chain: sc.chain, extraCounts: sc.counts };
    }
    else loaded = { rows: parseInputBuffer(fs.readFileSync(a.in)), claimExcluded: 0, chain: { hosts: new Set() } };
    if (loaded.claimExcluded) preExcluded[EX.REASON.claim] = loaded.claimExcluded;
    if (loaded.extraCounts) Object.assign(preExcluded, loaded.extraCounts);
    // 診断前の除外。--single-out のときは、すでにWEBドックで送った・送信予定の店(STOC営業管理のバッチ)も外す(二重送信防止。再送信のオプションはない)
    const ctx = { excludeList: EX.loadExcludeDomains(), chainHosts: loaded.chain.hosts };
    if (fromStoc) ctx.chainReason = require('../src/stocSentSource').REASON.chain;
    if (a.direct) {
      // 倉庫から直接。順序: ③倉庫の送信履歴 → ④倉庫の配信停止 → ⑤除外ドメイン・チェーン → ⑥〜⑧営業管理の店と照合(営業管理は読むだけ)→ そのあと --limit
      const WS = require('../src/warehouseSends');
      const SM = require('../src/stocMatch');
      const days = a.minDaysSinceSentWh === undefined ? WS.DEFAULT_MIN_DAYS_WH : a.minDaysSinceSentWh;
      ctx.whResendShopSet = await WS.loadWarehouseResendShopSet(stocPool, days);
      ctx.whOptOutShopSet = await WS.loadOptOutShopSet(stocPool);
      // 前に送れなかった店: ふだんは外す。--only-failed(再送用)のときは、その店だけを残す(日数・配信停止の除外は今までどおり)
      const failedShops = await WS.loadWarehouseFailedShopSet(stocPool);
      if (a.onlyFailed) ctx.onlyFailedShopSet = failedShops; else ctx.whFailedShopSet = failedShops;
      const pre = EX.applyPreScanExclusions(loaded.rows, ctx); // この ctx には resendSet / optOutSet を入れない(営業管理の店IDでの除外は、一致した店IDで⑥〜⑦で行う)
      Object.assign(preExcluded, pre.counts);
      const db = stocDbName();
      const { storeFlags } = await checkClaimAccess(stocPool);
      const index = await SM.loadStocIndex(stocPool, db, { withIds: true });
      const matches = EX.matchAll(pre.rows, index);
      const matchedIds = new Set();
      for (const m of matches.values()) for (const id of m.ids) matchedIds.add(id);
      const mx = EX.applyMatchExclusions(pre.rows, matches, {
        status: index.status,
        claimSet: await EX.loadClaimIdSet(stocPool, db, [...matchedIds], { storeFlags }),
        resendSet: await EX.loadResendSet(stocPool, db),
        optOutSet: await require('../src/pages').loadOptOutSet(stocPool),
      });
      Object.assign(preExcluded, mx.counts);
      // 同じ問い合わせフォーム(配信停止・N日以内に送信済み)と、送信リストだけのときは「お店発見伝に登録済み」を外す(再送用でも同じ)。
      // 店IDでの今までの除外の件数が変わらないよう、そのあと・上限の前にかける
      const last = EX.applyPreScanExclusions(mx.rows, {
        omiseniShopSet: a.noScan ? await WS.loadOmiseniShopSet(stocPool) : undefined,
        optOutFormKeys: await WS.loadOptOutFormKeys(stocPool),
        sentFormKeys: await WS.loadWarehouseSentFormKeys(stocPool, days),
      });
      Object.assign(preExcluded, last.counts);
      // 診断なし(--no-scan)の上限は、画像認証などで送れない店を外したあと(src/listOnly.js)で数えるので、ここでは切らない
      rows = (a.limit > 0 && !a.noScan) ? last.rows.slice(0, a.limit) : last.rows;
      directInfo = { matchedByShop: mx.matchedByShop, reviewRows: mx.review, days };
    } else {
      if (stocPool) {
        ctx.resendSet = await EX.loadResendSet(stocPool, require('../src/stocBatch').stocDbName());
        ctx.optOutSet = await require('../src/pages').loadOptOutSet(stocPool); // 専用ページで「今後の案内は不要」と申し出た店
        // 営業管理経由でも、倉庫から直接送った店(N日以内。既定30日)と、倉庫の専用ページで配信停止した店を外す(二重送信の防止)。
        // 倉庫の店ID(shop_id)から shops.stoc_store_id に引き直した営業管理の店IDで外す。移行010が未適用(表がない)なら警告してスキップ
        const WS = require('../src/warehouseSends');
        const days = a.minDaysSinceSentWh === undefined ? WS.DEFAULT_MIN_DAYS_WH : a.minDaysSinceSentWh;
        ctx.whResendStocSet = await WS.loadWarehouseResendStocSet(stocPool, days);
        ctx.whOptOutStocSet = await WS.loadWarehouseOptOutStocSet(stocPool);
        ctx.whFailedStocSet = await WS.loadWarehouseFailedStocSet(stocPool); // 前に送れなかった店(営業管理の店ID)も外す
        // 倉庫から直接送った・配信停止した店と同じ問い合わせフォームも外す(送信先URLのある行だけ)
        ctx.optOutFormKeys = await WS.loadOptOutFormKeys(stocPool, { tolerateMissing: true });
        ctx.sentFormKeys = await WS.loadWarehouseSentFormKeys(stocPool, days, { tolerateMissing: true });
      }
      const sel = selectForScan(loaded.rows, ctx, a.limit);
      rows = sel.rows;
      Object.assign(preExcluded, sel.counts);
    }
  } catch (e) { if (stocPool) await stocPool.end(); throw e; }
  console.error('診断前に除外: ' + (Object.entries(preExcluded).map(([k, n]) => `${k} ${n}`).join(' / ') || 'なし') + (a.noScan ? ` → 送信候補の元 ${rows.length}社(診断なし。上限${a.limit > 0 ? ' ' + a.limit + '社' : 'なし'}は画像認証などを外したあとで数えます)` : ` → 診断対象 ${rows.length}社`));
  if (a.noScan) {
    // 診断なし: 診断・専用ページを飛ばして、倉庫の店から送信リストだけ作る
    try {
      const WS = require('../src/warehouseSends');
      const dry = !!a.dryRun;
      const res = await require('../src/listOnly').buildListOnlyFiles({
        rows, outDir: a.singleOut, now: new Date(), dryRun: dry, countOnly: !!a.countOnly, limit: a.limit || 0, param3ShopId: !!a.param3ShopId && !a.countOnly,
        filter: { prefecture: a.prefecture || '', main_category: a.mainCategory || '', exclude_large: !!a.excludeLarge, small_only: !!a.smallOnly, form_found: !!a.formFound, limit: a.limit || 0, min_days_since_sent_wh: directInfo.days, ...(a.onlyFailed ? require('../src/warehouseSends').ONLY_FAILED_FILTER : {}) },
        preExcluded, matchedByShop: directInfo.matchedByShop, reviewRows: directInfo.reviewRows,
        wh: { fetchShops: (ids) => WS.fetchWarehouseShops(stocPool, ids), createBatch: (o) => WS.createBatch(stocPool, o) },
      });
      console.error(`送信リスト出力: ${a.singleOut} に ${res.files.length}ファイル / 送信対象 ${res.items.length}社 / バッチ ${res.batches.map((b) => b.code + '(' + b.count + ')').join(', ') || 'なし'}${dry ? ' [倉庫から直接・診断なし・試し(何も書いていない)]' : ' [倉庫から直接・診断なし・倉庫の送信履歴に記録済み・営業管理には登録していない]'}。まとめ.txt を確認してください。`);
    } finally { await stocPool.end(); }
    return;
  }
  fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
  process.on('SIGINT', () => {
    if (stopRequested) process.exit(130);
    stopRequested = true;
    console.error('中断要求を受け付けました。実行中の分が終わり次第終了します(もう一度Ctrl+Cで強制終了)。');
  });
  const stats = await runBatch({
    rows, scan: scanOne, out: a.out, templates: loadTemplates(), concurrency: a.concurrency, templateMode: a.template, resume: a.resume,
    subject: a.subject, maxChars: a.maxChars,
  });
  if (a.groupOut) {
    // 再開(--resume)分も含めて、出力CSV全体からグループを作る
    const table = parseDelimited(fs.readFileSync(a.out, 'utf8'), ',');
    const head = table[0] || [];
    const recs = table.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] || ''])));
    const g = writeGroupFiles(a.groupOut, recs, loadTemplates(), new Date(), mergeTags);
    console.error(`グループ出力: ${a.groupOut} に ${g.files.length}ファイル(グループ ${g.summary.length}個 / 送らない ${g.excludedTotal}社)。まとめ.txt を確認してください。`);
  }
  if (a.singleOut) {
    try {
      const table = parseDelimited(fs.readFileSync(a.out, 'utf8'), ',');
      const head = table[0] || [];
      const recs = table.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] || ''])));
      const S = require('../src/stocBatch');
      const { buildSingleFiles } = require('../src/outreachSingle');
      const now = new Date();
      const uid = process.env.STOC_EXPORT_USER_ID;
      const dry = !!a.dryRunStoc || !!a.dryRun; // --dry-run-stoc(営業管理経由) / --dry-run(倉庫から直接)
      const pageStore = a.withPage && !dry ? require('../src/pages').createPageStore(stocPool) : null;
      const WS = a.direct ? require('../src/warehouseSends') : null;
      const res = await buildSingleFiles({
        withPage: !!a.withPage, pages: pageStore, resultsByStore: a.withPage ? loadResultsByStore(a.out + '.jsonl') : undefined,
        rows: recs, outDir: a.singleOut, templates: loadTemplates(), now, dryRun: dry,
        userId: /^\d+$/.test(uid || '') ? Number(uid) : null, memoDate: new Date(now.getTime() + 9 * 3600e3).toISOString().slice(0, 10),
        filter: { prefecture: a.prefecture || '', main_category: a.mainCategory || '', exclude_large: !!a.excludeLarge, small_only: !!a.smallOnly, form_found: !!a.formFound, limit: a.limit || 0,
          ...(fromStoc ? { input: 'stoc-sent', nationwide: !!a.nationwide, category_like: a.categoryLike || '', exclude_category_like: a.excludeCategoryLike || '', min_days_since_sent: a.minDaysSinceSent === undefined ? 14 : a.minDaysSinceSent } : {}),
          ...(a.direct ? { min_days_since_sent_wh: directInfo.days, ...(a.onlyFailed ? WS.ONLY_FAILED_FILTER : {}) } : {}) },
        preExcluded,
        ...(a.direct ? {
          direct: true, matchedByShop: directInfo.matchedByShop, reviewRows: directInfo.reviewRows,
          wh: { fetchShops: (ids) => WS.fetchWarehouseShops(stocPool, ids), createBatch: (o) => WS.createBatch(stocPool, o) },
        } : { stoc: { fetchStores: (ids) => S.fetchStocStores(stocPool, ids), register: (o) => S.registerBatch(stocPool, o) } }),
      });
      console.error(`単一本文出力: ${a.singleOut} に ${res.files.length}ファイル / 送信対象 ${res.items.length}社 / バッチ ${res.batches.map((b) => b.code + '(' + b.count + ')').join(', ') || 'なし'}${a.direct ? (dry ? ' [倉庫から直接・試し(何も書いていない)]' : ' [倉庫の送信履歴に記録済み・営業管理には登録していない]') : (a.dryRunStoc ? ' [STOC未登録]' : ' [STOC登録済み]')}。まとめ.txt を確認してください。`);
    } finally { await stocPool.end(); }
  }
  console.error(`完了: ${stats.done}件処理 / 送信推奨 ${stats.send}件 / エラー ${stats.errors}件 / 再開でスキップ ${stats.skipped}件`);
}

module.exports = { directArgsError, noScanArgsError, loadResultsByStore, selectForScan, loadWarehouseRows, runBatch, parseInput, parseInputBuffer, buildWarehouseQuery, buildClaimExcludedCountQuery, checkClaimAccess, claimConditions, grantStatements, parseArgs, main, B2B_COLUMNS, PHP_COLUMNS, parseDelimited, csvField, csvLine, scanOne, COLUMNS };

if (require.main === module) main().catch((e) => { console.error(e && (e.claimCheck || e.stocCheck || e.pageCheck) ? 'エラー: ' + e.message : e); process.exit(1); });
