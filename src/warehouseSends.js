'use strict';
/**
 * 倉庫から直接送る(営業管理に入れない)ための、倉庫側の送信履歴(stoc_master.webdock_sends / webdock_send_batches)。
 * 表は sql/warehouse_migrate_010.sql。営業管理(stoc_sales)へは書き込まない。読むだけ(SELECT)。
 *
 *  - バッチコード: whd_YYYYMMDD_HHmmss_xxxx(STOCの sender_… と頭が違うので、STOCの結果の戻しや送信済みの判定と混ざらない)
 *  - 送信履歴で外す日数の既定は 30日。pending(結果の取り込み前)も「送信済み」に数える(取り込み前に重ねて送らない)。結果は cli/import-send-results.js(PR-4)が毎時取り込む
 *  - 直接送信の対象外の県(兵庫・岡山・徳島・香川・愛媛・高知)は営業管理経由に限る
 * プールは引数で受ける(テストでは偽物を渡す)。
 */
const crypto = require('crypto');
const S = require('./stocBatch');

const SENDS = 'stoc_master.webdock_sends';
const BATCHES = 'stoc_master.webdock_send_batches';
const PAGES = 'stoc_master.webdock_pages';
const SHOPS = 'stoc_master.shops';
const OMISENI = 'stoc_master.omiseni_listing_requests';

/** 直接送信の対象外(営業管理経由に限定する県) */
const DIRECT_EXCLUDED_PREFECTURES = ['兵庫県', '岡山県', '徳島県', '香川県', '愛媛県', '高知県'];
/**
 * 倉庫の送信履歴で外す日数の既定。
 * 意図どおり: この30日は「倉庫から直接」だけでなく、営業管理経由で倉庫から直接送った店を外すときにも同じ既定で効く(代表者の決定 2026-11-29)。
 */
const DEFAULT_MIN_DAYS_WH = 30;
/** 「送信済み」に数える状態。failed・skipped は数えない(失敗した店は次回また送ってよい。営業お断りが理由の失敗は PR-4 の取り込みが shops.form_no_sales=1 にするので、warehouseWhere が外す) */
const COUNTED_SEND_STATUS = ['pending', 'success'];
/**
 * 「前に送れなかった店」の判定に使う状態(送信結果の取り込み src/sendResults.js が付ける値。sql/warehouse_migrate_010.sql の ENUM)。
 * 倉庫の送信履歴に failed・skipped が1回でもあり、success が1回もない店(期間は問わない)を「前に送れなかった店」とする。
 */
const FAILED_SEND_STATUS = ['failed', 'skipped'];
/** 「前に送れなかった店だけを送る(再送用)」で作ったバッチに、バッチの記録(webdock_send_batches.filter_json)へ残す印。列は足さない */
const ONLY_FAILED_FILTER = { only_failed: true, note: '再送用(前に送れなかった店だけ)' };
const MAX_DAYS = 3650;

const WH_BATCH_CODE_RE = /^whd_\d{8}_\d{6}_[0-9a-f]{4}$/;
const BATCH_INSERT_CHUNK = 500;

const isNoTable = (e) => !!e && (e.errno === 1146 || e.code === 'ER_NO_SUCH_TABLE');

/** 対象外の県が含まれていれば、そのメッセージ。なければ null */
function directPrefectureError(prefs) {
  const list = (Array.isArray(prefs) ? prefs : String(prefs || '').split(',')).map((p) => String(p).trim()).filter(Boolean);
  const ng = DIRECT_EXCLUDED_PREFECTURES.filter((p) => list.includes(p));
  if (!ng.length) return null;
  return `「倉庫から直接」では ${DIRECT_EXCLUDED_PREFECTURES.join('・')} は送れません(営業管理経由に限ります)。含まれている県: ${ng.join('・')}`;
}

/** 日数の検査。整数の 0〜3650 でなければ例外 */
function assertDays(days) {
  if (!Number.isInteger(days) || days < 0 || days > MAX_DAYS) throw new Error(`日数は0以上${MAX_DAYS}以下の整数にしてください: ${days}`);
  return days;
}

