'use strict';

/**
 * 食べログ・ホットペッパービューティー(HPB)の CSV / TSV を、掲載の表(sql/warehouse_migrate_016.sql)へ取り込む部品。
 *   cli/source-import.js と管理画面の集計から使う。倉庫の店の表(stoc_master.shops)には触らない(名寄せは次の段階)。
 *   ファイルは少しずつ読み(大きくてもメモリを食わない)、batch 行ずつまとめて upsert する。
 */

const { isTransient, withRetry } = require('./dbRetry');
const fs = require('fs');
const path = require('path');
const wh = require('./warehouse');

/* ---------- 取り込み元ごとの列 ---------- */
// cols: [表の列, 見出し, 種類, 最大の文字数]。ここにない見出しは extra(JSON)に入れる
const SPECS = {
  tabelog: {
    label: '食べログ',
    table: 'stoc_master.tabelog_listings',
    required: ['店舗コード', '店名', 'TEL', '住所', '店舗緯度', '店舗経度'],
    cols: [
      ['shop_code', '店舗コード', 'code'], ['name', '店名', 'text', 255], ['genre', 'ジャンル', 'text', 255],
      ['tel', 'TEL', 'text', 100], ['reserve_tel', '予約専用TEL', 'text', 100], ['postal', '郵便番号', 'text', 16], ['address', '住所', 'text', 500],
      ['homepage_url', 'ホームページ', 'text', 1000], ['official_account', '公式アカウント', 'text', 1000], ['open_date_raw', 'オープン日', 'text', 100],
      ['business_status', '店舗状況', 'text', 100], ['rating', '評価', 'rating'], ['review_count', '口コミ件数', 'count'], ['paid_member', '有料会員', 'text', 50],
      ['lat', '店舗緯度', 'lat'], ['lng', '店舗経度', 'lng'], ['detail_url', '詳細ページURL', 'text', 1000], ['fetched_at', '取得日時', 'datetime'],
    ],
    derived: ['prefecture', 'open_date', 'open_date_precision', 'tel_digits', 'reserve_tel_digits', 'has_homepage', 'extra'],
  },
  hpb: {
    label: 'HPB',
    table: 'stoc_master.hpb_listings',
    required: ['店舗コード', '店舗名', '電話番号', '住所', '緯度', '経度'],
    cols: [
      ['shop_code', '店舗コード', 'code'], ['name', '店舗名', 'text', 255], ['name_kana', '店舗名カナ', 'text', 255], ['category', '分類', 'text', 255],
      ['tel', '電話番号', 'text', 100], ['postal', '郵便番号', 'text', 16], ['address', '住所', 'text', 500], ['homepage_url', 'お店のホームページ', 'text', 1000],
      ['rating', 'サロン平均点', 'rating'], ['review_count', '口コミ数', 'count'], ['lat', '緯度', 'lat'], ['lng', '経度', 'lng'],
      ['detail_url', 'ページURL', 'text', 1000], ['area', 'エリア', 'text', 255], ['fetched_at', '取得日時', 'datetime'],
    ],
    derived: ['prefecture', 'tel_digits', 'has_homepage', 'extra'],
  },
};
// 収集ツールの実際の見出しが上の名前と違うもの(表記は NFKC 後)。括弧を一律に落とすと「予算(お店より)」などが重なり、
// 測地系の違う緯度経度も黙って受け付けてしまうので、分かっている別名だけを書く
const HEADER_ALIASES = { 店舗緯度: ['店舗緯度(世界測地系)'], 店舗経度: ['店舗経度(世界測地系)'] };
const specOf = (source) => {
  if (!Object.prototype.hasOwnProperty.call(SPECS, source)) throw new Error('取り込み元は tabelog か hpb を指定してください: ' + source);
  return SPECS[source];
};
const columnsOf = (spec) => [...spec.cols.map((c) => c[0]), ...spec.derived];

/* ---------- CSV / TSV を少しずつ読む ---------- */
const MAX_FIELD = 1024 * 1024; // 1項目がこれを超えるのは、引用符の閉じ忘れとみなす

