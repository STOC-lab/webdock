'use strict';

/**
 * 倉庫(stoc_master.shops)への取り込み
 *   node cli/warehouse-import.js --root <folder> [--dry-run] [--batch 1000] [--pattern "gmp_*.csv"]
 *   --pattern: ファイル名(フォルダ名は含まない)に対するワイルドカード(* と ?、大文字小文字無視)。
 *              リスツール整形後のファイル(nagasaki.csv 等)を除き、収集ツールの元ファイルだけ取り込むために使う。
 *   元ファイルはUTF-8(BOM有無どちらも可)。Shift_JISも自動判定。
 *   node cli/warehouse-import.js --link-only [--carry-forms]
 *   --carry-forms: リンク後、倉庫で見つけたフォームURL(とメール/Instagram)を営業アプリの
 *                  contact_channel_candidates / store_contact_channels へ引き継ぐ(通常の取り込みの最後にも実行)
 *   照合: CIDで一致 → 電話番号で一致(CIDなしの行だけ。src/importMatch.js) → 新規。電話の索引は sql/warehouse_migrate_011.sql(なければ電話の照合は飛ばす)
 *   --dry-run: 倉庫へは読み取りだけ接続し、書き込み・リンク処理なしで同じ照合の件数を出す(試し取り込み)
 * 接続: WH_DB_HOST(127.0.0.1) WH_DB_PORT WH_DB_USER WH_DB_PASS (.env)
 */

const fs = require('fs');
const path = require('path');
const wh = require('../src/warehouse');
const { siteHostOf } = require('../src/siteHost');
const im = require('../src/importMatch');
const { isLockError, isTransient, withRetry, EXIT_TEMPFAIL } = require('../src/dbRetry');
const { maskSecrets } = require('../src/inboxImport');

const BIG_FILE = 200 * 1024 * 1024;
const CHUNK = 64 * 1024 * 1024;
const LINK_CHUNK = 50000;
const LINK_WARNING = '店の行は取り込みました。営業管理の店との結び付けは次の取り込みで行います';
const LINK_SKIPPED_WARNING = '営業管理の店にアクセスできないため、結び付けを飛ばしました(権限を確認してください)';

/** 書き込みの1文。ロックの競合はやり直す(このファイルの書き込みはトランザクションを使わない=自動コミットなので、失敗した1文はまるごと取り消されていて、やり直しても二重にならない) */
const write = (pool, sql, params) => withRetry(() => pool.query(sql, params));

function parseArgs(argv) {
  const o = { root: null, dryRun: false, batch: 1000, linkOnly: false, pattern: null, carryForms: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') o.root = argv[++i];
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--link-only') o.linkOnly = true;
    else if (a === '--carry-forms') o.carryForms = true;
    else if (a === '--pattern') o.pattern = argv[++i];
    else if (a === '--batch') o.batch = Math.floor(Number(argv[++i]));
    else throw new Error('不明なオプション: ' + a);
  }
  if (o.pattern !== null && !o.pattern) throw new Error('--pattern の値が空です');
  if (!o.linkOnly && !o.root) throw new Error('--root <フォルダ> を指定してください');
  if (!Number.isFinite(o.batch) || o.batch < 1) throw new Error('--batch の値が不正です');
  return o;
}

function globToRegExp(glob) {
  const re = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + re + '$', 'i');
}

function* walk(dir, pattern) {
  const rx = pattern ? globToRegExp(pattern) : null;
  const ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(full, pattern);
    else if (/\.(csv|tsv|txt)$/i.test(e.name) && (!rx || rx.test(e.name))) yield full;
  }
}

/** ファイルを読み、行(セル配列)のブロックを順に返す。大きいファイルは改行位置で分割して読む。 */
function* readBlocks(file) {
  const size = fs.statSync(file).size;
  if (size <= BIG_FILE) { yield wh.decodeBuffer(fs.readFileSync(file)); return; }
  const fd = fs.openSync(file, 'r');
  try {
    let pos = 0;
    let carry = Buffer.alloc(0);
    let decoder = null;
    let first = true;
    while (pos < size) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - pos));
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      pos += n;
      let data = Buffer.concat([carry, buf.subarray(0, n)]);
      let cut = pos >= size ? data.length : data.lastIndexOf(0x0a) + 1; // 0x0aはSJISの2バイト目にもUTF-8にも現れない
      if (cut <= 0) { carry = data; continue; }
      carry = data.subarray(cut);
      data = data.subarray(0, cut);
      if (first) {
        if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) data = data.subarray(3);
        try { new TextDecoder('utf-8', { fatal: true }).decode(data); decoder = new TextDecoder('utf-8'); } catch { decoder = new TextDecoder('shift_jis'); }
        first = false;
      }
      yield decoder.decode(data);
    }
  } finally { fs.closeSync(fd); }
}