/** whd_YYYYMMDD_HHmmss_xxxx。日時と xxxx(16進4桁)の作り方は STOCの sender_ と同じ(頭だけ違う) */
function newBatchCode(now = new Date(), rand) {
  return 'whd_' + S.newBatchCode(now, rand).slice('sender_'.length);
}

/**
 * 送信先URLの正規化: スキーム・ホストは小文字、既定のポート・「#」以降・パス末尾の「/」は落とす(パスの大文字小文字と「?」以降は残す)。
 * URLとして読めなければ前後の空白だけ取る。結果CSVの取り込み(src/sendResults.js)も同じ関数で「バッチコード + 送信先URL」を照合する。
 */
function normalizeFormUrl(url) {
  const s = String(url === undefined || url === null ? '' : url).trim();
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch { return s; }
}
/** 正規化した送信先URLのSHA1(16進40文字) */
const formUrlKey = (url) => crypto.createHash('sha1').update(normalizeFormUrl(url), 'utf8').digest('hex');

/* ---------- 読み出し ---------- */

function readError(what, e, strictNote) {
  return Object.assign(new Error(`${what}を読めませんでした(${e.message})。${strictNote}`), { stocCheck: true });
}
const MIGRATE_NOTE = '先に sql/warehouse_migrate_010.sql を適用してください(mysql < sql/warehouse_migrate_010.sql)。\n二重送信を防ぐため処理を中止しました。';

async function readIds(pool, sql, params, col, { what, tolerateMissing, warn }) {
  let rows;
  try { [rows] = await pool.query(sql, params); } catch (e) {
    if (isNoTable(e) && tolerateMissing) {
      (warn || ((m) => console.error(m)))(`警告: ${what}を読めない(表がない)ため、この除外はスキップします。sql/warehouse_migrate_010.sql を適用してください。`);
      return new Set();
    }
    throw readError(what, e, isNoTable(e) ? MIGRATE_NOTE : '二重送信を防ぐため処理を中止しました。');
  }
  return new Set(rows.map((r) => Number(r[col])).filter((n) => n > 0));
}

/**
 * 倉庫の送信履歴で、N日以内に送った(pending・success)店の倉庫の店ID(shops.id)の集合。直接送信で使う。読めなければ例外。
 */
async function loadWarehouseResendShopSet(pool, days) {
  assertDays(days);
  return readIds(pool,
    `SELECT DISTINCT shop_id FROM ${SENDS} WHERE send_status IN (${COUNTED_SEND_STATUS.map((s) => `'${s}'`).join(',')}) AND created_at >= NOW() - INTERVAL ? DAY`,
    [days], 'shop_id', { what: '倉庫の送信履歴(webdock_sends)', tolerateMissing: false });
}

const FAILED_LIST = FAILED_SEND_STATUS.map((x) => `'${x}'`).join(',');

/**
 * 倉庫の送信履歴で「前に送れなかった店」(failed・skipped が1回でもあり、success が1回もない店。期間は問わない)の倉庫の店ID(shop_id)の集合。
 * 直接送信で使う。読めなければ例外(失敗した店への再送を防ぐため、黙ってスキップしない)。
 */
async function loadWarehouseFailedShopSet(pool) {
  return readIds(pool,
    `SELECT DISTINCT f.shop_id AS shop_id FROM ${SENDS} f WHERE f.send_status IN (${FAILED_LIST}) AND NOT EXISTS (SELECT 1 FROM ${SENDS} ok WHERE ok.shop_id = f.shop_id AND ok.send_status = 'success')`,
    [], 'shop_id', { what: '倉庫の送信履歴(webdock_sends)', tolerateMissing: false });
}

/**
 * 営業管理経由の送信用。「前に送れなかった店」を「営業管理の店ID」(shops.stoc_store_id)に引き直した集合(営業管理に紐付いていない店は含まれない)。
 * 表がなければ(移行010が未適用)警告して空の集合。それ以外の読み取りエラーは例外。
 */
