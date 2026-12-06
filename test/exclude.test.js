'use strict';
// 診断前の除外(送信済み・チェーン・除外ドメイン)、site_host の移行SQL・バックフィル・取り込みのテスト。DB不要(偽の接続)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { siteHostOf } = require('../src/siteHost');
const EX = require('../src/exclusions');
const { selectForScan } = require('../cli/batch-scan');
const { backfill, parseArgs } = require('../cli/warehouse-sitehost');
const { upsertSql } = require('../cli/warehouse-import');
const O = require('../src/outreachSingle');
const { loadTemplates } = require('../src/outreach');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);

(async () => {
  // ホスト名の取り出し
  eq(siteHostOf('https://www.Example.CO.jp/path?q=1'), 'example.co.jp', 'www除去・小文字');
  eq(siteHostOf('example.jp'), 'example.jp', 'スキームなし');
  eq(siteHostOf('http://shop.autozam.jp:8080/'), 'shop.autozam.jp', 'サブドメイン・ポートは落とす');
  eq(siteHostOf('//www.a.jp'), 'a.jp', '先頭//');
  eq([siteHostOf(''), siteHostOf(null), siteHostOf('http://'), siteHostOf('ht tp://x')], [null, null, null, null], '取り出せないものはnull');
  eq(siteHostOf('https://' + 'a'.repeat(260) + '.jp'), null, '255文字超はnull');

  // 除外ドメイン一覧
  const list = EX.parseExcludeDomains('﻿# コメント\nAutozam.JP # 理由\n\n  https://www.bunsen-kk.co.jp/  \nautozam.jp\nwww.dup.jp\n#x.jp\n');
  eq(list, ['autozam.jp', 'bunsen-kk.co.jp', 'dup.jp'], '一覧の解析(コメント・BOM・URL・重複)');
  ok(EX.matchesExcludeList('autozam.jp', list) && EX.matchesExcludeList('shop.autozam.jp', list) && EX.matchesExcludeList('www.autozam.jp', list), '完全一致・サブドメイン・www');
  ok(!EX.matchesExcludeList('notautozam.jp', list) && !EX.matchesExcludeList('autozam.jp.evil.com', list) && !EX.matchesExcludeList('', list), '部分一致はしない');
  const real = EX.loadExcludeDomains();
  ok(real.includes('autozam.jp') && real.includes('bunsen-kk.co.jp'), '同梱の一覧に autozam.jp / bunsen-kk.co.jp');
  eq(EX.loadExcludeDomains('/nonexistent/x.txt'), [], 'ファイルなしは空');

  // 診断前の除外(順序・件数・limit)
  const rows = [
    { store_id: '1', url: 'https://sent.jp', stocStoreId: '100' },
    { store_id: '2', url: 'https://www.autozam.jp/', stocStoreId: '101' },
    { store_id: '3', url: 'https://chain.jp', stocStoreId: '102' },
    { store_id: '4', url: 'https://ok1.jp', stocStoreId: '103' },
    { store_id: '5', url: 'https://ok2.jp', stocStoreId: '' },
    { store_id: '6', url: 'https://shop.bunsen-kk.co.jp', stocStoreId: '100' },
    { store_id: '7', url: 'https://ok3.jp', stocStoreId: '104' },
  ];
  const ctx = { resendSet: new Set([100]), excludeList: list, chainHosts: new Set(['chain.jp']) };
  const r = EX.applyPreScanExclusions(rows, ctx);
  eq(r.rows.map((x) => x.store_id), ['4', '5', '7'], '残る行');
  eq(r.counts, { 'WEBドック送信済み・送信予定': 2, '除外ドメイン指定': 1, 'チェーン・共通ドメイン': 1 }, '理由ごとの件数(送信済みが優先)');
  const lim = selectForScan(rows, ctx, 2);
  eq(lim.rows.map((x) => x.store_id), ['4', '5'], '除外のあとに limit');
  eq(selectForScan(rows, {}, 0).rows.length, 7, 'ctx なしは何も外さない');

  // 送信済みの店を読むSQL
  const q = EX.resendQuery('stoc_sales');
  ok(q.includes("JSON_UNQUOTE(JSON_EXTRACT(b.filter_json, '$.source')) = 'webdock_b2b'") && !/send_status/.test(q) && q.includes('JOIN stoc_sales.inquiry_export_batches b ON b.id = i.batch_id'), '送信済み: source=webdock_b2b の全明細(send_status 不問)');
  ok(q.includes('AND (i.approach_label IS NULL OR i.approach_label <> ?)') && EX.MEO_WRONG_LABEL === 'MEO文面で送信(誤)', '誤MEO文面のラベルの明細は除外しない(条件)');
  let rp = null;
  await EX.loadResendSet({ query: async (sql, params) => { rp = { sql, params }; return [[]]; } }, 'stoc_sales');
  eq(rp.params, ['MEO文面で送信(誤)'], 'ラベルをパラメータで渡す');
  const set = await EX.loadResendSet({ query: async () => [[{ store_id: 5 }, { store_id: '7' }, { store_id: null }, { store_id: 5 }]] }, 'stoc_sales');
  eq([...set].sort(), [5, 7], '送信済みの集合');
  let err = null;
  try { await EX.loadResendSet({ query: async () => { throw new Error('denied'); } }, 'stoc_sales'); } catch (e) { err = e; }
  ok(err && err.stocCheck && err.message.includes('中止'), '読めなければ中止(スキップしない)');

  // チェーン判定の問い合わせ
  const calls = [];
  const pool = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('GROUP BY')) return [[{ h: 'chain.jp', n: 5 }]];
      return [[]];
    },
  };
  const warns = [];
  const c = await EX.loadChainHosts(pool, ['chain.jp', 'a.jp', null, 'a.jp'], { columnExists: async () => true, warn: (m) => warns.push(m) });
  eq([...c.hosts], ['chain.jp'], 'チェーンのホスト');
  ok(c.available && !c.unfilled && warns.length === 0, '警告なし');
  const g = calls.find((x) => x.sql.includes('GROUP BY'));
  ok(g.sql.includes('HAVING COUNT(*) >= ?') && g.sql.includes('site_host IN (?)') && g.params[1] === 3 && JSON.stringify(g.params[0]) === JSON.stringify(['chain.jp', 'a.jp']), 'HAVING >= 3 / 候補ホストだけ / 重複・nullなし');
  ok(EX.CHAIN_MIN === 3, '閾値は3');
  // 1000件ずつ
  calls.length = 0;
  await EX.loadChainHosts(pool, Array.from({ length: 2500 }, (_, i) => `h${i}.jp`), { columnExists: async () => true, warn: () => {} });
  eq(calls.filter((x) => x.sql.includes('GROUP BY')).map((x) => x.params[0].length), [1000, 1000, 500], '1000件ずつ');
  // 列なし → 警告してスキップ
  const w2 = [];
  const noCol = await EX.loadChainHosts({ query: async () => { throw new Error('呼ばれない'); } }, ['x.jp'], { columnExists: async () => false, warn: (m) => w2.push(m) });
  ok(!noCol.available && noCol.hosts.size === 0 && w2.length === 1 && w2[0].includes('warehouse_migrate_005.sql'), '列なし: 警告して除外をスキップ(失敗しない)');
  // 未バックフィルの警告
  const w3 = [];
  const un = await EX.loadChainHosts({ query: async (sql) => (sql.includes('GROUP BY') ? [[]] : [[{ x: 1 }]]) }, ['x.jp'], { columnExists: async () => true, warn: (m) => w3.push(m) });
  ok(un.unfilled && w3.length === 1 && w3[0].includes('warehouse-sitehost.js'), '未バックフィルの警告');

  // 移行SQL 005
  const sql = fs.readFileSync(path.join(__dirname, '..', 'sql', 'warehouse_migrate_005.sql'), 'utf8');
  ok(sql.includes('site_host VARCHAR(255) NULL') && sql.includes('information_schema.COLUMNS') && sql.includes('information_schema.STATISTICS') && sql.includes('idx_site_host'), '005: 列と索引を冪等に追加');
  eq((sql.match(/PREPARE st FROM @s/g) || []).length, 2, '005: PREPARE は2回');
  // SET @s = (SELECT IF(COUNT(*) = 0, '<DDL>', 'SELECT 1') ... の文字列リテラルを、'' を倍加として読んで取り出す
  const lits = [];
  for (const m of sql.matchAll(/IF\(COUNT\(\*\) = 0, ((?:'(?:[^']|'')*'))\s*,\s*('SELECT 1')\)/g)) lits.push(m[1]);
  eq(lits.length, 2, '005: DDL文字列リテラルを2つ読める');
  ok(lits.every((l) => !/[^']'[^']/.test(l.slice(1, -1).replace(/''/g, ''))), '005: リテラル内の引用符は倍加(001-004と同じ)');
  ok(!/;\s*$/m.test(lits.join('\n')), '005: リテラル内に ; なし');
  // 003 と同じ検査(ENUM('..') を含むものは '' で倍加されている)
  const s3 = fs.readFileSync(path.join(__dirname, '..', 'sql', 'warehouse_migrate_003.sql'), 'utf8');
  ok(s3.includes("ENUM(''small'',''large'',''unknown'')"), '003: 倍加の書式(005の検査の基準)');

  // バックフィル(偽プール)
  const table = [
    { id: 1, website_url: 'https://www.A.jp/x', site_host: null },
    { id: 2, website_url: 'b.jp', site_host: null },
    { id: 3, website_url: 'http://', site_host: null },
    { id: 4, website_url: 'https://done.jp', site_host: 'done.jp' },
    { id: 5, website_url: 'https://c.jp', site_host: null },
    { id: 6, website_url: '', site_host: null },
  ];
  const updates = [];
  const bpool = (hasCol) => ({
    query: async (sql, p) => {
      if (sql.includes('information_schema.COLUMNS')) return [[{ n: hasCol ? 1 : 0 }]];
      if (sql.startsWith('SELECT id, website_url')) {
        const re = sql.includes('site_host IS NULL');
        const rs = table.filter((t) => t.id > p[0] && t.website_url && (!re || t.site_host === null)).slice(0, p[1]);
        return [rs.map((t) => ({ id: t.id, website_url: t.website_url }))];
      }
      if (sql.startsWith('UPDATE')) {
        const n = (p.length) / 3; // id,host の組 n個 + id n個
        for (let i = 0; i < n; i++) { const t = table.find((x) => x.id === p[i * 2]); t.site_host = p[i * 2 + 1]; updates.push([p[i * 2], p[i * 2 + 1]]); }
        return [{ affectedRows: n }];
      }
      throw new Error('想定外: ' + sql);
    },
  });
  const st = await backfill(bpool(true), { chunk: 2, log: () => {} });
  eq(table.map((t) => t.site_host), ['a.jp', 'b.jp', '', 'done.jp', 'c.jp', null], 'バックフィル: www除去・小文字・不正は空文字・URLなし行は触らない・処理済みはそのまま');
  eq(st, { scanned: 4, updated: 4, empty: 1 }, 'バックフィル: 件数(chunk=2で複数回)');
  const again = await backfill(bpool(true), { chunk: 2, log: () => {} });
  eq(again.scanned, 0, '再実行は何もしない');
  table[3].site_host = 'old';
  const re = await backfill(bpool(true), { chunk: 10, recompute: true, log: () => {} });
  eq([re.scanned, table[3].site_host], [5, 'done.jp'], '--recompute: 全行計算し直す');
  const before = updates.length;
  table[0].site_host = null;
  const dry = await backfill(bpool(true), { chunk: 10, dryRun: true, log: () => {} });
  ok(dry.updated === 0 && updates.length === before && table[0].site_host === null, '--dry-run: 書かない');
  let e5 = null;
  try { await backfill(bpool(false), { log: () => {} }); } catch (e) { e5 = e; }
  ok(e5 && e5.message.includes('warehouse_migrate_005.sql'), 'バックフィル: 列なしは案内つきで中止');
  eq(parseArgs(['--chunk', '500', '--recompute']), { chunk: 500, recompute: true, dryRun: false }, '引数');

  // 取り込みSQL
  const u0 = upsertSql(2, true);
  ok(!u0.includes('site_host'), '取り込み: 列なしなら従来のSQL');
  const u1 = upsertSql(2, true, true);
  ok(u1.includes(',site_host,first_seen_at') && (u1.match(/\(\?(,\?)*,NOW\(\),NOW\(\)\)/g) || []).every((x) => (x.match(/\?/g) || []).length === 22), '取り込み: site_host を列に追加(行ごとに22個)');
  ok(u1.indexOf('site_host = IF(') > 0 && u1.indexOf('site_host = IF(') < u1.indexOf('website_url = IF('), '取り込み: site_host の更新は website_url の更新より前');

  // まとめ.txt に診断前の除外が出る
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-'));
  try {
    const T = loadTemplates();
    const res = await O.buildSingleFiles({
      rows: [], outDir: dir, templates: T, dryRun: true, now: new Date(),
      preExcluded: { 'WEBドック送信済み・送信予定': 12, 'チェーン・共通ドメイン': 3, '除外ドメイン指定': 0 },
      stoc: { fetchStores: async () => new Map(), register: async () => ({}) },
    });
    const txt = fs.readFileSync(path.join(dir, 'まとめ.txt'), 'utf8');
    ok(txt.includes('診断前に除外した会社') && txt.includes('・WEBドック送信済み・送信予定: 12社') && txt.includes('・チェーン・共通ドメイン: 3社') && !txt.includes('除外ドメイン指定: 0'), 'まとめ.txt: 診断前の除外(0件は出さない)');
    eq(JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')).preExcluded['WEBドック送信済み・送信予定'], 12, 'result.json にも出す');
    const txt2 = (await O.buildSingleFiles({ rows: [], outDir: dir, templates: T, dryRun: true, stoc: { fetchStores: async () => new Map() } }), fs.readFileSync(path.join(dir, 'まとめ.txt'), 'utf8'));
    ok(txt2.includes('診断前に除外した会社') && txt2.includes('(なし)'), 'まとめ.txt: 除外なしでも壊れない');
    void res;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  // ===== 倉庫から直接送るときの除外(PR-2) =====
  const WS = require('../src/warehouseSends');
  const fakeQ = (handler) => { const log = []; return { log, async query(sql, params) { log.push({ sql, params }); return handler(sql, params); } }; };

  // ③ 倉庫の送信履歴: pending と success を数え、N日の境目は created_at >= NOW() - INTERVAL N DAY(failed・skipped は数えない)
  {
    const pool = fakeQ(() => [[{ shop_id: 11 }, { shop_id: '12' }, { shop_id: null }]]);
    const s = await WS.loadWarehouseResendShopSet(pool, 60);
    eq([...s], [11, 12], '倉庫の送信履歴: 店IDの集合');
    const q = pool.log[0];
    ok(q.sql.includes('FROM stoc_master.webdock_sends') && q.sql.includes("send_status IN ('pending','success')") && !/failed|skipped/.test(q.sql), '送信履歴: pending と success だけ数える(送信結果の取り込み前は pending も送信済み)');
    ok(q.sql.includes('created_at >= NOW() - INTERVAL ? DAY') && JSON.stringify(q.params) === '[60]', '送信履歴: N日の境目は created_at >= NOW() - INTERVAL N DAY');
    eq(WS.DEFAULT_MIN_DAYS_WH, 30, '送信履歴で外す日数の既定は30日');
    eq(WS.COUNTED_SEND_STATUS, ['pending', 'success'], '数える状態');
    let msg = null;
    for (const bad of [-1, 3651, 1.5, NaN, '60']) { try { await WS.loadWarehouseResendShopSet(pool, bad); } catch (e) { msg = e.message; } ok(msg, `日数 ${bad} は不正`); msg = null; }
    let err = null;
    try { await WS.loadWarehouseResendShopSet(fakeQ(() => { throw Object.assign(new Error("Table 'webdock_sends' doesn't exist"), { errno: 1146 }); }), 60); } catch (e) { err = e; }
    ok(err && err.stocCheck && /migrate_010/.test(err.message), '送信履歴を読めなければ(表がない)中止。二重送信を防ぐため黙ってスキップしない');
    err = null;
    try { await WS.loadWarehouseResendShopSet(fakeQ(() => { throw new Error('boom'); }), 60); } catch (e) { err = e; }
    ok(err && err.stocCheck, '送信履歴の読み取りエラーも中止');
  }
  // ④ 倉庫の配信停止は shop_id で見る(期間は問わない)
  {
    const pool = fakeQ(() => [[{ shop_id: 5 }]]);
    eq([...(await WS.loadOptOutShopSet(pool))], [5], '倉庫の配信停止: 店IDの集合');
    ok(pool.log[0].sql.includes('FROM stoc_master.webdock_pages WHERE opt_out_at IS NOT NULL AND shop_id IS NOT NULL') && !/INTERVAL/.test(pool.log[0].sql), '配信停止: opt_out_at を shop_id で見る・期間は問わない');
  }
  // ③④⑤ の順序と件数(倉庫の店IDで外す)
  {
    const rows2 = [
      { store_id: '1', url: 'https://a.jp', stocStoreId: '' }, // 送信履歴
      { store_id: '2', url: 'https://b.jp', stocStoreId: '' }, // 配信停止
      { store_id: '3', url: 'https://c.jp', stocStoreId: '' }, // 履歴と配信停止の両方 → 履歴が先
      { store_id: '4', url: 'https://www.autozam.jp', stocStoreId: '' }, // 除外ドメイン
      { store_id: '5', url: 'https://ok.jp', stocStoreId: '' },
    ];
    const r2 = EX.applyPreScanExclusions(rows2, { whResendShopSet: new Set([1, 3]), whOptOutShopSet: new Set([2, 3]), excludeList: list });
    eq(r2.rows.map((x) => x.store_id), ['5'], '直接: 残る行');
    eq(r2.counts, { '倉庫の送信履歴で送信済み(日数以内)': 2, '倉庫の専用ページで配信停止': 1, '除外ドメイン指定': 1 }, '直接: ③送信履歴 → ④配信停止 → ⑤除外ドメインの順・件数');
    eq(EX.applyPreScanExclusions(rows2, {}).rows.length, 5, 'ctx に新しい集合がなければ何も外さない(営業管理経由は今までどおり)');
  }
  // クレーム履歴(営業管理は読むだけ)
  {
    const pool = fakeQ((sql) => (/sales_logs/.test(sql) ? [[{ store_id: 7 }]] : [[{ store_id: 8 }]]));
    const set = await EX.loadClaimIdSet(pool, 'stoc_sales', [7, 8, 9], { storeFlags: true });
    eq([...set].sort(), [7, 8], 'クレーム: 売上ログと店のフラグ');
    ok(pool.log.every((l) => /^SELECT /.test(l.sql)) && pool.log[0].sql.includes("call_result = 'クレーム'") && pool.log[1].sql.includes('cleared_at IS NULL'), 'クレーム: SELECT だけ・解除済みのフラグは見ない');
    const p2 = fakeQ(() => [[]]);
    await EX.loadClaimIdSet(p2, 'stoc_sales', [1], { storeFlags: false });
    eq(p2.log.length, 1, 'store_flags がない旧版は sales_logs だけ');
    let err = null;
    try { await EX.loadClaimIdSet(fakeQ(() => { throw new Error('denied'); }), 'stoc_sales', [1]); } catch (e) { err = e; }
    ok(err && err.stocCheck, 'クレーム履歴を読めなければ中止');
  }
  // ⑥〜⑧ 営業管理の店との照合
  {
    const SM = require('../src/stocMatch');
    const stocRows = [
      { id: 100, name: 'ガスト芦屋店', address: '兵庫県芦屋市楠町7-18', phone: '0797-11-2222', phone_mobile: '', phone_free: '', phone_other: '', status: '未対応' },
      { id: 101, name: '失注工業', address: '大阪府大阪市中央区1-2-3', phone: '06-1111-0001', phone_mobile: '', phone_free: '', phone_other: '', status: '失注' },
      { id: 102, name: 'クレーム製作所', address: '大阪府堺市1-2-3', phone: '072-222-0002', phone_mobile: '', phone_free: '', phone_other: '', status: '未対応' },
      { id: 103, name: '送信済み鉄工', address: '京都府京都市1-2-3', phone: '075-333-0003', phone_mobile: '', phone_free: '', phone_other: '', status: '未対応' },
      { id: 104, name: '停止建設', address: '京都府宇治市1-2-3', phone: '0774-44-0004', phone_mobile: '', phone_free: '', phone_other: '', status: '未対応' },
      { id: 105, name: '本部A', address: '東京都千代田区1-1-1', phone: '03-0000-0005', phone_mobile: '', phone_free: '0120-555-555', phone_other: '', status: '未対応' },
      { id: 106, name: '契約商会', address: '奈良県奈良市1-2-3', phone: '0742-66-0006', phone_mobile: '', phone_free: '', phone_other: '', status: '契約' },
    ];
    const index = { phone: SM.buildPhoneIndex(stocRows, { withIds: true }), addr: SM.addNameAddrIndex(new Map(), stocRows, { withIds: true }) };
    const status = new Map(stocRows.map((r) => [r.id, r.status]));
    const W = (id, o) => ({ store_id: String(id), name: `倉庫${id}`, address: '', phone: '', stocStoreId: '', url: `https://w${id}.jp`, ...o });
    const rows3 = [
      W(1, { phone: '079-711-xxxx' }), // 一致なし
      W(2, { phone: '06-1111-0001' }), // 失注
      W(3, { phone: '072-222-0002' }), // クレーム
      W(4, { phone: '075-333-0003' }), // WEBドック送信済み
      W(5, { phone: '0774-44-0004' }), // 配信不要
      W(6, { phone: '0120-555-555' }), // フリーダイヤルのみ一致 → 要確認
      W(7, { stocStoreId: '106' }), // 倉庫の行がすでに営業管理の店に紐付いている(契約)
      W(8, { name: 'ガスト芦屋店', address: '兵庫県芦屋市楠町7-18' }), // 店名+住所で一致(未対応・問題なし)→ 通る
      W(9, { phone: '0742-66-0006' }), // 契約
      W(10, { phone: '0797-11-2222' }), // 一致(未対応)→ 通り、一致した店IDを控える
    ];
    const matches = EX.matchAll(rows3, index);
    eq(matches.get(rows3[5]).kind, 'review', 'フリーダイヤルのみ一致は review');
    eq(matches.get(rows3[6]).ids, [106], '紐付け済みの店IDも使う');
    eq(matches.get(rows3[7]).by, 'nameaddr', '店名+住所で一致');
    const out = EX.applyMatchExclusions(rows3, matches, { status, claimSet: new Set([102]), resendSet: new Set([103]), optOutSet: new Set([104]) });
    eq(out.rows.map((x) => x.store_id), ['1', '8', '10'], '残るのは一致なし・問題のない一致だけ');
    eq(out.counts, {
      '営業管理と一致した店が失注・契約': 3, '営業管理と一致した店がクレーム': 1, '営業管理と一致した店がWEBドック送信済み・送信予定': 1,
      '営業管理と一致した店が配信不要の申し出': 1, 'フリーダイヤルのみ一致(要確認・送らない)': 1,
    }, '理由ごとの件数(失注・契約には紐付け済みの契約も入る)');
    eq(out.review.map((x) => [x.row.store_id, x.free.map((f) => f.number), x.freeIds]), [['6', ['0120555555'], [105]]], '要確認: フリーダイヤルと、その番号を持つ営業管理の店');
    eq([...out.matchedByShop.entries()], [['8', 100], ['10', 100]], '通った店のうち一致したものは営業管理の店IDを控える(参考)');
  }

  // ===== 営業管理経由の送信でも、倉庫から直接送った店・倉庫で配信停止した店を外す(PR-3) =====
  {
    // 倉庫の店ID(shop_id)→ shops.stoc_store_id に引き直した、営業管理の店IDの集合
    const p1 = fakeQ(() => [[{ id: 100 }, { id: '101' }]]);
    eq([...(await WS.loadWarehouseResendStocSet(p1, 60))], [100, 101], '直接送信済み: 営業管理の店IDの集合');
    const q1 = p1.log[0];
    ok(q1.sql.includes('FROM stoc_master.webdock_sends w JOIN stoc_master.shops s ON s.id = w.shop_id') && q1.sql.includes('s.stoc_store_id IS NOT NULL')
      && q1.sql.includes("w.send_status IN ('pending','success')") && q1.sql.includes('w.created_at >= NOW() - INTERVAL ? DAY') && JSON.stringify(q1.params) === '[60]' && /^SELECT /.test(q1.sql),
    '直接送信済み: shop_id → shops.stoc_store_id・pending と success・N日以内・SELECTだけ');
    const p2 = fakeQ(() => [[{ id: 7 }]]);
    eq([...(await WS.loadWarehouseOptOutStocSet(p2))], [7], '倉庫の配信停止: 営業管理の店IDの集合');
    ok(p2.log[0].sql.includes('FROM stoc_master.webdock_pages p JOIN stoc_master.shops s ON s.id = p.shop_id WHERE p.opt_out_at IS NOT NULL AND s.stoc_store_id IS NOT NULL') && !/INTERVAL/.test(p2.log[0].sql), '倉庫の配信停止: opt_out_at の shop_id → shops.stoc_store_id・期間は問わない');
    // 移行010が未適用(表がない)なら警告して空 = 営業管理経由は今までどおり動く。それ以外のエラーは中止
    const warns = [];
    const noTable = () => { throw Object.assign(new Error('no table'), { errno: 1146 }); };
    eq([...(await WS.loadWarehouseResendStocSet(fakeQ(noTable), 60, { warn: (m) => warns.push(m) }))], [], '表がなければ空(営業管理経由は今までどおり)');
    eq([...(await WS.loadWarehouseOptOutStocSet(fakeQ(noTable), { warn: (m) => warns.push(m) }))], [], '配信停止も表がなければ空');
    ok(warns.length === 2 && warns.every((w) => w.includes('warehouse_migrate_010.sql')), '警告を出す(移行010を案内)');
    let err = null;
    try { await WS.loadWarehouseResendStocSet(fakeQ(() => { throw new Error('denied'); }), 60); } catch (e) { err = e; }
    ok(err && err.stocCheck, '表以外の読み取りエラーは中止(二重送信を防ぐ)');
    let bad = null;
    try { await WS.loadWarehouseResendStocSet(fakeQ(() => [[]]), -5); } catch (e) { bad = e; }
    ok(bad, '日数が不正なら中止');

    // 適用: 営業管理の店IDで外す。順序は 送信済み → 配信不要 → 倉庫から直接送信済み → 倉庫で配信停止 → 除外ドメイン → チェーン
    const rows4 = [
      { store_id: '1', url: 'https://a.jp', stocStoreId: '100' }, // 倉庫から直接送信済み
      { store_id: '2', url: 'https://b.jp', stocStoreId: '101' }, // 倉庫で配信停止
      { store_id: '3', url: 'https://c.jp', stocStoreId: '102' }, // 営業管理経由でも送信済み → 従来の理由が先
      { store_id: '4', url: 'https://d.jp', stocStoreId: '100' }, // 同じ営業管理の店
      { store_id: '5', url: 'https://www.autozam.jp', stocStoreId: '103' }, // 除外ドメイン
      { store_id: '6', url: 'https://ok.jp', stocStoreId: '104' },
      { store_id: '7', url: 'https://ok2.jp', stocStoreId: '' }, // 営業管理に未登録(この除外は営業管理の店IDで見るので対象外)
    ];
    const ctx4 = { resendSet: new Set([102]), whResendStocSet: new Set([100, 102]), whOptOutStocSet: new Set([101]), excludeList: list };
    const r4 = EX.applyPreScanExclusions(rows4, ctx4);
    eq(r4.rows.map((x) => x.store_id), ['6', '7'], '営業管理経由: 残る行');
    eq(r4.counts, { '倉庫から直接送信済み(日数以内)': 2, '倉庫の専用ページで配信停止': 1, 'WEBドック送信済み・送信予定': 1, '除外ドメイン指定': 1 }, '営業管理経由: 新しい理由の件数(従来の送信済みが優先)');
    const without = EX.applyPreScanExclusions(rows4, { resendSet: new Set([102]), excludeList: list });
    eq(without.rows.map((x) => x.store_id), ['1', '2', '4', '6', '7'], '新しい集合がなければ従来どおり(除外が増えるだけの変更)');
    eq(selectForScan(rows4, ctx4, 1).rows.map((x) => x.store_id), ['6'], '新しい除外のあとに limit');

    // まとめ.txt: 新しい除外は理由として件数を出し、0件なら何も変わらない
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'excl3-'));
    try {
      const T = loadTemplates();
      const run = async (pre) => {
        await O.buildSingleFiles({ rows: [], outDir: dir2, templates: T, dryRun: true, now: new Date('2026-11-10T01:02:03Z'), preExcluded: pre, stoc: { fetchStores: async () => new Map(), register: async () => ({}) } });
        return { sum: fs.readFileSync(path.join(dir2, 'まとめ.txt'), 'utf8'), json: fs.readFileSync(path.join(dir2, 'result.json'), 'utf8') };
      };
      const a1 = await run({ '倉庫から直接送信済み(日数以内)': 5, '倉庫の専用ページで配信停止': 2 });
      ok(a1.sum.includes('・倉庫から直接送信済み(日数以内): 5社') && a1.sum.includes('・倉庫の専用ページで配信停止: 2社'), 'まとめ.txt: 新しい理由と件数');
      // 新しい集合が空(または誰にも当たらない)なら counts は空 → まとめ.txt・result.json は新しい集合がないときと1文字も変わらない
      const none = EX.applyPreScanExclusions(rows4, { resendSet: new Set([102]), excludeList: list, whResendStocSet: new Set([999]), whOptOutStocSet: new Set() }).counts;
      const base4 = EX.applyPreScanExclusions(rows4, { resendSet: new Set([102]), excludeList: list }).counts;
      eq(none, base4, '新しい集合が誰にも当たらなければ件数は従来と同じ');
      const z0 = await run(base4);
      const z1 = await run(none);
      eq([z1.sum, z1.json], [z0.sum, z0.json], '除外が増えなければ まとめ.txt・result.json は今までと同じ');
      ok(!z0.json.includes('倉庫から直接') && !z0.sum.includes('倉庫から直接送信済み'), '除外が0件なら新しい理由は出ない');
    } finally { fs.rmSync(dir2, { recursive: true, force: true }); }
  }

  // ===== 前に送れなかった店(failed・skipped があり success がない店)は、ふだんのリストに戻さない =====
  {
    // 判定: 倉庫の店ID(shop_id)の集合。failed・skipped が1回でもあり、success が1回もない店。期間は問わない・SELECTだけ
    const p1 = fakeQ(() => [[{ shop_id: 21 }, { shop_id: '22' }, { shop_id: null }]]);
    eq([...(await WS.loadWarehouseFailedShopSet(p1))], [21, 22], '前に送れなかった店: 倉庫の店IDの集合');
    const q1 = p1.log[0].sql;
    ok(/^SELECT /.test(q1) && q1.includes('FROM stoc_master.webdock_sends f') && q1.includes("f.send_status IN ('failed','skipped')")
      && q1.includes("NOT EXISTS (SELECT 1 FROM stoc_master.webdock_sends ok WHERE ok.shop_id = f.shop_id AND ok.send_status = 'success')") && !/INTERVAL/.test(q1) && !/pending/.test(q1),
    '前に送れなかった店: failed・skipped があり success がない・期間は問わない・pending は見ない');
    eq(WS.FAILED_SEND_STATUS, ['failed', 'skipped'], '送れなかった状態は failed と skipped');
    ok(JSON.stringify(WS.FAILED_SEND_STATUS.concat(WS.COUNTED_SEND_STATUS).sort()) === JSON.stringify(['failed', 'pending', 'skipped', 'success']), '送れなかった状態と送信済みの状態は重ならない');
    // 直接送信: 読めなければ例外(表がなくても黙ってスキップしない)
    let err = null;
    try { await WS.loadWarehouseFailedShopSet(fakeQ(() => { throw Object.assign(new Error('no table'), { errno: 1146 }); })); } catch (e) { err = e; }
    ok(err && err.stocCheck && /migrate_010/.test(err.message), '前に送れなかった店(直接): 表がなければ中止');
    err = null;
    try { await WS.loadWarehouseFailedShopSet(fakeQ(() => { throw new Error('boom'); })); } catch (e) { err = e; }
    ok(err && err.stocCheck, '前に送れなかった店(直接): 読み取りエラーも中止');
    // 営業管理経由: stoc_store_id に引き直す。表がなければ警告して空
    const p2 = fakeQ(() => [[{ id: 300 }, { id: '301' }]]);
    eq([...(await WS.loadWarehouseFailedStocSet(p2))], [300, 301], '前に送れなかった店(営業管理経由): 営業管理の店IDの集合');
    const q2 = p2.log[0].sql;
    ok(/^SELECT /.test(q2) && q2.includes('JOIN stoc_master.shops s ON s.id = f.shop_id') && q2.includes("f.send_status IN ('failed','skipped')") && q2.includes("ok.send_status = 'success'") && q2.includes('s.stoc_store_id IS NOT NULL') && !/INTERVAL/.test(q2),
    '前に送れなかった店(営業管理経由): shop_id → shops.stoc_store_id・SELECTだけ');
    const warns = [];
    eq([...(await WS.loadWarehouseFailedStocSet(fakeQ(() => { throw Object.assign(new Error('no table'), { errno: 1146 }); }), { warn: (m) => warns.push(m) }))], [], '前に送れなかった店(営業管理経由): 表がなければ空');
    ok(warns.length === 1 && warns[0].includes('warehouse_migrate_010.sql'), '前に送れなかった店(営業管理経由): 警告を出す');
    err = null;
    try { await WS.loadWarehouseFailedStocSet(fakeQ(() => { throw new Error('denied'); })); } catch (e) { err = e; }
    ok(err && err.stocCheck, '前に送れなかった店(営業管理経由): 表以外のエラーは中止');

    // 既定の除外(直接): 失敗した店を外し、N日以内・配信停止の除外はそのまま残る(先に当たった理由で数える)
    const rowsF = [
      { store_id: '1', url: 'https://a.jp' }, // 前に送れなかった
      { store_id: '2', url: 'https://b.jp' }, // 前に送れなかった + 配信停止 → 配信停止が先
      { store_id: '3', url: 'https://c.jp' }, // N日以内に送った(pending)
      { store_id: '4', url: 'https://d.jp' }, // 普通の店
      { store_id: '5', url: 'https://e.jp' }, // 前に送れなかった + N日以内(再送の間隔) → 日数が先
    ];
    const failedSet = new Set([1, 2, 5]);
    const rF = EX.applyPreScanExclusions(rowsF, { whResendShopSet: new Set([3, 5]), whOptOutShopSet: new Set([2]), whFailedShopSet: failedSet });
    eq(rF.rows.map((x) => x.store_id), ['4'], '既定: 前に送れなかった店は外れる');
    eq(rF.counts, { '前に送れなかったので除いた店': 1, '倉庫の専用ページで配信停止': 1, '倉庫の送信履歴で送信済み(日数以内)': 2 }, '既定: 件数(日数・配信停止が先)');
    eq(EX.REASON.whFailed, '前に送れなかったので除いた店', '表示名');
    const rN = EX.applyPreScanExclusions(rowsF, { whResendShopSet: new Set([3, 5]), whOptOutShopSet: new Set([2]) });
    eq(rN.rows.map((x) => x.store_id), ['1', '4'], '集合がなければ今までどおり(除外が増えるだけの変更)');
    // 再送用(--only-failed): 前に送れなかった店だけ残し、N日以内・配信停止は今までどおり外す
    const rO = EX.applyPreScanExclusions(rowsF, { whResendShopSet: new Set([3, 5]), whOptOutShopSet: new Set([2]), onlyFailedShopSet: failedSet });
    eq(rO.rows.map((x) => x.store_id), ['1'], '再送用: 前に送れなかった店だけ(日数・配信停止は外す)');
    eq(rO.counts, { '倉庫の専用ページで配信停止': 1, '前に送れなかった店ではない(再送用で除外)': 2, '倉庫の送信履歴で送信済み(日数以内)': 1 }, '再送用: 件数');
    eq(EX.applyPreScanExclusions([{ store_id: '', url: 'https://x.jp' }, { url: 'https://y.jp' }], { onlyFailedShopSet: failedSet }).rows, [], '再送用: 店IDがない行は残さない');
    // 営業管理経由: 営業管理の店IDで外す。従来の理由が先
    const rowsS = [
      { store_id: '1', url: 'https://a.jp', stocStoreId: '300' },
      { store_id: '2', url: 'https://b.jp', stocStoreId: '301' }, // 倉庫から直接送信済みが先
      { store_id: '3', url: 'https://c.jp', stocStoreId: '' }, // 営業管理に未登録(営業管理の店IDでは見ない)
      { store_id: '4', url: 'https://d.jp', stocStoreId: '302' },
    ];
    const rS = EX.applyPreScanExclusions(rowsS, { whResendStocSet: new Set([301]), whFailedStocSet: new Set([300, 301]) });
    eq(rS.rows.map((x) => x.store_id), ['3', '4'], '営業管理経由: 前に送れなかった店も外れる');
    eq(rS.counts, { '前に送れなかったので除いた店': 1, '倉庫から直接送信済み(日数以内)': 1 }, '営業管理経由: 件数(従来の理由が先・直接と同じ表示名)');
    eq(selectForScan(rowsS, { whFailedStocSet: new Set([300]) }, 1).rows.map((x) => x.store_id), ['2'], '営業管理経由: 除外のあとに limit');
  }

  console.log(`exclude: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