/** 区切り文字(タブかカンマ)の表を読む(ダブルクォート・項目内の改行や区切りに対応)。push(文字列) と end() が、できあがった行の配列を返す。空行は捨てる */
function createRowParser(delim = '\t') {
  let row = [], field = '', inQ = false, quoteSeen = false, skipLf = false, sawAny = false;
  let out = [];
  const endRow = () => {
    row.push(field); field = '';
    if (!(row.length === 1 && row[0] === '' && !sawAny)) out.push(row);
    row = []; sawAny = false;
  };
  const feed = (c) => {
    if (skipLf) { skipLf = false; if (c === '\n') return; }
    if (inQ) {
      if (quoteSeen) {
        quoteSeen = false;
        if (c === '"') { field += '"'; return; }
        inQ = false; // 直前の " が閉じ引用符。この文字は引用符の外として読む
      } else {
        if (c === '"') { quoteSeen = true; return; }
        field += c;
        if (field.length > MAX_FIELD) throw new Error('引用符(")が閉じていない項目があります');
        return;
      }
    }
    if (c === '"' && field === '') { inQ = true; sawAny = true; return; }
    if (c === delim) { row.push(field); field = ''; sawAny = true; return; }
    if (c === '\r') { skipLf = true; endRow(); return; }
    if (c === '\n') { endRow(); return; }
    field += c; sawAny = true;
    if (field.length > MAX_FIELD) throw new Error('長すぎる項目があります');
  };
  const take = () => { const r = out; out = []; return r; };
  return {
    push(text) { for (let i = 0; i < text.length; i++) feed(text[i]); return take(); },
    end() {
      if (inQ && !quoteSeen) throw new Error('引用符(")が閉じていないままファイルが終わりました');
      inQ = false;
      if (field !== '' || row.length || sawAny) endRow();
      return take();
    },
  };
}

/** 先頭の部分から文字コードを決める(UTF-8 の BOM → UTF-8、UTF-8 として読める → UTF-8、それ以外は Shift_JIS(CP932)) */
function detectEncoding(head) {
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 'utf-8';
  try { new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true }); return 'utf-8'; } catch { return 'shift_jis'; }
}

/** ファイルの行(セル配列)を順に返す。区切りは、見出し行にタブとカンマのどちらが多いかで決める */
async function* readRows(file, { chunkSize = 1 << 20 } = {}) {
  let parser = null;
  let decoder = null;
  const decode = (buf, stream) => {
    try { return decoder.decode(buf, { stream }); } catch { throw new Error('文字コードを読めない箇所があります(UTF-8 か Shift_JIS にしてください)'); }
  };
  let head = Buffer.alloc(0);
  const start = () => {
    const enc = detectEncoding(head);
    decoder = new TextDecoder(enc, { fatal: enc === 'utf-8' });
    const text = decode(head, true);
    parser = createRowParser(wh.detectDelimiter(text.split(/\r|\n/, 1)[0]));
    head = Buffer.alloc(0);
    return parser.push(text);
  };
  for await (const chunk of fs.createReadStream(file, { highWaterMark: chunkSize })) {
    if (!decoder) {
      head = Buffer.concat([head, chunk]);
      if (head.length < 64 * 1024) continue; // 判定に使う分がたまるまで
      yield* start();
    } else yield* parser.push(decode(chunk, true));
  }
  if (!decoder) yield* start();
  yield* parser.push(decode(Buffer.alloc(0), false));
  yield* parser.end();
}

/* ---------- 値の読み取り ---------- */
const nfkc = (v) => String(v === null || v === undefined ? '' : v).normalize('NFKC').trim();
const headerKey = (h) => nfkc(String(h).replace(/^\ufeff/, ''));

/** 見出し行 → { 列の位置の表, ないと困る列の名前 } */
function mapHeader(cells, source) {
  const spec = specOf(source);
  const index = new Map();
  cells.forEach((h, i) => { const k = headerKey(h); if (k && !index.has(k)) index.set(k, i); });
  for (const [title, aliases] of Object.entries(HEADER_ALIASES)) {
    if (index.has(title)) continue;
    const found = aliases.find((a) => index.has(a));
    if (found) index.set(title, index.get(found));
  }
  const missing = spec.required.filter((h) => !index.has(headerKey(h)));
  return { headers: cells.map((h) => String(h).replace(/^\ufeff/, '').trim()), index, missing };
}