async function loadWarehouseFailedStocSet(pool, { warn } = {}) {
  return readIds(pool,
    `SELECT DISTINCT s.stoc_store_id AS id FROM ${SENDS} f JOIN ${SHOPS} s ON s.id = f.shop_id WHERE f.send_status IN (${FAILED_LIST}) AND NOT EXISTS (SELECT 1 FROM ${SENDS} ok WHERE ok.shop_id = f.shop_id AND ok.send_status = 'success') AND s.stoc_store_id IS NOT NULL`,
    [], 'id', { what: '倉庫の送信履歴(webdock_sends)', tolerateMissing: true, warn });
}

/** 倉庫の専用ページで「今後の案内は不要」と申し出た店の倉庫の店ID(shop_id)の集合。期間は問わない。直接送信で使う。読めなければ例外 */
async function loadOptOutShopSet(pool) {
  return readIds(pool, `SELECT DISTINCT shop_id FROM ${PAGES} WHERE opt_out_at IS NOT NULL AND shop_id IS NOT NULL`,
    [], 'shop_id', { what: '配信停止の記録(webdock_pages)', tolerateMissing: false });
}

/**
 * 営業管理経由の送信用(PR-3)。倉庫から直接送った店(N日以内。pending・success)の「営業管理の店ID」(shops.stoc_store_id)の集合。
 * 倉庫の店ID(shop_id)から shops.stoc_store_id に引き直す(営業管理に紐付いていない店は含まれない)。
 * 表がなければ(移行010が未適用)警告して空の集合 = 営業管理経由の送信は今までどおり動く。それ以外の読み取りエラーは例外(二重送信を防ぐ)。
 */
async function loadWarehouseResendStocSet(pool, days, { warn } = {}) {
  assertDays(days);
  return readIds(pool,
    `SELECT DISTINCT s.stoc_store_id AS id FROM ${SENDS} w JOIN ${SHOPS} s ON s.id = w.shop_id WHERE w.send_status IN (${COUNTED_SEND_STATUS.map((x) => `'${x}'`).join(',')}) AND w.created_at >= NOW() - INTERVAL ? DAY AND s.stoc_store_id IS NOT NULL`,
    [days], 'id', { what: '倉庫の送信履歴(webdock_sends)', tolerateMissing: true, warn });
}

/** 営業管理経由の送信用(PR-3)。倉庫の専用ページで配信停止した店(期間は問わない)の「営業管理の店ID」の集合。表がなければ警告して空 */
async function loadWarehouseOptOutStocSet(pool, { warn } = {}) {
  return readIds(pool,
    `SELECT DISTINCT s.stoc_store_id AS id FROM ${PAGES} p JOIN ${SHOPS} s ON s.id = p.shop_id WHERE p.opt_out_at IS NOT NULL AND s.stoc_store_id IS NOT NULL`,
    [], 'id', { what: '配信停止の記録(webdock_pages)', tolerateMissing: true, warn });
}

/**
 * 倉庫の店の情報を、営業管理の店(STOC stores)と同じ形にそろえて引く。S.ratingInfo / S.contactPhone をそのまま使うため。
 * 戻り: Map(倉庫の店ID数値 → { name, phone, address, gbp_rating, gbp_review_count, website_url })
 */
async function fetchWarehouseShops(pool, ids) {
  const map = new Map();
  const uniq = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  for (let i = 0; i < uniq.length; i += 1000) {
    const [rows] = await pool.query(`SELECT id, name, phone, address_raw, rating, review_count, website_url FROM ${SHOPS} WHERE id IN (?)`, [uniq.slice(i, i + 1000)]);
    for (const r of rows) {
      map.set(Number(r.id), {
        name: r.name, phone: r.phone, address: r.address_raw, gbp_rating: r.rating, gbp_review_count: r.review_count, website_url: r.website_url,
      });
    }
  }
  return map;
}

/* ---------- 同じ問い合わせフォーム・お店発見伝の除外 ---------- */