/** 1ファイルを処理し、レコードを onBatch(records) に渡す。 */
async function processFile(file, root, batchSize, onBatch, stats) {
  const rel = path.relative(root, file);
  const folder = path.basename(path.dirname(file));
  let map = null, delim = null, hasBs = false;
  let batch = [];
  for (const text of readBlocks(file)) {
    let rows;
    if (!map) {
      const firstLine = text.split(/\r?\n/, 1)[0];
      delim = wh.detectDelimiter(firstLine);
      rows = wh.parseDelimited(text, delim);
      if (!rows.length) continue;
      map = wh.mapHeader(rows.shift());
      hasBs = map.business_status !== undefined;
      if (map.name === undefined) throw new Error('ヘッダに「屋号」列がありません');
    } else {
      rows = wh.parseDelimited(text, delim);
    }
    for (const cells of rows) {
      stats.rows++;
      const rec = wh.toRecord(cells, map, rel, folder);
      if (!rec.name) { stats.skipped++; continue; }
      if (rec.name.length > 255) rec.name = rec.name.slice(0, 255);
      rec.fallback_key = rec.cid ? null : wh.fallbackKey(rec);
      batch.push(rec);
      if (batch.length >= batchSize) { await onBatch(batch, hasBs); batch = []; }
    }
  }
  if (batch.length) await onBatch(batch, hasBs);
}

const COLS = ['cid', 'fallback_key', 'name', 'category', 'category_main', 'postal', 'address_raw', 'address', 'prefecture', 'phone', 'rating', 'review_count', 'gbp_registered', 'business_status', 'website_url', 'gmap_url', 'photo_count', 'place_id', 'lat', 'lng', 'source_file'];
const clip = (v, n) => (typeof v === 'string' && v.length > n ? v.slice(0, n) : v);
const LIMITS = { cid: 20, name: 255, category: 500, category_main: 100, business_status: 50, postal: 10, address_raw: 500, address: 500, prefecture: 10, phone: 30, gbp_registered: 10, website_url: 1000, gmap_url: 1000, place_id: 100, source_file: 300 };
const fillIfEmpty = (c) => `${c} = IF(${c} IS NULL OR ${c} = '', VALUES(${c}), ${c})`;

/**
 * 取り込みで既存の同じ店に当たったときの website_url の残し方(SQL と JS で同じ判定)。
 *   1. 既存が空(NULL/'')                         → 取り込む値(取り込む値も空なら空のまま)
 *   2. 既存が http:// で、取り込む値が https://  → 取り込む値に置き換え(ホストが違っても置き換える)
 *   3. それ以外                                   → 既存を残す(手入力で直した可能性があるため)
 *      (既存https×取り込みhttp、両方httpsで異なる、取り込みが空、両方httpで異なる 等)
 * 判定は大文字小文字を無視し、前後空白を除いて 'http://' / 'https://' で始まるかで見る。
 * websiteReplaceCond() が SQL 側、pickWebsiteUrl() が JS 側。必ず同じ結果になるようにすること(test/importurl.test.js)。
 */
const WEBSITE_REPLACE_COND = "((website_url IS NULL OR website_url = '') OR (LOWER(TRIM(website_url)) LIKE 'http://%' AND LOWER(TRIM(VALUES(website_url))) LIKE 'https://%'))";
const websiteReplaceCond = () => WEBSITE_REPLACE_COND;
const urlScheme = (u) => { const t = String(u ?? '').trim().toLowerCase(); return t.startsWith('http://') ? 'http' : t.startsWith('https://') ? 'https' : ''; };
function pickWebsiteUrl(existing, incoming) {
  if (existing === null || existing === undefined || existing === '') return incoming === undefined ? null : incoming;
  if (urlScheme(existing) === 'http' && urlScheme(incoming) === 'https') return incoming;
  return existing;
}
const newer = (c) => `${c} = COALESCE(VALUES(${c}), ${c})`;

