'use strict';
/**
 * お店発見伝(omiseni-go.jp)の無料掲載の申込を取り込み、「倉庫から問い合わせを送った店(stoc_master.webdock_sends)からの申込か」を判定する部分。
 * このファイルはDBに触れない(判定の決まり・電話番号の数字化・応答JSONの検証・取得のくり返しだけ)。DBへの読み書きは cli/import-omiseni-listings.js。
 *
 * 判定の決まり(decideMatch):
 *   (a) source_id が w<数字>(例 w123)で、その店が倉庫(shops)にある → 'id' 一致。send_id は申込日時より前の、その店の最新の送信(なければ NULL のまま id 一致)
 *   (b) そうでなければ、申込の電話番号と、申込日時の60日前〜申込日時に送信記録がある店の電話番号を照合する
 *         ちょうど1店 → 'phone' 一致 / 2店以上 → 判定せず match_note に「電話が複数の店と一致(N店)」 / 0店 → 何もしない
 *   - 電話番号は数字だけにそろえる(全角・ハイフン・空白・+81 を考慮)。10〜11桁以外と、0120/0800/0570 は照合に使わない
 *   - 店の電話欄は「,」「/」「、」などで複数の番号が入ることがあるので分けて数字化する
 *   - 「送信日時」は webdock_sends.created_at(送信リストを作って記録した日時)。sent_at は結果の取り込みで入る(結果ファイルの更新時刻・pending のうちは NULL)ので使わない。送信の成功・失敗は問わない
 * 日時は 'YYYY-MM-DD HH:MM:SS' の日本時間の文字列で扱う(倉庫DBの DATETIME と同じ)。
 */

const MATCH_WINDOW_DAYS = 60;
const DEFAULT_EXPORT_URL = 'https://omiseni-go.jp/api/free-listing/export';
const PAGE_LIMIT = 500;
const MAX_PAGES = 200;

const FULL_DIGITS = { '０': '0', '１': '1', '２': '2', '３': '3', '４': '4', '５': '5', '６': '6', '７': '7', '８': '8', '９': '9' };
const toHalf = (v) => String(v === null || v === undefined ? '' : v)
  .replace(/[０-９]/g, (c) => FULL_DIGITS[c])
  .replace(/[＋]/g, '+')
  .replace(/[（]/g, '(').replace(/[）]/g, ')');

/**
 * 電話番号を数字だけにする。全角は半角にし、ハイフン・空白などは捨てる。
 * 先頭が +81 なら国内表記(先頭 0)に直す。「+81 (0)90…」のように 0 が重なるときは1つにする。
 */
function phoneDigits(v) {
  const s = toHalf(v).trim();
  let d = s.replace(/[^0-9]/g, '');
  if (/^\+\s*81/.test(s)) {
    d = '0' + d.slice(2).replace(/^0+/, '');
  }
  return d;
}

/** 照合に使える番号か(10〜11桁・0120/0800/0570 ではない) */
function isMatchablePhone(d) {
  return typeof d === 'string' && /^\d{10,11}$/.test(d) && !/^(0120|0800|0570)/.test(d);
}

const PHONE_SPLIT = /[,/、，／・;；\n]/;
/** 店の電話欄(複数の番号が入ることがある)から、照合に使える番号の一覧(数字だけ・重複なし) */
function shopPhoneNumbers(phone) {
  const out = [];
  for (const p of String(phone === null || phone === undefined ? '' : phone).split(PHONE_SPLIT)) {
    const d = phoneDigits(p);
    if (isMatchablePhone(d) && !out.includes(d)) out.push(d);
  }
  return out;
}

