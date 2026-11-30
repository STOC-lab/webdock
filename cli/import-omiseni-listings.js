'use strict';
/**
 * お店発見伝(omiseni-go.jp)の無料掲載の申込を倉庫(stoc_master.omiseni_listing_requests)へ取り込み、
 * 「倉庫から問い合わせを送った店(stoc_master.webdock_sends)からの申込か」を判定する。判定結果は後で STOC営業管理が読む。
 *   node cli/import-omiseni-listings.js [--since 2026-11-27] [--dry-run] [--rematch-days 7]
 *
 *   --since YYYY-MM-DD   この日(日本時間0時)以降の申込を取る(ISO8601 の日時も可)。省略時は、表の MAX(applied_at) の1日前(表が空なら 2026-11-27)
 *   --dry-run            倉庫に何も書かず、件数だけ出す
 *   --rematch-days N     まだ店が決まっていない申込のうち、申込日時が N 日以内のものを判定し直す(既定7。送信結果の取り込みが遅れることがあるため)
 * 先に sql/warehouse_migrate_015.sql を適用しておく(表がなければ、適用するファイル名を出して止まる)。
 * 申込内容の列だけ更新する(判定の列と STOC営業管理が書く列は消さない)。同じ id が重複して返っても id で1行にまとめるので、何度実行しても安全。
 * 同時に2つ動かないよう、一時フォルダにロックファイルを作る(2時間より古いものは残骸として消す)。
 * ログに電話・メールは出さない(件数と店IDだけ)。
 * 毎時の実行は ops/cron.d/webdock-omiseni-listings(毎時35分。送信結果の取り込みが毎時20分なのでその後)。
 * 環境変数(.env): OMISENI_EXPORT_TOKEN(必須) OMISENI_EXPORT_URL(省略時 https://omiseni-go.jp/api/free-listing/export)
 *   接続: WH_DB_HOST(127.0.0.1) WH_DB_PORT WH_DB_USER WH_DB_PASS (.env)
 */
const os = require('os');
const path = require('path');
const OL = require('../src/omiseniListing');
const { acquireLock, releaseLock, stamp } = require('./import-send-results');

const TABLE = 'stoc_master.omiseni_listing_requests';
const SENDS = 'stoc_master.webdock_sends';
const SHOPS = 'stoc_master.shops';
const MIGRATION = 'sql/warehouse_migrate_015.sql';
const DEFAULT_SINCE = '2026-11-27';
const DEFAULT_REMATCH_DAYS = 7;
const LOCK_PATH = path.join(os.tmpdir(), 'webdock-import-omiseni-listings.lock');
const CHUNK = 500;

const log = (m) => console.log(`${stamp()} ${m}`);

function validDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** --since 2026-11-27 / --since=2026-11-27 のどちらも受ける。since は ISO8601(UTC)にして返す(日付だけなら日本時間0時) */
function parseArgs(argv) {
  const o = { since: null, dryRun: false, rematchDays: DEFAULT_REMATCH_DAYS };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i], v = null, m;
    if ((m = /^(--[a-z-]+)=(.*)$/.exec(a))) { a = m[1]; v = m[2]; }
    const next = () => { if (v !== null) return v; if (i + 1 >= argv.length) throw new Error(a + ' に値がありません'); return argv[++i]; };
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--since') o.since = next();
    else if (a === '--rematch-days') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 0 || n > 60) throw new Error('--rematch-days は0〜60の整数にしてください');
      o.rematchDays = n;
    } else throw new Error('不明なオプション: ' + a);
  }
  if (o.since !== null) {
    if (validDate(o.since)) o.since = new Date(Date.parse(o.since + 'T00:00:00+09:00')).toISOString();
    else if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(o.since) || Number.isNaN(Date.parse(o.since))) throw new Error('--since は YYYY-MM-DD(または ISO8601 の日時)にしてください');
  }
  return o;
}

const isNoTable = (e) => !!e && (e.errno === 1146 || e.code === 'ER_NO_SUCH_TABLE');
const chunks = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };

/** 取得の開始時刻(ISO8601)。--since があればそれ、なければ MAX(applied_at) の1日前、表が空なら DEFAULT_SINCE(日本時間0時) */
async function decideSince(pool, opts) {
  if (opts.since) return opts.since;
  const [[r]] = await pool.query(`SELECT DATE_FORMAT(MAX(applied_at), '%Y-%m-%d %H:%i:%s') AS m FROM ${TABLE}`);
  if (!r || !r.m) return new Date(Date.parse(DEFAULT_SINCE + 'T00:00:00+09:00')).toISOString();
  return new Date(OL.wallMs(OL.minusDays(r.m, 1)) - 9 * 3600 * 1000).toISOString(); // 日本時間の壁時計 → UTC
}