/** hasSiteHost=true(sql/warehouse_migrate_005.sql 適用済み)なら site_host 列も入れる */
function upsertSql(n, hasBs, hasSiteHost = false) {
  const cols = hasSiteHost ? [...COLS, 'site_host'] : COLS;
  const ph = '(' + cols.map(() => '?').join(',') + ',NOW(),NOW())';
  // site_host は website_url と一緒に動かす: website_url が置き換わるときだけ新しい値を入れる(この代入は website_url の更新より前に書くこと)
  // 置き換え条件は website_url と同じ(websiteReplaceCond)。
  const siteHost = hasSiteHost ? `site_host = IF(${websiteReplaceCond()}, VALUES(site_host), site_host),\n  ` : '';
  return `INSERT INTO stoc_master.shops (${cols.join(',')},first_seen_at,last_seen_at) VALUES ${Array(n).fill(ph).join(',')}
ON DUPLICATE KEY UPDATE last_seen_at = NOW(),
  ${siteHost}  ${newer('rating')}, ${newer('review_count')}, ${newer('photo_count')}, ${newer('lat')}, ${newer('lng')},
  ${hasBs ? 'business_status = VALUES(business_status)' : 'business_status = business_status'},
  website_url = IF(${websiteReplaceCond()}, VALUES(website_url), website_url),
  ${['phone', 'category', 'category_main', 'postal', 'address_raw', 'address', 'prefecture', 'place_id', 'gmap_url', 'gbp_registered'].map(fillIfEmpty).join(',\n  ')}`;
}

const sameNum = (a, b) => (a === null || a === undefined ? null : Number(a)) === (b === null || b === undefined ? null : Number(b));
const sameRating = (a, b) => (a === null || a === undefined ? null : Number(a).toFixed(1)) === (b === null || b === undefined ? null : Number(b).toFixed(1));

/**
 * 口コミ数・写真数・評価の履歴に足す行を決める(純粋関数)。
 * existing: 取り込み前の倉庫の行 [{id,cid,fallback_key,rating,review_count,photo_count,has_hist}]
 * 戻り: { rows:[[shop_id,review_count,photo_count,rating]] (既存店で値が変わった/履歴がまだない), newRecs:[rec] (新規店。あとでIDを引いて基準の1行を足す) }
 * 新しい値は upsert と同じく「取り込みの値があればそれ、なければ今の値」(COALESCE)。
 */
function planHistory(recs, existing) {
  const byCid = new Map(), byFb = new Map();
  for (const e of existing) { if (e.cid) byCid.set(String(e.cid), e); if (e.fallback_key) byFb.set(String(e.fallback_key), e); }
  const changed = new Map(); // shop_id → row(同じ店が1バッチに2回あれば後の値)
  const newRecs = [];
  for (const r of recs) {
    const e = (r.cid && byCid.get(String(r.cid))) || (!r.cid && r.fallback_key && byFb.get(String(r.fallback_key))) || null;
    if (!e) { newRecs.push(r); continue; }
    const nv = { review_count: r.review_count ?? e.review_count, photo_count: r.photo_count ?? e.photo_count, rating: r.rating ?? e.rating };
    if (nv.review_count == null && nv.photo_count == null && nv.rating == null) continue;
    const diff = !sameNum(nv.review_count, e.review_count) || !sameNum(nv.photo_count, e.photo_count) || !sameRating(nv.rating, e.rating);
    if (diff || !Number(e.has_hist)) changed.set(String(e.id), [e.id, nv.review_count ?? null, nv.photo_count ?? null, nv.rating ?? null]);
  }
  return { rows: [...changed.values()], newRecs };
}

async function insertHistory(pool, rows) {
  for (let i = 0; i < rows.length; i += 1000) {
    const part = rows.slice(i, i + 1000);
    await write(pool, `INSERT INTO stoc_master.shop_metrics_history (shop_id, captured_at, review_count, photo_count, rating) VALUES ${part.map(() => '(?,NOW(),?,?,?)').join(',')}`, part.flat());
  }
}