/** 行を読む。表がなく tolerateMissing のときは警告して空。それ以外の読み取りエラーは例外(二重送信・配信停止の除外を黙って飛ばさない) */
async function readRows(pool, sql, params, { what, tolerateMissing, warn }) {
  try { return (await pool.query(sql, params))[0]; } catch (e) {
    if (isNoTable(e) && tolerateMissing) {
      (warn || ((m) => console.error(m)))(`警告: ${what}を読めない(表がない)ため、同じ問い合わせフォームの除外の一部をスキップします。sql/warehouse_migrate_010.sql を適用してください。`);
      return [];
    }
    throw readError(what, e, isNoTable(e) ? MIGRATE_NOTE : '二重送信を防ぐため処理を中止しました。');
  }
}

/**
 * N日以内に送った(pending・success)送信先フォームのキー(webdock_sends.form_url_key = formUrlKey)の集合。
 * tolerateMissing は営業管理経由の送信用(移行010が未適用なら警告して空)。
 */
async function loadWarehouseSentFormKeys(pool, days, { tolerateMissing = false, warn } = {}) {
  assertDays(days);
  const rows = await readRows(pool,
    `SELECT DISTINCT form_url_key AS k FROM ${SENDS} WHERE send_status IN (${COUNTED_SEND_STATUS.map((s) => `'${s}'`).join(',')}) AND created_at >= NOW() - INTERVAL ? DAY`,
    [days], { what: '倉庫の送信履歴(webdock_sends)', tolerateMissing, warn });
  return new Set(rows.map((r) => String(r.k || '')).filter(Boolean));
}

/**
 * 専用ページで配信停止した店が使っていたフォームのキーの集合。期間は問わない。
 * その店へ送った送信履歴の form_url_key(送信の状態は問わない)と、その店の今の shops.form_url の両方から集める。shops は主キーで引く。
 */
async function loadOptOutFormKeys(pool, { tolerateMissing = false, warn } = {}) {
  const sent = await readRows(pool,
    `SELECT DISTINCT w.form_url_key AS k FROM ${PAGES} p JOIN ${SENDS} w ON w.shop_id = p.shop_id WHERE p.opt_out_at IS NOT NULL`,
    [], { what: '配信停止の記録と送信履歴(webdock_pages・webdock_sends)', tolerateMissing, warn });
  const forms = await readRows(pool,
    `SELECT DISTINCT s.form_url AS u FROM ${PAGES} p JOIN ${SHOPS} s ON s.id = p.shop_id WHERE p.opt_out_at IS NOT NULL AND s.form_url IS NOT NULL AND s.form_url <> ''`,
    [], { what: '配信停止の記録(webdock_pages)と店のフォーム', tolerateMissing, warn });
  return new Set([
    ...sent.map((r) => String(r.k || '')),
    ...forms.map((r) => String(r.u || '').trim()).filter(Boolean).map(formUrlKey),
  ].filter(Boolean));
}

const OMISENI_PROBE = `SELECT shop_id FROM ${OMISENI} WHERE 1 = 0`;
function omiseniAccessMessage(cause, env = process.env) {
  return `お店発見伝に登録済みの店を除くために ${OMISENI} を読む必要がありますが、倉庫DBユーザーに権限がありません(${cause})。\n`
    + '処理を中止しました。root で次を実行してください:\n' + `GRANT SELECT ON ${OMISENI} TO ${grantee(env)};`;
}

/**
 * お店発見伝の無料掲載に申し込み済みの店(shop_id が判定できている申込)の倉庫の店IDの集合。期間は問わない。
 * 表がない(sql/warehouse_migrate_015.sql が未適用)ときだけ警告して空。それ以外の読み取りエラー(権限不足を含む)は例外。
 */
async function loadOmiseniShopSet(pool, { warn, env = process.env } = {}) {
  let rows;
  try { [rows] = await pool.query(`SELECT DISTINCT shop_id FROM ${OMISENI} WHERE shop_id IS NOT NULL`); } catch (e) {
    if (isNoTable(e)) {
      (warn || ((m) => console.error(m)))('警告: お店発見伝の申込の表(omiseni_listing_requests)がないため、「お店発見伝に登録済み」の除外はスキップします。sql/warehouse_migrate_015.sql を適用してください。');
      return new Set();
    }
    if (S.isPermissionError(e)) throw Object.assign(new Error(omiseniAccessMessage(e.message, env)), { stocCheck: true });
    throw readError('お店発見伝の申込(omiseni_listing_requests)', e, '処理を中止しました。');
  }
  return new Set(rows.map((r) => Number(r.shop_id)).filter((n) => n > 0));
}