/** 申込内容の列だけ upsert(判定の列・STOC列は触らない)。新規の件数を返す。dryRun なら書かない */
async function upsertRows(pool, rows, dryRun) {
  let created = 0;
  for (const part of chunks(rows, CHUNK)) {
    const [ex] = await pool.query(`SELECT id FROM ${TABLE} WHERE id IN (?)`, [part.map((r) => r.id)]);
    const have = new Set(ex.map((r) => r.id));
    created += part.filter((r) => !have.has(r.id)).length;
    if (dryRun) continue;
    const vals = part.map((r) => [r.id, r.applied_at, r.company_name, r.representative, r.phone, r.phone_digits, r.email, r.industry, r.entered_by, r.source, r.source_id, r.marketing_opt_in]);
    await pool.query(
      `INSERT INTO ${TABLE} (id, applied_at, company_name, representative, phone, phone_digits, email, industry, entered_by, source, source_id, marketing_opt_in, fetched_at)
       VALUES ${part.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,NOW())').join(',')}
       ON DUPLICATE KEY UPDATE applied_at = VALUES(applied_at), company_name = VALUES(company_name), representative = VALUES(representative), phone = VALUES(phone), phone_digits = VALUES(phone_digits),
         email = VALUES(email), industry = VALUES(industry), entered_by = VALUES(entered_by), source = VALUES(source), source_id = VALUES(source_id), marketing_opt_in = VALUES(marketing_opt_in), fetched_at = NOW()`,
      vals.flat());
  }
  return created;
}

/** 判定する申込: 店が未決定(shop_id IS NULL)で、(申込日時が rematchDays 日以内)または(今回取った申込)。dryRun は、まだ表にない今回の新規分も足す */
async function loadTargets(pool, fetchedRows, rematchDays, dryRun) {
  const ids = fetchedRows.map((r) => r.id);
  const out = new Map();
  const fmt = `id, DATE_FORMAT(applied_at, '%Y-%m-%d %H:%i:%s') AS applied_at, source_id, phone_digits`;
  const [recent] = await pool.query(`SELECT ${fmt} FROM ${TABLE} WHERE shop_id IS NULL AND applied_at >= NOW() - INTERVAL ? DAY`, [rematchDays]);
  for (const r of recent) out.set(r.id, r);
  for (const part of chunks(ids, CHUNK)) {
    const [rs] = await pool.query(`SELECT ${fmt}, shop_id FROM ${TABLE} WHERE id IN (?)`, [part]);
    const inDb = new Set();
    for (const r of rs) { inDb.add(r.id); if (r.shop_id === null) out.set(r.id, r); }
    if (dryRun) for (const r of fetchedRows) if (part.includes(r.id) && !inDb.has(r.id)) out.set(r.id, r); // まだ表にない新規分(--dry-run)
  }
  return [...out.values()];
}

/** 判定に使うDBの問い合わせをまとめた ctx を作る(判定そのものは OL.decideMatch) */
async function makeContext(pool, targets) {
  const shopIds = [...new Set(targets.map((t) => OL.parseSourceId(t.source_id)).filter((x) => x !== null))];
  const have = new Set();
  for (const part of chunks(shopIds, CHUNK)) {
    const [rs] = await pool.query(`SELECT id FROM ${SHOPS} WHERE id IN (?)`, [part]);
    for (const r of rs) have.add(Number(r.id));
  }
  // id 一致の送信は、判定のときに店ごとに引く(最新の送信を1件)。先に読んで持っておく
  const latest = new Map();
  for (const t of targets) {
    const sid = OL.parseSourceId(t.source_id);
    if (sid === null || !have.has(sid)) continue;
    const [rs] = await pool.query(`SELECT id FROM ${SENDS} WHERE shop_id = ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1`, [sid, t.applied_at]);
    latest.set(sid + '|' + t.applied_at, rs.length ? { sendId: Number(rs[0].id) } : null);
  }
  // 電話番号の照合に回る申込(id で決まらないもの)がある範囲の送信記録を、まとめて読む
  const phoneTargets = targets.filter((t) => { const sid = OL.parseSourceId(t.source_id); return OL.isMatchablePhone(t.phone_digits) && !(sid !== null && have.has(sid)); });
  let phoneIndex = new Map();
  if (phoneTargets.length) {
    const times = phoneTargets.map((t) => OL.wallMs(t.applied_at));
    const lo = OL.minusDays(OL.wallString(Math.min(...times)), OL.MATCH_WINDOW_DAYS);
    const hi = OL.wallString(Math.max(...times));
    const [rows] = await pool.query(
      `SELECT w.id AS send_id, w.shop_id, DATE_FORMAT(w.created_at, '%Y-%m-%d %H:%i:%s') AS sent_at, s.phone
         FROM ${SENDS} w JOIN ${SHOPS} s ON s.id = w.shop_id
        WHERE w.created_at >= ? AND w.created_at <= ? AND s.phone IS NOT NULL AND s.phone <> ''`, [lo, hi]);
    phoneIndex = OL.buildPhoneIndex(rows);
  }
  return {
    hasShop: (id) => have.has(id),
    latestSendBefore: (id, at) => latest.get(id + '|' + at) || null,
    phoneIndex,
  };
}