async function upsertBatch(pool, recs, stats, hasBs, hasSiteHost = false, hasHistory = false) {
  const params = [];
  for (const r of recs) {
    for (const c of COLS) params.push(LIMITS[c] ? clip(r[c], LIMITS[c]) : r[c]);
    if (hasSiteHost) params.push(siteHostOf(clip(r.website_url, LIMITS.website_url)) || (r.website_url ? '' : null));
  }
  // 既存件数を事前に数えて新規/更新を判定(affectedRowsは同一秒の再実行で0になり、DB間差もあるため)
  const cids = [...new Set(recs.filter((r) => r.cid).map((r) => r.cid))];
  const fbs = [...new Set(recs.filter((r) => !r.cid).map((r) => r.fallback_key))];
  let existing = 0;
  let existingRows = [];
  if (hasHistory) {
    // 履歴を作るため、件数だけでなく既存行の今の値も読む(バッチごとに2回の検索のまま)
    const cols = 'id, cid, fallback_key, rating, review_count, photo_count, EXISTS(SELECT 1 FROM stoc_master.shop_metrics_history h WHERE h.shop_id = stoc_master.shops.id) AS has_hist';
    if (cids.length) { const [x] = await pool.query(`SELECT ${cols} FROM stoc_master.shops WHERE cid IN (?)`, [cids]); existingRows.push(...x); }
    if (fbs.length) { const [x] = await pool.query(`SELECT ${cols} FROM stoc_master.shops WHERE fallback_key IN (?)`, [fbs]); existingRows.push(...x); }
    existing = existingRows.length;
  } else {
    if (cids.length) { const [[x]] = await pool.query('SELECT COUNT(*) AS n FROM stoc_master.shops WHERE cid IN (?)', [cids]); existing += Number(x.n); }
    if (fbs.length) { const [[x]] = await pool.query('SELECT COUNT(*) AS n FROM stoc_master.shops WHERE fallback_key IN (?)', [fbs]); existing += Number(x.n); }
  }
  await write(pool, upsertSql(recs.length, hasBs, hasSiteHost), params);
  const inserted = cids.length + fbs.length - existing;
  stats.inserted += inserted;
  stats.updated += recs.length - inserted;
  if (hasHistory) {
    const plan = planHistory(recs, existingRows);
    const rows = plan.rows;
    const fresh = plan.newRecs.filter((r) => r.review_count != null || r.photo_count != null || r.rating != null);
    if (fresh.length) {
      // 新規店のIDを引いて基準の1行を足す
      const ncids = [...new Set(fresh.filter((r) => r.cid).map((r) => r.cid))];
      const nfbs = [...new Set(fresh.filter((r) => !r.cid).map((r) => r.fallback_key))];
      const idRows = [];
      if (ncids.length) { const [x] = await pool.query('SELECT id, cid, fallback_key FROM stoc_master.shops WHERE cid IN (?)', [ncids]); idRows.push(...x); }
      if (nfbs.length) { const [x] = await pool.query('SELECT id, cid, fallback_key FROM stoc_master.shops WHERE fallback_key IN (?)', [nfbs]); idRows.push(...x); }
      const cm = new Map(idRows.filter((x) => x.cid).map((x) => [String(x.cid), x.id]));
      const fm = new Map(idRows.filter((x) => x.fallback_key).map((x) => [String(x.fallback_key), x.id]));
      const seen = new Map();
      for (const r of fresh) {
        const id = r.cid ? cm.get(String(r.cid)) : fm.get(String(r.fallback_key));
        if (id !== undefined) seen.set(String(id), [id, r.review_count ?? null, r.photo_count ?? null, r.rating ?? null]);
      }
      rows.push(...seen.values());
    }
    if (rows.length) await insertHistory(pool, rows);
    stats.history = (stats.history || 0) + rows.length;
  }
}

function makePool() {
  const mysql = require('mysql2/promise');
  return mysql.createPool({
    host: process.env.WH_DB_HOST || '127.0.0.1',
    port: Number(process.env.WH_DB_PORT || 3306),
    user: process.env.WH_DB_USER,
    password: process.env.WH_DB_PASS,
    charset: 'utf8mb4',
    connectionLimit: 2,
    flags: ['-FOUND_ROWS'],
  });
}

/**
 * --dry-run 用の読み取り専用の接続。接続は1本だけにして、使い始める前に await で
 * 「読み取り専用にする → 本当に効いているか確かめる」。効いていなければ例外にして取り込みを始めない。
 * 接続が切れて張り直されたときも、接続のたびに同じ設定をする(同じ1本の接続の中で順番に実行されるので、次のクエリより前に効く)。
 */
async function makeReadOnlyPool() {
  const mysql = require('mysql2/promise');
  const pool = mysql.createPool({
    host: process.env.WH_DB_HOST || '127.0.0.1',
    port: Number(process.env.WH_DB_PORT || 3306),
    user: process.env.WH_DB_USER,
    password: process.env.WH_DB_PASS,
    charset: 'utf8mb4',
    connectionLimit: 1,
    flags: ['-FOUND_ROWS'],
  });
  // 設定に失敗した接続は捨てる(書ける接続を使い続けない)
  pool.pool.on('connection', (conn) => { conn.query('SET SESSION TRANSACTION READ ONLY', (err) => { if (err) conn.destroy(); }); });
  try {
    await pool.query('SET SESSION TRANSACTION READ ONLY');
    const [[r]] = await pool.query('SELECT @@session.transaction_read_only AS ro');
    if (Number(r.ro) !== 1) throw new Error('読み取り専用の設定が効いていません');
  } catch (e) {
    await pool.end().catch(() => {});
    throw e;
  }
  return pool;
}

/* ---------- CIDがない行の電話番号照合(src/importMatch.js)の書き込み側 ---------- */
const NUMERIC_FILL = new Set(['rating', 'review_count', 'photo_count', 'lat', 'lng']);