/** source_id(w123 など)から倉庫の店ID(shops.id)。取れなければ null */
function parseSourceId(v) {
  const m = /^w(\d{1,12})$/.exec(String(v === null || v === undefined ? '' : v).trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/* ---------- 日時(日本時間の文字列) ---------- */
const pad = (n) => String(n).padStart(2, '0');
/** Date → 'YYYY-MM-DD HH:MM:SS'(日本時間) */
function jstString(date) {
  const j = new Date(date.getTime() + 9 * 3600 * 1000);
  return `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())} ${pad(j.getUTCHours())}:${pad(j.getUTCMinutes())}:${pad(j.getUTCSeconds())}`;
}
/** ISO8601(UTC。zone がなければ UTC とみなす)→ 日本時間の文字列。読めなければ null */
function isoToJst(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso)) return null;
  const t = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : iso + 'Z');
  return Number.isNaN(t) ? null : jstString(new Date(t));
}
/** 日本時間の文字列 → 経過ミリ秒(日本時間の壁時計を UTC として読んだ値。差を取るためだけに使う) */
function wallMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
}
/** wallMs の逆(経過ミリ秒 → 日本時間の文字列) */
function wallString(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
/** 日本時間の文字列から days 日前の文字列 */
function minusDays(s, days) {
  const t = wallMs(s);
  return Number.isNaN(t) ? null : wallString(t - days * 86400000);
}

/* ---------- 応答JSONの検証 ---------- */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const clip = (v, n) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s.slice(0, n);
};

/**
 * 読み出し口の応答を検証して、表の列の形にそろえる。
 * 返り値: { rows: [...], nextSince: string|null, invalid: 読めずに捨てた行の数 }
 * 形が違う(rows が配列でない・next_since が文字列/null でない)ときは例外。1行ずつの不備(id が uuid でない・created_at が読めない)はその行だけ捨てる(個人情報は例外文に入れない)。
 */
function parseExportResponse(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('応答がJSONのオブジェクトではありません');
  if (!Array.isArray(json.rows)) throw new Error('応答に rows(配列)がありません');
  const ns = json.next_since;
  if (ns !== null && ns !== undefined && (typeof ns !== 'string' || !ns)) throw new Error('next_since は文字列か null にしてください');
  const rows = [];
  let invalid = 0;
  for (const r of json.rows) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !UUID_RE.test(r.id)) { invalid++; continue; }
    const applied = isoToJst(r.created_at);
    if (!applied) { invalid++; continue; }
    const phone = clip(r.phone, 64);
    const entered = clip(r.entered_by, 10);
    rows.push({
      id: r.id.toLowerCase(),
      applied_at: applied,
      company_name: clip(r.company_name, 255),
      representative: clip(r.representative, 255),
      phone,
      phone_digits: phone ? phoneDigits(phone).slice(0, 20) || null : null,
      email: clip(r.email, 255),
      industry: clip(r.industry, 100),
      entered_by: entered === 'owner' || entered === 'agent' ? entered : null,
      source: clip(r.source, 20),
      source_id: clip(r.source_id, 40),
      marketing_opt_in: r.marketing_opt_in === true ? 1 : r.marketing_opt_in === false ? 0 : null,
    });
  }
  return { rows, nextSince: ns || null, invalid };
}

/**
 * 読み出し口から since 以降の申込を、next_since をたどって全部取る。同じ id が重複して返ることがあるので id で1つにまとめる(あとのものを採用)。
 *   opts: { url, token, since(ISO8601), fetchImpl(省略時は組み込み fetch), limit, maxPages, timeoutMs }
 * 返り値: { rows, pages, invalid }。next_since が進まない(同じ値のまま)ときは、無限に取り続けないよう例外にする。
 */