/** 電話欄の最初の番号を数字だけにする(0から始まる9〜11桁)。読めなければ null */
function telDigits(v) {
  const s = nfkc(v).replace(/[‐-―−ー]/g, '-');
  const m = /(\+81[- ]?)?\(?\d[\d\-() ]{6,}\d/.exec(s);
  if (!m) return null;
  let d = m[0].replace(/\D/g, '');
  if (m[1]) d = '0' + d.slice(2).replace(/^0/, '');
  return /^0\d{8,10}$/.test(d) ? d : null;
}

const validDate = (y, m, d) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 1000 && y <= 2100 && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const p2 = (n) => String(n).padStart(2, '0');

/**
 * オープン日。対応: 2023年4月12日 / 2023年4月(上旬・中旬・下旬など後ろに文字があってもよい) / 2023/04/12・2023-4-12・2023.4.12 / 2023/04。
 * 月までのときは1日にして precision='month'。年だけ・読めない・ありえない日付は date=null
 */
function parseOpenDate(v) {
  const s = nfkc(v).replace(/\s+/g, '');
  const m = /^(\d{4})年(\d{1,2})月(?:(\d{1,2})日)?/.exec(s) || /^(\d{4})([\/.-])(\d{1,2})(?:\2(\d{1,2}))?(?![\d\/.-])/.exec(s);
  if (!m) return { date: null, precision: null };
  const [y, mo, d] = m.length === 5 ? [m[1], m[3], m[4]] : [m[1], m[2], m[3]];
  if (!validDate(Number(y), Number(mo), d === undefined ? 1 : Number(d))) return { date: null, precision: null };
  return { date: `${y}-${p2(mo)}-${p2(d === undefined ? 1 : d)}`, precision: d === undefined ? 'month' : 'day' };
}

/** 評価(0〜5)。「-」や空は null */
function parseRating(v) {
  const s = nfkc(v);
  if (!/^\d(\.\d+)?$/.test(s)) return null;
  const x = Number(s);
  return x <= 5 ? Math.round(x * 100) / 100 : null;
}
/** 口コミ件数(「158人」「1,234件」→ 数字)。「-人」や空など、読めなければ null */
function parseCount(v) {
  const m = /^(\d{1,3}(?:,\d{3})+|\d+)\s*(?:件|人)?$/.exec(nfkc(v));
  if (!m) return null;
  const x = Number(m[1].replace(/,/g, ''));
  return x <= 2147483647 ? x : null;
}
/** 取得日時 → 'YYYY-MM-DD HH:MM:SS'。読めなければ null */
function parseDateTime(v) {
  const m = /^(\d{4})[\/年.-](\d{1,2})[\/月.-](\d{1,2})日?(?:[ T]+(\d{1,2})[:時](\d{1,2})(?:[:分](\d{1,2}))?)?/.exec(nfkc(v));
  if (!m) return null;
  const [, y, mo, d, h = 0, mi = 0, se = 0] = m;
  if (!validDate(Number(y), Number(mo), Number(d)) || h > 23 || mi > 59 || se > 59) return null;
  return `${y}-${p2(mo)}-${p2(d)} ${p2(h)}:${p2(mi)}:${p2(se)}`;
}
const hasHomepage = (v) => (/(https?:\/\/|www\.)[^\s]+/i.test(nfkc(v)) ? 1 : 0);
const clip = (s, n) => (s.length > n ? s.slice(0, n) : s);

/** 1行を表の列の形にする。取り込めない行(列の数が違う・店舗コードか店名がない)は null */
function toRecord(cells, header, source) {
  const spec = specOf(source);
  const n = header.headers.length;
  // 列の数が違う行は、値の中のタブや改行で崩れた可能性があるので取り込まない(末尾の余分な空欄は許す)
  if (cells.length < n || cells.slice(n).some((c) => c !== '')) return null;
  const rec = {};
  const used = new Set();
  const extra = {};
  for (const [col, title, type, max] of spec.cols) {
    const i = header.index.get(headerKey(title));
    const raw = i === undefined ? '' : String(cells[i]).trim();
    if (i !== undefined) used.add(i);
    if (type === 'code') rec[col] = raw;
    else if (type === 'text') rec[col] = raw ? clip(raw, max) : null;
    else if (type === 'rating') rec[col] = parseRating(raw);
    else if (type === 'count') rec[col] = parseCount(raw);
    else if (type === 'lat' || type === 'lng') rec[col] = raw;
    else if (type === 'datetime') { rec[col] = parseDateTime(raw); if (raw && !rec[col]) extra[title] = clip(raw, 100); }
  }
  if (!rec.shop_code || rec.shop_code.length > 64 || !rec.name) return null;
  Object.assign(rec, wh.cleanLatLng(rec.lat, rec.lng)); // 国内の範囲外・偽の固定点・片方だけは両方 null(倉庫の取り込みと同じ)
  header.headers.forEach((h, i) => {
    const v = String(cells[i]).trim();
    if (h && v && !used.has(i)) extra[h] = clip(v, 10000);
  });
  rec.prefecture = wh.prefectureOf(nfkc(rec.address).replace(/^〒?\s*\d{3}-?\d{4}\s*/, ''), null);
  rec.tel_digits = telDigits(rec.tel);
  if (source === 'tabelog') {
    rec.reserve_tel_digits = telDigits(rec.reserve_tel);
    const od = parseOpenDate(rec.open_date_raw);
    rec.open_date = od.date;
    rec.open_date_precision = od.precision;
  }
  rec.has_homepage = hasHomepage(rec.homepage_url);
  rec.extra = Object.keys(extra).length ? JSON.stringify(extra) : null;
  return rec;
}

/* ---------- DB ---------- */
/** first_seen_at は入れるときだけ。更新では last_seen_at・seen_count・各列を新しい内容にする */
function upsertSql(source, n, { repeat = false } = {}) {
  const spec = specOf(source);
  const cols = columnsOf(spec);
  const ph = '(' + cols.map(() => '?').join(',') + ',?,NOW(),NOW(),1)';
  return `INSERT INTO ${spec.table} (${cols.join(',')},last_file,first_seen_at,last_seen_at,seen_count) VALUES ${Array(n).fill(ph).join(',')}
ON DUPLICATE KEY UPDATE ${cols.filter((c) => c !== 'shop_code').map((c) => `${c} = VALUES(${c})`).join(', ')},
  last_file = VALUES(last_file), last_seen_at = NOW()${repeat ? '' : ', seen_count = seen_count + 1'}`; // repeat: 同じファイルの中の2回目以降は回数を増やさない
}

async function writeBatch(pool, source, batch, fileName, stats, { dryRun, seen }) {
  const spec = specOf(source);
  // 同じ店舗コードがファイルの中に2回以上あれば後の行で上書きし、2回目以降は「重複」に数える(新規・更新には数えない)
  const byCode = new Map();
  const repeated = new Set();
  for (const r of batch) {
    if (seen.has(r.shop_code)) { stats.duplicates++; if (!byCode.has(r.shop_code)) repeated.add(r.shop_code); }
    seen.add(r.shop_code);
    byCode.set(r.shop_code, r);
  }
  const fresh = [...byCode.values()].filter((r) => !repeated.has(r.shop_code));
  let existing = new Set();
  if (fresh.length) {
    try {
      const [rows] = await pool.query(`SELECT shop_code FROM ${spec.table} WHERE shop_code IN (?)`, [fresh.map((r) => r.shop_code)]);
      existing = new Set(rows.map((r) => String(r.shop_code)));
    } catch (e) {
      if (!(dryRun && e && e.code === 'ER_NO_SUCH_TABLE')) throw e; // 試し取り込みは、表を作る前でも件数を出せる
    }
  }
  if (!dryRun) {
    const cols = columnsOf(spec);
    for (const [recs, repeat] of [[fresh, false], [[...repeated].map((c) => byCode.get(c)), true]]) {
      if (!recs.length) continue;
      const params = [];
      for (const r of recs) { for (const c of cols) params.push(r[c] === undefined ? null : r[c]); params.push(fileName); }
      await withRetry(() => pool.query(upsertSql(source, recs.length, { repeat }), params)); // 自動コミットの1文なので、やり直しても二重にならない
    }
  }
  const inserted = fresh.filter((r) => !existing.has(r.shop_code)).length;
  stats.inserted += inserted;
  stats.updated += fresh.length - inserted;
}

/**
 * 1ファイルを取り込む。戻り: { files, rows, inserted, updated, duplicates, skipped, errors, message }(rows = inserted + updated + duplicates + skipped)
 * 失敗(必須の列がない・読めない・DBのエラー・ほとんどの行が読めない)は errors=1 と message。
 */
async function importFile({ source, file, pool, dryRun = false, batch = 1000 }) {
  specOf(source);
  const stats = { files: 1, rows: 0, inserted: 0, updated: 0, duplicates: 0, skipped: 0, errors: 0, message: '' };
  const fileName = clip(path.basename(file), 255);
  const seen = new Set(); // このファイルで出てきた店舗コード
  let runId = null;
  try {
    let header = null;
    let pending = [];
    for await (const cells of readRows(file)) {
      if (!header) {
        header = mapHeader(cells, source);
        if (header.missing.length) throw new Error('必須の列がありません: ' + header.missing.join('、'));
        if (!dryRun) {
          const [r] = await pool.query('INSERT INTO stoc_master.source_import_runs (source, file_name, started_at) VALUES (?, ?, NOW())', [source, fileName]);
          runId = r.insertId;
        }
        continue;
      }
      stats.rows++;
      const rec = toRecord(cells, header, source);
      if (!rec) { stats.skipped++; continue; }
      pending.push(rec);
      if (pending.length >= batch) { await writeBatch(pool, source, pending, fileName, stats, { dryRun, seen }); pending = []; }
    }
    if (!header) throw new Error('見出しの行がありません(空のファイルです)');
    if (pending.length) await writeBatch(pool, source, pending, fileName, stats, { dryRun, seen });
    if (stats.skipped * 2 > stats.rows) throw new Error(`半分を超える行が読めませんでした(${stats.rows}行中${stats.skipped}行)。ファイルの形を確かめてください`);
  } catch (e) {
    if (isTransient(e)) throw e; // 接続の失敗はファイルの誤りではない(自動取り込みが次の回にやり直す)
    stats.errors = 1;
    stats.message = e && e.code === 'ER_NO_SUCH_TABLE' ? '掲載の表がありません(sql/warehouse_migrate_016.sql を適用してください)' : String(e.message).slice(0, 200);
  }
  if (runId !== null) {
    try {
      await pool.query('UPDATE stoc_master.source_import_runs SET finished_at = NOW(), rows_read = ?, inserted = ?, updated = ?, duplicates = ?, skipped = ?, errors = ? WHERE id = ?',
        [stats.rows, stats.inserted, stats.updated, stats.duplicates, stats.skipped, stats.message || null, runId]);
    } catch (e) { stats.errors = 1; stats.message = stats.message || '取り込みの記録を書けませんでした: ' + e.message; }
  }
  return stats;
}

/** 管理画面の集計。表がなければ ready:false */
async function listingStats(pool) {
  const out = [];
  for (const source of Object.keys(SPECS)) {
    const { label, table } = SPECS[source];
    try {
      const [[t]] = await pool.query(`SELECT COUNT(*) AS total, IFNULL(SUM(first_seen_at >= NOW() - INTERVAL 7 DAY), 0) AS recent FROM ${table}`);
      const [prefs] = await pool.query(`SELECT IFNULL(prefecture, '(不明)') AS prefecture, COUNT(*) AS n FROM ${table} GROUP BY prefecture ORDER BY n DESC LIMIT 10`);
      out.push({ source, label, ready: true, total: Number(t.total), recent: Number(t.recent), prefs: prefs.map((r) => ({ prefecture: r.prefecture, n: Number(r.n) })) });
    } catch (e) {
      if (!e || e.code !== 'ER_NO_SUCH_TABLE') throw e;
      out.push({ source, label, ready: false, total: 0, recent: 0, prefs: [] });
    }
  }
  return out;
}

module.exports = {
  SPECS, columnsOf, createRowParser, detectEncoding, readRows, mapHeader, telDigits, parseOpenDate, parseRating, parseCount, parseDateTime,
  hasHomepage, toRecord, upsertSql, importFile, listingStats,
};