/**
 * 電話番号で一致した既存の店の履歴(口コミ数・写真数・評価)に足す行。planHistory と同じ決まりで、新しい値は「空欄を補った後の値」。
 * fills: classifyBatch の fills([{ id, before, state }])。戻り: [[shop_id, review_count, photo_count, rating]]
 */
function planPhoneHistory(fills) {
  const rows = [];
  for (const f of fills) {
    const b = f.before, n = f.state;
    if (n.review_count == null && n.photo_count == null && n.rating == null) continue;
    const diff = !sameNum(n.review_count, b.review_count) || !sameNum(n.photo_count, b.photo_count) || !sameRating(n.rating, b.rating);
    if (diff || !Number(b.has_hist)) rows.push([f.id, n.review_count ?? null, n.photo_count ?? null, n.rating ?? null]);
  }
  return rows;
}

/** 電話番号で一致した既存の店の空欄を補う(上書きしない)。戻り: 履歴に足した行数 */
async function applyFills(pool, fills, hasSiteHost, hasHistory) {
  for (const f of fills) {
    const sets = ['last_seen_at = NOW()'];
    const params = [];
    for (const [c, v] of Object.entries(f.set)) {
      if (c === 'website_url') continue;
      sets.push(NUMERIC_FILL.has(c) ? `\`${c}\` = IF(\`${c}\` IS NULL, ?, \`${c}\`)` : `\`${c}\` = IF(\`${c}\` IS NULL OR \`${c}\` = '', ?, \`${c}\`)`);
      params.push(LIMITS[c] ? clip(v, LIMITS[c]) : v);
    }
    if (f.set.website_url !== undefined) {
      // 判定したときの値のままなら置き換える(その間に変わっていたら触らない)。
      // MySQL は SET を左から順に代入するので、site_host(古い website_url と比べる)を website_url より前に書く
      const url = clip(f.set.website_url, LIMITS.website_url);
      const was = f.before.website_url ?? null;
      if (hasSiteHost) { sets.push('site_host = IF(website_url <=> ?, ?, site_host)'); params.push(was, siteHostOf(url) || ''); }
      sets.push('website_url = IF(website_url <=> ?, ?, website_url)'); params.push(was, url);
    }
    await write(pool, `UPDATE stoc_master.shops SET ${sets.join(', ')} WHERE id = ?`, [...params, f.id]);
  }
  let history = 0;
  if (hasHistory) {
    const rows = planPhoneHistory(fills);
    if (rows.length) await insertHistory(pool, rows);
    for (const f of fills) { if (rows.some((r) => String(r[0]) === String(f.id))) f.state.has_hist = 1; }
    history = rows.length;
  }
  return history;
}

async function linkStep(pool, log = console.error) {
  try {
    await withRetry(() => pool.query('SELECT 1 FROM stoc_sales.stores LIMIT 1'));
  } catch (e) {
    if (isTransient(e) || isLockError(e)) throw e; // 接続の失敗・ロックの競合は、飛ばさずに呼び出し側で扱う
    log('警告: stoc_sales.stores にアクセスできないためリンク処理をスキップします: ' + e.message);
    return null;
  }
  // 営業管理(stoc_sales)と倉庫(stoc_master)で照合順序が違うと「Illegal mix of collations」になるため、
  // 営業管理側の stores.cid の照合順序に倉庫側をそろえて比較する(営業管理側の索引がそのまま使える)。
  const [[col]] = await pool.query(
    "SELECT COLLATION_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='stoc_sales' AND TABLE_NAME='stores' AND COLUMN_NAME='cid'");
  const coll = col && /^[A-Za-z0-9_]+$/.test(col.c || '') ? col.c : null;
  const wcid = coll ? `w.cid COLLATE ${coll}` : 'w.cid';
  const [[r]] = await pool.query('SELECT MIN(id) AS lo, MAX(id) AS hi FROM stoc_master.shops WHERE cid IS NOT NULL');
  if (r.lo === null) return 0;
  let linked = 0;
  for (let lo = Number(r.lo); lo <= Number(r.hi); lo += LINK_CHUNK) {
    const [res] = await write(pool,
      `UPDATE stoc_master.shops w JOIN stoc_sales.stores s ON s.cid = ${wcid}
       SET w.stoc_store_id = s.id
       WHERE w.id >= ? AND w.id < ? AND w.cid IS NOT NULL AND s.merged_into IS NULL AND (w.stoc_store_id IS NULL OR w.stoc_store_id <> s.id)`,
      [lo, lo + LINK_CHUNK]);
    linked += res.affectedRows;
  }
  log(`リンク完了: ${linked}件を営業アプリの店舗に紐付けました`);
  return linked;
}