/* ---------- 書き込み(倉庫だけ) ---------- */

/**
 * 1バッチを倉庫の送信履歴に書く(1トランザクション。失敗は ROLLBACK)。
 * opts: { code, fileName?, items:[{ shopId, key, sentence, pageToken, formUrl, matchedStocStoreId }], filter(object), outDir }
 * webdock_send_batches に1行、webdock_sends に1店1行(send_status は pending)。営業管理(stoc_sales)には何も書かない。
 */
async function createBatch(pool, opts) {
  const items = opts.items;
  if (!items.length) throw new Error('登録する店舗がありません');
  if (items.length > S.BATCH_MAX) throw new Error(`1バッチは${S.BATCH_MAX}件までです`);
  if (!WH_BATCH_CODE_RE.test(String(opts.code))) throw new Error(`倉庫から直接のバッチコードの形式が不正です: ${opts.code}`);
  const clip = (s, n) => [...String(s === undefined || s === null ? '' : s)].slice(0, n).join('');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(`INSERT INTO ${BATCHES} (batch_code, item_count, filter_json, out_dir) VALUES (?,?,?,?)`,
      [opts.code, items.length, JSON.stringify({ for_sender: true, source: 'webdock_direct', ...opts.filter }), opts.outDir ? clip(opts.outDir, 100) : null]);
    for (let i = 0; i < items.length; i += BATCH_INSERT_CHUNK) {
      const values = items.slice(i, i + BATCH_INSERT_CHUNK).map((it) => [
        it.shopId, opts.code, it.key || null, it.sentence || null, it.pageToken || null, clip(it.formUrl, 1000), formUrlKey(it.formUrl),
        it.matchedStocStoreId || null,
      ]);
      await conn.query(`INSERT INTO ${SENDS} (shop_id,batch_code,finding_key,finding_sentence,page_token,form_url,form_url_key,matched_stoc_store_id) VALUES ?`, [values]);
    }
    await conn.commit();
    return { code: opts.code, count: items.length };
  } catch (e) {
    try { await conn.rollback(); } catch { /* 元のエラーを優先 */ }
    if (S.isPermissionError(e)) throw Object.assign(new Error(accessMessage(e.message)), { stocCheck: true });
    if (isNoTable(e)) throw Object.assign(new Error(`倉庫の送信履歴の表を使えません(${e.message})。\n${MIGRATE_NOTE}`), { stocCheck: true });
    throw e;
  } finally {
    if (conn.release) conn.release();
  }
}

/* ---------- 権限の事前確認 ---------- */