async function fetchAllListings(opts) {
  const f = opts.fetchImpl || fetch;
  const limit = opts.limit || PAGE_LIMIT;
  const maxPages = opts.maxPages || MAX_PAGES;
  const byId = new Map();
  let since = opts.since;
  let pages = 0, invalid = 0;
  for (;;) {
    if (pages >= maxPages) throw new Error(`取得が${maxPages}ページを超えたので止めました(next_since が進んでいない可能性があります)`);
    const url = `${opts.url}${opts.url.includes('?') ? '&' : '?'}since=${encodeURIComponent(since)}&limit=${limit}`;
    let res;
    try {
      res = await f(url, { headers: { Authorization: `Bearer ${opts.token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(opts.timeoutMs || 30000) });
    } catch (e) { throw new Error('お店発見伝の読み出し口に接続できません: ' + (e && e.message ? e.message : e)); }
    if (!res.ok) throw new Error(`お店発見伝の読み出し口がエラーを返しました(HTTP ${res.status})${res.status === 401 || res.status === 403 ? '。OMISENI_EXPORT_TOKEN を確認してください' : ''}`);
    let json;
    try { json = await res.json(); } catch { throw new Error('お店発見伝の応答がJSONではありません'); }
    const p = parseExportResponse(json);
    pages++;
    invalid += p.invalid;
    for (const r of p.rows) byId.set(r.id, r);
    if (!p.nextSince) break;
    if (p.nextSince === since) throw new Error('next_since が進まないので止めました(同じ時刻の申込が1ページを超えている可能性があります)');
    since = p.nextSince;
  }
  return { rows: [...byId.values()], pages, invalid };
}

/* ---------- 判定 ---------- */
/**
 * 送信記録から電話番号の索引を作る。
 *   rows: [{ shop_id, send_id, sent_at('YYYY-MM-DD HH:MM:SS'), phone(店の電話欄) }]
 * 返り値: Map(番号 → [{ shopId, sendId, sentAt }])
 */
function buildPhoneIndex(rows) {
  const idx = new Map();
  for (const r of rows) {
    for (const d of shopPhoneNumbers(r.phone)) {
      const e = { shopId: Number(r.shop_id), sendId: Number(r.send_id), sentAt: String(r.sent_at) };
      const l = idx.get(d);
      if (l) l.push(e); else idx.set(d, [e]);
    }
  }
  return idx;
}

/** 申込日時の60日前〜申込日時の間に送信記録がある店のうち、番号が一致する店(店ごとに最新の送信)の一覧 */
function phoneCandidates(index, digits, appliedAt) {
  if (!isMatchablePhone(digits)) return [];
  const from = minusDays(appliedAt, MATCH_WINDOW_DAYS);
  const a = wallMs(appliedAt), lo = wallMs(from);
  const best = new Map();
  for (const e of index.get(digits) || []) {
    const t = wallMs(e.sentAt);
    if (!(t >= lo && t <= a)) continue;
    const cur = best.get(e.shopId);
    if (!cur || t > wallMs(cur.sentAt) || (t === wallMs(cur.sentAt) && e.sendId > cur.sendId)) best.set(e.shopId, e);
  }
  return [...best.values()];
}

/**
 * 1件の申込を判定する。
 *   listing: { applied_at, source_id, phone_digits }
 *   ctx: { hasShop(shopId) → boolean, latestSendBefore(shopId, appliedAt) → { sendId }|null, phoneIndex(buildPhoneIndex の結果。(b)で使う。省略時は空) }
 * 返り値: { kind:'id', shopId, sendId|null } / { kind:'phone', shopId, sendId } / { kind:'multi', count, note } / { kind:'none' }
 */
function decideMatch(listing, ctx) {
  const shopId = parseSourceId(listing.source_id);
  if (shopId !== null && ctx.hasShop(shopId)) {
    const s = ctx.latestSendBefore(shopId, listing.applied_at);
    return { kind: 'id', shopId, sendId: s ? s.sendId : null };
  }
  const c = phoneCandidates(ctx.phoneIndex || new Map(), listing.phone_digits, listing.applied_at);
  if (c.length === 1) return { kind: 'phone', shopId: c[0].shopId, sendId: c[0].sendId };
  if (c.length >= 2) return { kind: 'multi', count: c.length, note: `電話が複数の店と一致(${c.length}店)` };
  return { kind: 'none' };
}

module.exports = {
  MATCH_WINDOW_DAYS, DEFAULT_EXPORT_URL, PAGE_LIMIT,
  phoneDigits, isMatchablePhone, shopPhoneNumbers, parseSourceId,
  jstString, isoToJst, wallMs, wallString, minusDays,
  parseExportResponse, fetchAllListings, buildPhoneIndex, phoneCandidates, decideMatch,
};