const GRANT_HINT = `  GRANT SELECT, INSERT, UPDATE ON stoc_sales.store_contact_channels TO 'stoc_wh'@'localhost';
  GRANT SELECT, INSERT, UPDATE ON stoc_sales.contact_channel_candidates TO 'stoc_wh'@'localhost';`;

/**
 * 倉庫でフォームが見つかった店舗のうち、営業アプリに紐付いたもの(stoc_store_id あり)について、
 * フォームURL・メールを contact_channel_candidates へ、状態を store_contact_channels へ書く。
 * sent / confirmed / failed などの状態は上書きしない。何度実行しても結果は同じ。
 * 値(文字列)をDBをまたいでコピーするだけで、照合順序をそろえる必要のある比較は行わない
 * (列同士の比較が必要になる場合は linkStep と同様に COLLATE でそろえること)。
 */
async function carryFormsStep(pool, log = console.error) {
  const tot = { urls: 0, emails: 0, channels: 0 };
  const T = 'stoc_sales.store_contact_channels.'; // 倉庫側にも同名の列(instagram_url)があるので修飾が必要
  try {
    const [[r]] = await pool.query("SELECT MIN(id) AS lo, MAX(id) AS hi FROM stoc_master.shops WHERE stoc_store_id IS NOT NULL AND form_status = 'url_found'");
    if (r.lo === null) { log('引き継ぎ: 対象(フォームあり・営業アプリ紐付け済み)の店舗はありません'); return tot; }
    const base = "stoc_store_id IS NOT NULL AND form_status = 'url_found' AND id >= ? AND id < ?";
    for (let lo = Number(r.lo); lo <= Number(r.hi); lo += LINK_CHUNK) {
      const range = [lo, lo + LINK_CHUNK];
      const [a] = await write(pool,
        `INSERT IGNORE INTO stoc_sales.contact_channel_candidates (store_id, channel_type, value, source)
         SELECT stoc_store_id, 'inquiry_url', form_url, 'finder' FROM stoc_master.shops WHERE ${base} AND form_url IS NOT NULL AND form_url <> ''`, range);
      const [b] = await write(pool,
        `INSERT IGNORE INTO stoc_sales.contact_channel_candidates (store_id, channel_type, value, source)
         SELECT stoc_store_id, 'email', email, 'finder' FROM stoc_master.shops WHERE ${base} AND email IS NOT NULL AND email <> ''`, range);
      const [c] = await write(pool,
        `INSERT INTO stoc_sales.store_contact_channels
           (store_id, inquiry_status, inquiry_last_checked_at, email_status, email_last_checked_at, instagram_url, instagram_status)
         SELECT stoc_store_id, 'url_found', COALESCE(form_checked_at, NOW()),
                IF(email IS NOT NULL AND email <> '', 'found', 'unknown'),
                IF(email IS NOT NULL AND email <> '', COALESCE(form_checked_at, NOW()), NULL),
                IF(instagram_url IS NOT NULL AND instagram_url <> '', instagram_url, NULL),
                IF(instagram_url IS NOT NULL AND instagram_url <> '', 'found', 'unknown')
         FROM stoc_master.shops WHERE ${base} AND form_url IS NOT NULL AND form_url <> ''
         ON DUPLICATE KEY UPDATE
           ${T}inquiry_status = IF(${T}inquiry_status IS NULL OR ${T}inquiry_status IN ('unknown','no_form'), 'url_found', ${T}inquiry_status),
           ${T}inquiry_last_checked_at = GREATEST(COALESCE(${T}inquiry_last_checked_at, '1970-01-01'), VALUES(inquiry_last_checked_at)),
           ${T}email_last_checked_at = IF(VALUES(email_status) = 'found' AND (${T}email_status IS NULL OR ${T}email_status = 'unknown'), VALUES(email_last_checked_at), ${T}email_last_checked_at),
           ${T}email_status = IF(VALUES(email_status) = 'found' AND (${T}email_status IS NULL OR ${T}email_status = 'unknown'), 'found', ${T}email_status),
           ${T}instagram_status = IF(VALUES(instagram_url) IS NOT NULL AND (${T}instagram_url IS NULL OR ${T}instagram_url = '') AND (${T}instagram_status IS NULL OR ${T}instagram_status = 'unknown'), 'found', ${T}instagram_status),
           ${T}instagram_url = IF(VALUES(instagram_url) IS NOT NULL AND (${T}instagram_url IS NULL OR ${T}instagram_url = ''), VALUES(instagram_url), ${T}instagram_url)`, range);
      tot.urls += a.affectedRows; tot.emails += b.affectedRows; tot.channels += c.affectedRows;
    }
  } catch (e) {
    if (e && [1044, 1142, 1143, 1227].includes(e.errno)) {
      log('エラー: 営業アプリのテーブルへ書き込む権限がありません。root で次を実行してから、もう一度実行してください。\n' + GRANT_HINT + "\n  FLUSH PRIVILEGES;");
      return null;
    }
    throw e;
  }
  log(`引き継ぎ完了: 候補を追加(問い合わせURL ${tot.urls}件 / メール ${tot.emails}件)、連絡先の状態を更新(${tot.channels}件)`);
  return tot;
}