/** GRANT の相手('ユーザー'@'ホスト') */
function grantee(env = process.env) {
  const user = env.WH_DB_USER || 'stoc_wh';
  const host = env.WH_DB_HOST;
  const h = !host || host === '127.0.0.1' || host === '::1' ? 'localhost' : host;
  return `'${user}'@'${h}'`;
}
function grantStatements(env = process.env) {
  const to = grantee(env);
  return [
    `GRANT SELECT, INSERT, UPDATE ON ${SENDS} TO ${to};`,
    `GRANT SELECT, INSERT, UPDATE ON ${BATCHES} TO ${to};`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${PAGES} TO ${to};`,
    `GRANT SELECT ON ${SHOPS} TO ${to};`,
  ];
}
function accessMessage(cause, env = process.env) {
  return `倉庫の送信履歴への書き込み・読み取りに必要な権限が、倉庫DBユーザーにありません(${cause})。\n`
    + '送信履歴に残らないまま送ってしまわないよう、処理を中止しました。root で次を実行してください:\n' + grantStatements(env).join('\n');
}

/**
 * 倉庫から直接送る前の確認(診断を始める前に呼ぶ)。何も書かずに、0行を対象にした文で権限だけ検査する。
 *  - 営業管理(stoc_sales): 読み取り(SELECT)だけ。stores・sales_logs・inquiry_export_items/batches
 *  - 倉庫: webdock_sends・webdock_send_batches への書き込み、専用ページ(webdock_pages)への書き込み。dryRun=true(倉庫に何も書かない試し)なら読み取りだけ
 * 足りなければ例外(stocCheck: true)。
 * omiseni=true(送信リストだけ作る・件数確認): お店発見伝の申込の表も読めるか確認する。表がないのはここでは通す(読み出し側が警告する)。
 */
async function checkDirectAccess(pool, { env = process.env, dryRun = false, checkPages, omiseni = false } = {}) {
  const db = S.stocDbName(env);
  const probes = [
    `SELECT id, name, status FROM ${db}.stores WHERE 1 = 0`,
    `SELECT store_id FROM ${db}.sales_logs WHERE 1 = 0`,
    `SELECT store_id FROM ${db}.inquiry_export_items WHERE 1 = 0`,
    `SELECT id FROM ${db}.inquiry_export_batches WHERE 1 = 0`,
    `SELECT id, stoc_store_id, form_url FROM ${SHOPS} WHERE 1 = 0`,
    `SELECT shop_id, send_status, created_at, form_url_key FROM ${SENDS} WHERE 1 = 0`,
    `SELECT shop_id, opt_out_at FROM ${PAGES} WHERE 1 = 0`,
  ];
  if (!dryRun) {
    probes.push(
      `INSERT INTO ${BATCHES} (batch_code, item_count) SELECT 'probe', 0 FROM DUAL WHERE 1 = 0`,
      `INSERT INTO ${SENDS} (shop_id, batch_code, form_url, form_url_key) SELECT 0, 'probe', 'probe', 'probe' FROM DUAL WHERE 1 = 0`,
    );
  }
  for (const sql of probes) {
    try { await pool.query(sql); } catch (e) {
      if (S.isPermissionError(e)) throw Object.assign(new Error(accessMessage(e.message, env)), { stocCheck: true });
      if (isNoTable(e)) throw Object.assign(new Error(`倉庫から直接送るための表を使えません(${e.message})。\n先に sql/warehouse_migrate_010.sql を適用してください(mysql < sql/warehouse_migrate_010.sql)。`), { stocCheck: true });
      throw Object.assign(new Error(`倉庫から直接送るための確認に失敗しました: ${e.message}\n(${sql.slice(0, 80)}…)`), { stocCheck: true });
    }
  }
  if (omiseni) {
    try { await pool.query(OMISENI_PROBE); } catch (e) {
      if (S.isPermissionError(e)) throw Object.assign(new Error(omiseniAccessMessage(e.message, env)), { stocCheck: true });
      if (!isNoTable(e)) throw Object.assign(new Error(`倉庫から直接送るための確認に失敗しました: ${e.message}\n(${OMISENI_PROBE})`), { stocCheck: true });
    }
  }
  // 専用ページ(倉庫側だけ。営業管理への書き込み権限は要らない)
  if (!dryRun && checkPages) await checkPages(pool);
}

module.exports = {
  SENDS, BATCHES, DIRECT_EXCLUDED_PREFECTURES, DEFAULT_MIN_DAYS_WH, COUNTED_SEND_STATUS, FAILED_SEND_STATUS, ONLY_FAILED_FILTER, WH_BATCH_CODE_RE,
  directPrefectureError, assertDays, newBatchCode, normalizeFormUrl, formUrlKey,
  loadWarehouseResendShopSet, loadOptOutShopSet, loadWarehouseResendStocSet, loadWarehouseOptOutStocSet, loadWarehouseFailedShopSet, loadWarehouseFailedStocSet, fetchWarehouseShops,
  loadWarehouseSentFormKeys, loadOptOutFormKeys, loadOmiseniShopSet,
  createBatch, grantStatements, checkDirectAccess,
};
