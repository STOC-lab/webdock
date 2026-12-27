'use strict';
/**
 * 同じ問い合わせフォームへの送信・配信停止と同じフォーム・お店発見伝に登録済みの店の除外。DB・ネット不要。
 * 偽のDB(mysql2 の createPool を差し替え)と偽の診断で、cli/batch-scan.js の main() をそのまま動かす。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const WS = require('../src/warehouseSends');
const EX = require('../src/exclusions');

let pass = 0, fail = 0;
/** 比較は、オブジェクトのキーの順を問わない(理由ごとの件数は、出てきた順に並ぶため) */
const norm = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));
function eq(a, b, msg) {
  if (norm(a) === norm(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);

const R = EX.REASON;
const form = (x) => `https://${x}.example.jp/contact`;
// 倉庫の店: [店ID, フォームURL]
const SHOPS = [
  [101, form('a') + '/'], [102, 'https://A.EXAMPLE.jp/contact'], // 101は昨日送信済み。102は同じフォーム(大文字・末尾の/違い)
  [103, form('b')], // 送っていない
  [104, form('c')], // 40日前に送信
  [105, form('d')], [106, form('d') + '/'], // 105は失敗だけ
  [107, form('e')], [108, form('e') + '/'], // 107はスキップだけ
  [201, form('o2')], [202, form('o')], [203, form('o2') + '/'], // 201は配信停止(100日前に o へ送った。今のフォームは o2)
  [301, form('g')], // お店発見伝に登録済み
];
const SENDS = [
  { shop: 101, url: form('a'), status: 'success', days: 1 },
  { shop: 104, url: form('c'), status: 'pending', days: 40 },
  { shop: 105, url: form('d'), status: 'failed', days: 1 },
  { shop: 107, url: form('e'), status: 'skipped', days: 1 },
  { shop: 201, url: form('o'), status: 'success', days: 100 },
];
const DB = { shops: SHOPS, sends: SENDS, optOut: [201], omiseni: [301] };

const dbError = (errno, code, msg) => Object.assign(new Error(msg), { errno, code });
const noTable = () => dbError(1146, 'ER_NO_SUCH_TABLE', "Table doesn't exist");
const denied = () => dbError(1142, 'ER_TABLEACCESS_DENIED_ERROR', 'SELECT command denied');

/** 偽のDB。fail: [[正規表現, 例外を作る関数]] */
function fakeDb(data, failures = []) {
  const log = [];
  const inserted = [];
  const failed = () => data.sends.filter((s) => ['failed', 'skipped'].includes(s.status) && !data.sends.some((o) => o.shop === s.shop && o.status === 'success'));
  const formOf = (id) => (data.shops.find((s) => s[0] === id) || [])[1];
  const answer = (sql, params) => {
    for (const [re, make] of failures) if (re.test(sql)) throw make();
    if (/WHERE 1 = 0/.test(sql)) return [];
    if (/information_schema\.COLUMNS/.test(sql)) return [{ n: 1 }];
    if (/information_schema\.TABLES/.test(sql)) return [{ n: 1 }];
    if (/^SELECT id AS store_id/.test(sql)) {
      return data.shops.map(([id, url]) => ({ store_id: id, stoc_store_id: null, name: `店${id}`, url: `https://www.s${id}.example.jp/`, prefecture: '大阪府', category: '製造', form_url: url, form_captcha: 0, form_no_sales: 0, phone: '', address_raw: '' }));
    }
    if (/^SELECT COUNT\(\*\) AS n FROM stoc_master\.shops/.test(sql)) return [{ n: 0 }];
    if (/SELECT DISTINCT form_url_key AS k/.test(sql)) return data.sends.filter((s) => ['pending', 'success'].includes(s.status) && s.days <= params[0]).map((s) => ({ k: WS.formUrlKey(s.url) }));
    if (/w\.form_url_key AS k FROM stoc_master\.webdock_pages/.test(sql)) return data.sends.filter((s) => data.optOut.includes(s.shop)).map((s) => ({ k: WS.formUrlKey(s.url) }));
    if (/s\.form_url AS u/.test(sql)) return data.optOut.map((id) => ({ u: formOf(id) })).filter((r) => r.u);
    if (/^SELECT DISTINCT shop_id FROM stoc_master\.webdock_sends/.test(sql)) return data.sends.filter((s) => ['pending', 'success'].includes(s.status) && s.days <= params[0]).map((s) => ({ shop_id: s.shop }));
    if (/^SELECT DISTINCT shop_id FROM stoc_master\.webdock_pages/.test(sql)) return data.optOut.map((id) => ({ shop_id: id }));
    if (/^SELECT DISTINCT f\.shop_id/.test(sql)) return failed().map((s) => ({ shop_id: s.shop }));
    if (/^SELECT DISTINCT shop_id FROM stoc_master\.omiseni_listing_requests/.test(sql)) return data.omiseni.map((id) => ({ shop_id: id }));
    if (/^SELECT id, name, phone, address_raw, rating/.test(sql)) return params[0].map((id) => ({ id, name: `店${id}`, website_url: `https://www.s${id}.example.jp/` }));
    return [];
  };
  const query = async (sql, params) => { log.push(sql); return [answer(sql, params)]; };
  const conn = { async beginTransaction() {}, async commit() {}, async rollback() {}, release() {}, async query(sql, params) { log.push(sql); if (/webdock_sends/.test(sql)) inserted.push(...params[0]); return [{}]; } };
  return { log, inserted, query, async getConnection() { return conn; }, async end() {} };
}

/** 偽のDBで main() を動かす。mode: 'list' | 'count' | 'scan'(診断つきの直接送信・試し) | 'stoc'(営業管理経由・試し) */
async function run(mode, { extra = [], failures = [], data = DB } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dedupe-'));
  const db = fakeDb(data, failures);
  const realPool = mysql.createPool, realErr = console.error, realArgv = process.argv, cwd = process.cwd();
  const safeFetch = require('../src/safeFetch'), checks = require('../src/checks');
  const real = [safeFetch.fetchHomepage, safeFetch.withHttpProbe, checks.runChecks];
  const logs = [];
  mysql.createPool = () => db;
  safeFetch.fetchHomepage = async () => ({});
  safeFetch.withHttpProbe = async (p) => p;
  checks.runChecks = () => ({ results: [], grade: 'A', score: 100 });
  console.error = (m) => logs.push(String(m));
  const base = ['--source', 'warehouse', '--template', 'b2b', '--single-out', dir];
  const modeArgs = {
    list: ['--direct', '--no-scan', '--prefecture', '大阪府'],
    count: ['--direct', '--no-scan', '--count-only', '--prefecture', '大阪府'],
    scan: ['--direct', '--dry-run', '--prefecture', '大阪府'],
    stoc: ['--dry-run-stoc', '--prefecture', '大阪府'],
  }[mode];
  process.argv = ['node', 'batch-scan.js', ...base, ...modeArgs, ...extra];
  let error = null;
  const read = (n) => { const f = path.join(dir, n); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; };
  let out;
  try {
    process.chdir(dir);
    await require('../cli/batch-scan').main();
  } catch (e) { error = e; } finally {
    process.chdir(cwd);
    process.argv = realArgv; console.error = realErr; mysql.createPool = realPool;
    [safeFetch.fetchHomepage, safeFetch.withHttpProbe, checks.runChecks] = real;
    const json = read('result.json') ? JSON.parse(read('result.json')) : {};
    // 診断した店(診断つき・営業管理経由は scan_all.csv の1列目)
    const scanned = read('scan_all.csv').split('\r\n').slice(1).filter(Boolean).map((l) => Number(l.split(',')[0])).sort((a, b) => a - b);
    out = { error, json, summary: read('まとめ.txt'), scanned, pre: json.preExcluded || {}, recorded: db.inserted.map((v) => v[0]), logs: logs.join('\n'), db };
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

const COMMON = { [R.whResend]: 1, [R.whFailed]: 2, [R.whOptOut]: 1 };

(async () => {
  // ---- 送信リストだけ作る ----
  {
    const r = await run('list');
    ok(!r.error, 'リスト: エラーなし: ' + (r.error && r.error.stack));
    eq(r.recorded, [103, 104, 106, 108], 'リスト: 違うフォーム・N日より前・失敗/スキップだけのフォームは残る');
    eq(r.pre, { ...COMMON, [R.omiseni]: 1, [R.whOptOutForm]: 2, [R.whSentForm]: 1 }, 'リスト: 理由ごとの件数(店IDで外れた店は今までの理由のまま)');
    for (const [k, n] of [[R.omiseni, 1], [R.whOptOutForm, 2], [R.whSentForm, 1]]) ok(r.summary.includes(`・${k}: ${n}社`), 'まとめ: ' + k);
    const l = await run('list', { extra: ['--limit', '2'] });
    eq([l.recorded, l.json.pickedCount, l.json.cutCount], [[103, 104], 4, 2], '上限は除外のあとで数える');
  }
  // ---- 件数だけ ----
  {
    const r = await run('count');
    ok(!r.error, '件数: エラーなし');
    eq([r.json.available, r.recorded], [4, []], '件数: 除外のあと・何も書かない');
    eq(r.pre, { ...COMMON, [R.omiseni]: 1, [R.whOptOutForm]: 2, [R.whSentForm]: 1 }, '件数: 理由ごと');
    ok(r.summary.includes(`・${R.whSentForm}: 1社`) && r.summary.includes(`・${R.omiseni}: 1社`), '件数: まとめ');
  }
  // ---- 診断つきの直接送信: お店発見伝では外さない ----
  {
    const r = await run('scan');
    ok(!r.error, '診断: エラーなし: ' + (r.error && r.error.stack));
    eq(r.scanned, [103, 104, 106, 108, 301], '診断: フォームの除外は効く・お店発見伝の店は診断する');
    eq(r.pre, { ...COMMON, [R.whOptOutForm]: 2, [R.whSentForm]: 1 }, '診断: 理由ごと');
    ok(!r.db.log.some((s) => /omiseni/.test(s)), '診断: お店発見伝の表は読まない');
    const l = await run('scan', { extra: ['--limit', '2'] });
    eq(l.scanned, [103, 104], '診断: 上限は除外のあと');
  }
  // ---- 再送用でもフォームの除外が効く ----
  {
    const data = {
      ...DB,
      shops: [...SHOPS, [401, form('h')], [402, form('h') + '/'], [403, form('o')]],
      sends: [...SENDS, { shop: 401, url: form('h'), status: 'failed', days: 3 }, { shop: 402, url: form('h'), status: 'success', days: 2 }, { shop: 403, url: form('o'), status: 'failed', days: 200 }],
    };
    for (const mode of ['list', 'scan']) {
      const r = await run(mode, { data, extra: ['--only-failed'] });
      ok(!r.error, '再送用: エラーなし');
      eq(mode === 'list' ? r.recorded : r.scanned, [105, 107], `再送用(${mode}): 送信済み・配信停止と同じフォームは外れる`);
      eq([r.pre[R.whSentForm], r.pre[R.whOptOutForm]], [1, 1], `再送用(${mode}): 件数`);
    }
  }
  // ---- 営業管理経由(送信先URLのある行だけ) ----
  {
    const r = await run('stoc');
    ok(!r.error, '営業管理経由: エラーなし: ' + (r.error && r.error.stack));
    eq(r.scanned, [103, 104, 105, 106, 107, 108, 301], '営業管理経由: 送信済み・配信停止と同じフォームは外れる');
    eq([r.pre[R.whSentForm], r.pre[R.whOptOutForm], r.pre[R.omiseni]], [2, 3, undefined], '営業管理経由: 件数(店IDが営業管理にないので101・201もフォームで外れる)');
    const nt = await run('stoc', { failures: [[/webdock_sends|webdock_pages/, noTable]] });
    ok(!nt.error && nt.logs.includes('warehouse_migrate_010.sql'), '営業管理経由: 移行010が未適用なら今までどおり警告して続ける');
    const ng = await run('stoc', { failures: [[/SELECT DISTINCT form_url_key AS k/, () => new Error('boom')]] });
    ok(ng.error && ng.error.stocCheck, '営業管理経由: それ以外の読み取りエラーは中止');
  }
  // ---- 読み取りの失敗 ----
  {
    for (const [name, re] of [['送信済みフォーム', /SELECT DISTINCT form_url_key AS k/], ['配信停止の送信履歴', /w\.form_url_key AS k/], ['配信停止の店のフォーム', /s\.form_url AS u/]]) {
      for (const mode of ['list', 'count', 'scan']) {
        for (const make of [() => new Error('boom'), noTable, denied]) {
          const r = await run(mode, { failures: [[re, make]] });
          ok(r.error && r.error.stocCheck && !r.recorded.length && !r.summary, `${name}を読めなければ中止(${mode} ${make().message})`);
        }
      }
    }
    const nt = await run('list', { failures: [[/omiseni_listing_requests/, noTable]] });
    ok(!nt.error && nt.logs.includes('warehouse_migrate_015.sql'), 'お店発見伝: 表がなければ警告して続ける');
    eq([nt.recorded, nt.pre[R.omiseni]], [[103, 104, 106, 108, 301], undefined], 'お店発見伝: 表がなければこの除外だけ飛ばす');
    for (const [name, make] of [['権限', denied], ['その他', () => new Error('boom')]]) {
      for (const re of [/omiseni_listing_requests/, /^SELECT DISTINCT shop_id FROM stoc_master\.omiseni/]) { // 事前確認で失敗 / 読み出しで失敗
        const r = await run('list', { failures: [[re, make]] });
        ok(r.error && r.error.stocCheck && !r.recorded.length, `お店発見伝: ${name}の読み取りエラーは中止`);
        if (name === '権限') ok(r.error.message.includes("GRANT SELECT ON stoc_master.omiseni_listing_requests TO '"), 'お店発見伝: 必要なGRANTを出す');
      }
    }
  }
  console.log(`dedupe: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log(e); process.exit(1); });