/**
 * 1バッチを取り込む。CIDあり・新規・電話+屋号同一の行は今までの upsert、電話番号で一致した行は空欄だけ補う。
 * dryRun のときは照合だけ(書き込まない)。戻り: このバッチの件数(im.newStats の形)
 */
async function importBatch(pool, recs, ctx, store, o) {
  const plan = await im.classifyBatch(recs, store, ctx, o.source);
  if (o.dryRun) return plan.stats;
  if (plan.legacy.length) {
    const scratch = { inserted: 0, updated: 0, history: 0 }; // 件数は classifyBatch のものを使う
    await upsertBatch(pool, plan.legacy, scratch, o.hasBs, o.hasSiteHost, o.hasHistory);
    plan.stats.history += scratch.history || 0;
  }
  if (plan.fills.length) plan.stats.history += await applyFills(pool, plan.fills, o.hasSiteHost, o.hasHistory);
  return plan.stats;
}

async function main() {
  try { require('dotenv').config(); } catch { /* なくても動く */ }
  const o = parseArgs(process.argv.slice(2));
  if (o.linkOnly) {
    const pool = makePool();
    try {
      await linkStep(pool);
      if (o.carryForms) await carryFormsStep(pool);
    } finally { await pool.end(); }
    return;
  }
  const root = path.resolve(o.root);
  const files = [...walk(root, o.pattern)];
  console.error(`対象ファイル ${files.length}件 (${root})${o.dryRun ? ' [試し取り込み: 倉庫には書き込みません]' : ''}`);
  // --dry-run でも照合のために倉庫を読む(読み取り専用の接続。書き込み・リンク処理はしない)
  const pool = o.dryRun ? await makeReadOnlyPool() : makePool();
  const total = im.newStats();
  total.files = 0;
  const errors = [];
  let runId = null;
  let phoneEnabled = false, hasRunCols = false;
  const heldAll = [];
  try {
    try { await pool.query('SELECT 1 FROM stoc_master.shops LIMIT 1'); } catch (e) {
      throw new Error('倉庫のデータベースに接続できませんでした(WH_DB_* を確認してください): ' + (e.message || e.code), { cause: e });
    }
    const hasSiteHost = o.dryRun ? false : await wh.columnExists(pool, 'shops', 'site_host');
    if (!o.dryRun && !hasSiteHost) console.error('警告: shops.site_host 列がないため、サイトのホスト名は記録しません(sql/warehouse_migrate_005.sql を適用すると記録されます)。');
    const hasHistory = o.dryRun ? false : await wh.tableExists(pool, 'shop_metrics_history');
    if (!o.dryRun && !hasHistory) console.error('警告: shop_metrics_history 表がないため、口コミ数・写真数の履歴は記録しません(sql/warehouse_migrate_008.sql を適用すると記録されます)。');
    phoneEnabled = await im.phoneIndexReady(pool);
    if (!phoneEnabled) console.error('警告: 電話番号の照合用の索引がないため、電話番号の照合は飛ばします。CIDがない行は今までどおり「電話+屋号が同じ」のときだけ既存の店と一致します(sql/warehouse_migrate_011.sql を適用すると電話番号で照合します)。');
    hasRunCols = o.dryRun ? false : await wh.columnExists(pool, 'import_runs', 'phone_matched');
    if (!o.dryRun && !hasRunCols) console.error('警告: import_runs に電話照合の件数の列がないため、取り込みの記録には従来の件数だけ書きます(sql/warehouse_migrate_011.sql を適用すると記録されます)。');
    const store = im.makeDbStore(pool, { hasHistory });
    // 試し取り込みは書かないので、先に新規にした行をDBから引けない。照合の中で持ち続けて、本番と同じ件数にする
    const ctx = im.makeContext({ phoneEnabled, keepOverlay: o.dryRun });
    if (!o.dryRun) {
      const [r] = await write(pool, 'INSERT INTO stoc_master.import_runs (started_at, root_path) VALUES (NOW(), ?)', [root.slice(0, 500)]);
      runId = r.insertId;
    }
    let failure = null;
    try {
      for (const file of files) {
        const rel = path.relative(root, file);
        const st = im.newStats();
        const withCid = { n: 0 };
        try {
          await processFile(file, root, o.batch, async (recs, hasBs) => {
            for (const r of recs) if (r.cid) withCid.n++;
            const s = await importBatch(pool, recs, ctx, store, { dryRun: o.dryRun, hasBs, hasSiteHost, hasHistory, source: rel });
            im.addStats(st, s);
          }, st);
        } catch (e) {
          if (isTransient(e)) throw e; // 接続の失敗はファイルの中身の誤りではないので、ここで止める(次の回にやり直す)
          errors.push(`${rel}: ${e.message}`);
          console.error(`  エラー ${rel}: ${e.message}`);
        }
        total.files++;
        im.addStats(total, st);
        console.error(`[${total.files}/${files.length}] ${rel} 読込${st.rows} CIDあり${withCid.n} ${im.formatStats(st)}`);
      }
      heldAll.push(...ctx.heldSamples);
      console.error(`合計: ファイル${total.files} 読込${total.rows} ${im.formatStats(total)} エラー${errors.length}`);
      if (heldAll.length) {
        console.error(`複数一致で保留した行(先頭${heldAll.length}件。新しく追加せず、既存の店も更新していません。電話番号と屋号を見て手で判断してください):`);
        for (const h of heldAll) console.error(`  ${h.file} | ${h.prefecture} | ${h.name} | ${h.phone} | 候補${h.count}件`);
      }
      // 画面(取り込みのジョブ画面)が読み取る1行。結び付けの結果(注意)を載せるため、仕上げの後に出す
      const report = (warning) => console.error('取り込み結果JSON: ' + JSON.stringify({
        dryRun: o.dryRun, phoneMatching: phoneEnabled, files: total.files, rows: total.rows, cid: total.cid, phone: total.phone,
        phoneUrlFilled: total.phoneUrlFilled, phoneUrlDiffered: total.phoneUrlDiffered, exact: total.exact, held: total.held,
        inserted: total.inserted, skipped: total.skipped, errors: errors.length, ...(warning ? { warning } : {}),
      }));
      let warning = '';
      if (!o.dryRun) {
        try {
          if (await linkStep(pool) === null) warning = LINK_SKIPPED_WARNING; // null=飛ばした(0件とは別)
        } catch (e) {
          if (!isLockError(e)) { report(''); throw e; }
          // 店の行は入っている。結び付けは毎回すべての店が対象なので、次の取り込みで補われる
          warning = LINK_WARNING;
          console.error(`警告: ${LINK_WARNING}(${e.message})`);
        }
        if (o.carryForms) {
          try { await carryFormsStep(pool); } catch (e) { report(warning); throw e; }
        }
      }
      report(warning);
    } catch (e) {
      failure = e;
      throw e;
    } finally {
      if (runId !== null) try {
        // 途中で例外になった回が、記録の上で正常終了に見えないようにする
        const notes = failure ? [...errors, failure.message || failure.code || String(failure)] : errors;
        const base = [total.files, total.rows, total.inserted, im.updatedOf(total), total.skipped, notes.length ? maskSecrets(notes.join('\n')).slice(0, 60000) : null];
        if (hasRunCols) {
          await write(pool,
            'UPDATE stoc_master.import_runs SET finished_at = NOW(), files = ?, rows_read = ?, inserted = ?, updated = ?, skipped = ?, errors = ?, cid_matched = ?, phone_matched = ?, phone_url_filled = ?, phone_url_differed = ?, held = ? WHERE id = ?',
            [...base, total.cid, total.phone, total.phoneUrlFilled, total.phoneUrlDiffered, total.held, runId]);
        } else {
          await write(pool,
            'UPDATE stoc_master.import_runs SET finished_at = NOW(), files = ?, rows_read = ?, inserted = ?, updated = ?, skipped = ?, errors = ? WHERE id = ?',
            [...base, runId]);
        }
      } catch (e) {
        if (!failure) throw e;
        console.error('警告: 取り込みの記録(import_runs)を書けませんでした: ' + e.message); // 元のエラーを隠さない
      }
    }
  } finally {
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('エラー: ' + (e.message || e.code)); process.exit(isTransient(e) ? EXIT_TEMPFAIL : 1); });
}

module.exports = { upsertBatch, planHistory, parseArgs, walk, globToRegExp, processFile, upsertSql, websiteReplaceCond, pickWebsiteUrl, linkStep, carryFormsStep, makePool, makeReadOnlyPool, importBatch, applyFills, planPhoneHistory };