/** 判定して書く(dryRun なら書かない)。件数を返す */
async function matchTargets(pool, targets, dryRun, out) {
  const st = { id: 0, phone: 0, multi: 0, none: 0 };
  if (!targets.length) return st;
  const ctx = await makeContext(pool, targets);
  for (const t of targets) {
    const d = OL.decideMatch(t, ctx);
    if (d.kind === 'id' || d.kind === 'phone') {
      st[d.kind]++;
      out(`  判定: 申込 ${t.id.slice(0, 8)} → 店ID ${d.shopId}(${d.kind === 'id' ? 'id一致' : '電話一致'}${d.sendId ? '・送信ID ' + d.sendId : ''})`);
      if (!dryRun) await pool.query(`UPDATE ${TABLE} SET shop_id = ?, send_id = ?, match_method = ?, matched_at = NOW(), match_note = NULL WHERE id = ? AND shop_id IS NULL`, [d.shopId, d.sendId, d.kind, t.id]);
    } else if (d.kind === 'multi') {
      st.multi++;
      if (!dryRun) await pool.query(`UPDATE ${TABLE} SET match_note = ? WHERE id = ? AND shop_id IS NULL AND (match_note IS NULL OR match_note <> ?)`, [d.note, t.id, d.note]);
    } else st.none++;
  }
  return st;
}

/** 取り込み本体。pool と opts を受ける(終了コードを返す)。env は { url, token } */
async function run(pool, opts, env, { out = log, fetchImpl } = {}) {
  try { await pool.query(`SELECT 1 FROM ${TABLE} LIMIT 1`); } catch (e) {
    if (!isNoTable(e)) throw e;
    out(`申込の表(omiseni_listing_requests)がありません。先に ${MIGRATION} を適用してください(mysql --default-character-set=utf8mb4 < ${MIGRATION})。`);
    return 1;
  }
  const since = await decideSince(pool, opts);
  out(`取得開始: ${since} 以降${opts.dryRun ? '(--dry-run・何も書きません)' : ''}`);
  const got = await OL.fetchAllListings({ url: env.url, token: env.token, since, fetchImpl });
  const created = await upsertRows(pool, got.rows, opts.dryRun);
  const targets = await loadTargets(pool, got.rows, opts.rematchDays, opts.dryRun);
  const st = await matchTargets(pool, targets, opts.dryRun, out);
  if (got.invalid) out(`読めない行を${got.invalid}件飛ばしました(id か申込日時が正しくない)`);
  out(`まとめ${opts.dryRun ? '(--dry-run・何も書いていません)' : ''}: 取得${got.rows.length}件・新規${created}件・id一致${st.id}・電話一致${st.phone}・複数一致で保留${st.multi}(判定した申込${targets.length}件、該当なし${st.none}件)`);
  return 0;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error('エラー: ' + e.message); return 2; }
  try { require('dotenv').config(); } catch { /* なくても動く */ }
  const token = process.env.OMISENI_EXPORT_TOKEN;
  if (!token) {
    console.error('エラー: OMISENI_EXPORT_TOKEN が設定されていません。サーバーの .env(/var/www/webdock/.env)に次の1行を足してください(値はお店発見伝の管理者から受け取る)。\n  OMISENI_EXPORT_TOKEN=(受け取ったトークン)\n  ※ 読み出し口を変えるときだけ OMISENI_EXPORT_URL=(URL) も足す(省略時 ' + OL.DEFAULT_EXPORT_URL + ')');
    return 2;
  }
  const env = { url: process.env.OMISENI_EXPORT_URL || OL.DEFAULT_EXPORT_URL, token };
  if (!acquireLock(LOCK_PATH)) { log('別の取り込みが動いています(ロック中)。終了します'); return 0; }
  const { createWarehousePool } = require('./find-forms');
  const pool = createWarehousePool();
  try { return await run(pool, opts, env); } catch (e) { log('エラー: ' + e.message); return 1; } finally { await pool.end(); releaseLock(LOCK_PATH); }
}

module.exports = { parseArgs, decideSince, upsertRows, loadTargets, makeContext, matchTargets, run, LOCK_PATH, TABLE, MIGRATION, DEFAULT_SINCE };
if (require.main === module) main().then((c) => process.exit(c));
