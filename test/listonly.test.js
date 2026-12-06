'use strict';
/**
 * 「送信リストだけ作る(診断なし・倉庫から直接)」(--direct --no-scan)のテスト。DB・ネット不要(偽の接続)。
 *   確かめること: 候補の選別(画像認証・営業お断り・フォームURLなし・重複) / 9列CSV(3列目は空・[param2]=お客様) / whd_ のコード /
 *   createBatch に key・sentence・pageToken が null・list_only の絞り込み / 試し(--dry-run)は何も書かない / 5,000件超は複数バッチ /
 *   まとめ.txt の文言 / 管理画面の引数 / --no-scan の引数検査
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../src/listOnly');
const S = require('../src/stocBatch');
const WS = require('../src/warehouseSends');
const { buildListOnlyArgs, buildB2bScanArgs } = require('../src/adminWarehouse');
const EX = require('../src/exclusions');
const { parseArgs, noScanArgsError } = require('../cli/batch-scan');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);

const NOW = new Date('2026-11-10T01:02:03Z');
const REAL_RANDOM = Math.random;

// 倉庫の行(loadWarehouseRows と同じ形)
const row = (id, o = {}) => ({
  store_id: String(id), name: `店${id}`, url: `https://www.s${id}.example.jp/`, formUrl: `https://www.s${id}.example.jp/contact/`,
  captcha: 'なし', noSales: '', phone: '', address: '', ...o,
});
const shop = (id) => ({ name: `倉庫店${id}`, phone: `06-0000-${String(id).slice(-4)}`, address: `大阪府${id}`, gbp_rating: '4.0', gbp_review_count: 10, website_url: `https://www.s${id}.example.jp/` });

function parseCsv(text) {
  return text.replace(/^﻿/, '').split('\r\n').filter(Boolean).map((l) => {
    const out = []; let cur = ''; let q = false;
    for (let i = 0; i < l.length; i++) {
      const c = l[i];
      if (q) { if (c === '"') { if (l[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
    }
    out.push(cur);
    return out;
  });
}

async function run(rows, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listonly-'));
  const calls = { fetch: [], create: [] };
  let error = null, res = null;
  try {
    res = await L.buildListOnlyFiles({
      rows, outDir: dir, now: NOW, dryRun: !!over.dryRun, countOnly: !!over.countOnly, limit: over.limit || 0, param3ShopId: !!over.param3ShopId,
      filter: { prefecture: '大阪府', main_category: '美容', limit: 0, ...(over.filter || {}) },
      preExcluded: over.preExcluded || { '倉庫の送信履歴で送信済み(日数以内)': 4 },
      matchedByShop: over.matchedByShop || new Map([['1', 900]]),
      reviewRows: over.reviewRows || [],
      wh: {
        fetchShops: async (ids) => { calls.fetch.push(ids); return new Map(ids.filter((i) => !(over.noShop || []).includes(i)).map((i) => [i, shop(i)])); },
        createBatch: async (o) => { calls.create.push(JSON.parse(JSON.stringify(o))); if (over.failAt === calls.create.length) throw new Error('boom'); return { code: o.code, count: o.items.length }; },
      },
    });
  } catch (e) { error = e; }
  const files = {};
  for (const n of fs.readdirSync(dir).sort()) files[n] = fs.readFileSync(path.join(dir, n), 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });
  return { res, error, files, calls };
}

(async () => {
  Math.random = () => 0x1a2b / 0x10000;
  // ---- 候補の選別 ----
  {
    const rows = [
      row(1), row(2, { captcha: 'あり' }), row(3, { noSales: 'あり' }), row(4, { formUrl: '' }), row(5, { store_id: '' }),
      row(6, { formUrl: 'https://www.s1.example.jp/contact' }), // 1番と同じURL(末尾の/だけ違う)
      row(7), row(8, { formUrl: 'https://www.s7.example.jp/contact/' }), // 7番と同じURL
      row(9),
    ];
    const r = await run(rows, { noShop: [9] });
    ok(!r.error, '選別: エラーなし: ' + (r.error && r.error.message));
    eq(r.res.items.map((i) => i.shopId), [1, 7], '選別: 残るのは1と7');
    eq(r.res.excluded, { 画像認証あり: 1, 営業お断りの記載あり: 1, 送信先URLなし: 1, 倉庫の店IDなし: 1, 送信先URL重複: 2, 倉庫に店がない: 1 }, '選別: 除外理由の件数');
    eq(r.calls.fetch[0], [1, 7, 9], '選別: 倉庫の店は候補だけ引く');
    // CSV
    const csvName = Object.keys(r.files).find((n) => /^send_whd_\d{8}_\d{6}_[0-9a-f]{4}\.csv$/.test(n));
    ok(csvName, 'CSV名は send_whd_…csv');
    const t = parseCsv(r.files[csvName]);
    ok(r.files[csvName].startsWith('﻿'), 'CSV: BOM付き');
    eq(t[0], ['送信先URL', '会社名', '', 'レポートURL', '業種', '評価・口コミ', 'STOCバッチコード', '電話番号', '住所'], 'CSV: ヘッダー9列');
    eq(t.length, 3, 'CSV: ヘッダー+2社');
    ok(t.every((x) => x.length === 9), 'CSV: 全行9列');
    const code = csvName.replace(/^send_|\.csv$/g, '');
    eq(t[1], ['https://www.s1.example.jp/contact/', '倉庫店1', '', 's1.example.jp', 'お客様', S.ratingInfo(shop(1)), code, S.contactPhone(shop(1)), '大阪府1'], 'CSV: 1行目(3列目は空・4列目ドメイン・5列目お客様)');
    ok(WS.WH_BATCH_CODE_RE.test(code) && code === 'whd_20261110_100203_1a2b', 'バッチコードは whd_');
    // 倉庫の送信履歴
    eq(r.calls.create.length, 1, 'createBatch は1回');
    const c = r.calls.create[0];
    eq(c.items, [
      { shopId: 1, key: null, sentence: null, pageToken: null, formUrl: 'https://www.s1.example.jp/contact/', matchedStocStoreId: 900 },
      { shopId: 7, key: null, sentence: null, pageToken: null, formUrl: 'https://www.s7.example.jp/contact/', matchedStocStoreId: null },
    ], 'createBatch: key・sentence・pageToken は null・照合した営業管理の店ID');
    ok(c.filter.list_only === true && c.filter.direct === true && c.filter.with_page === false && c.filter.batch_no === 1 && c.filter.batch_total === 1, 'createBatch: list_only の絞り込み');
    eq(c.fileName, csvName, 'createBatch: ファイル名');
    // まとめ・result.json
    const sm = r.files['まとめ.txt'];
    ok(sm.includes('診断なし') && sm.includes('営業管理には登録していません') && sm.includes('毎時自動で倉庫に取り込まれます'), 'まとめ: 診断なし・営業管理に未登録・毎時取り込み');
    ok(sm.includes('倉庫の送信履歴で送信済み(日数以内): 4社') && sm.includes('画像認証あり: 1社') && sm.includes('送信対象: 2社'), 'まとめ: 件数');
    ok(!('要確認_freedial.csv' in r.files) && !('本文.txt' in r.files) && !('確認用.csv' in r.files), '要確認なし・本文なし');
    const js = JSON.parse(r.files['result.json']);
    eq([js.listOnly, js.direct, js.count, js.batches.length, js.withPage], [true, true, 2, 1, false], 'result.json');
  }
  // ---- 上限件数は、送れない店を外したあとで数える ----
  {
    const r = await run([row(1, { captcha: 'あり' }), row(2), row(3, { captcha: 'あり' }), row(4), row(5)], { limit: 2 });
    ok(!r.error, '上限: エラーなし');
    eq(r.res.items.map((i) => i.shopId), [2, 4], '上限2: 画像認証を外したあとの先頭2社(順序そのまま)');
    eq(r.calls.fetch[0], [2, 4], '上限: 倉庫の店は区切った分だけ引く');
    eq(r.calls.create[0].items.map((i) => i.shopId), [2, 4], '上限: 送信履歴に記録するのも区切った分だけ');
    eq([r.res.pickedCount, r.res.cutCount], [3, 1], '上限: 外した後3社・区切りで1社');
    const sm = r.files['まとめ.txt'];
    ok(sm.includes('上限件数: 2社') && sm.includes('上限 2社で区切って 送信対象 2社') && sm.includes('送れない店を外して 3社'), 'まとめ: 上限の説明');
    ok(!sm.includes('上限件数を超えた'), 'まとめ: 送らない理由には並べない');
    ok(sm.includes('送らない: 2社'), 'まとめ: 送らない社数は区切り分を含めない');
    const js = JSON.parse(r.files['result.json']);
    eq([js.limit, js.pickedCount, js.cutCount, js.count], [2, 3, 1, 2], 'result.json: 上限');
    const n = await run([row(1), row(2)], { limit: 5 });
    eq([n.res.items.length, n.res.cutCount], [2, 0], '上限が多ければ区切らない');
  }
  // ---- 県ごとの件数(byPref)と available: 上限で区切る前の全体 ----
  {
    const rows = [row(1, { prefecture: '大阪府' }), row(2, { prefecture: '京都府' }), row(3, { prefecture: '大阪府', captcha: 'あり' }), row(4, { prefecture: '大阪府' }),
      row(5, { prefecture: '京都府' }), row(6, { prefecture: '奈良県' }), row(7, { prefecture: '' }), row(8, { prefecture: '大阪府', noSales: 'あり' })];
    const r = await run(rows, { limit: 2, dryRun: true });
    ok(!r.error, 'byPref: エラーなし');
    eq([r.res.available, r.res.items.length, r.res.cutCount], [6, 2, 4], 'byPref: 上限2でも available は6(区切る前)・送信対象は2');
    eq(r.res.byPref, { 大阪府: 2, 京都府: 2, 奈良県: 1, '(県不明)': 1 }, 'byPref: 画像認証・営業お断りを外した県別件数');
    eq(Object.keys(r.res.byPref), ['大阪府', '京都府', '奈良県', '(県不明)'], 'byPref: 多い順(同数は倉庫の並び順)');
    eq(Object.values(r.res.byPref).reduce((a, b) => a + b, 0), r.res.available, 'byPref: 合計は available');
    const js = JSON.parse(r.files['result.json']);
    eq([js.available, js.byPref, js.count], [6, [['大阪府', 2], ['京都府', 2], ['奈良県', 1], ['(県不明)', 1]], 2], 'result.json: available と byPref');
    const sm = r.files['まとめ.txt'];
    ok(sm.includes('都道府県ごとの送れる件数(上限で区切る前)') && sm.includes('・大阪府: 2社') && sm.includes('・奈良県: 1社'), 'まとめ: 県ごとの件数');
    eq([r.calls.create.length, r.res.batches[0].code], [0, 'DRYRUN'], 'byPref: 試しは倉庫に何も書かない(createBatch を呼ばない)');
    const n = await run(rows, { limit: 0, dryRun: true });
    eq([n.res.available, n.res.items.length], [6, 6], 'byPref: 上限なしなら available と送信対象が同じ');
  }
  // ---- 県の名前が __proto__ / constructor でも普通に数える ----
  {
    const rows = [row(1, { prefecture: '__proto__' }), row(2, { prefecture: 'constructor' }), row(3, { prefecture: '__proto__' }), row(4, { prefecture: 'toString' }), row(5, { prefecture: 'constructor' }), row(6, { prefecture: '__proto__' })];
    const r = await run(rows, { limit: 2, dryRun: true });
    const js = JSON.parse(r.files['result.json']);
    eq(js.byPref, [['__proto__', 3], ['constructor', 2], ['toString', 1]], '特別な県名: 件数');
    eq(js.byPref.reduce((a, b) => a + b[1], 0), js.available, '特別な県名: 合計は available');
    eq(Object.entries(r.res.byPref).reduce((a, b) => a + b[1], 0), r.res.available, '特別な県名: 戻り値の合計も available');
    ok(r.files['まとめ.txt'].includes('・__proto__: 3社'), '特別な県名: まとめ');
  }
  // ---- 件数だけ(countOnly): まとめ.txt と result.json だけ。店を引かず・バッチも作らない ----
  {
    const rows = [row(1, { prefecture: '大阪府' }), row(2, { prefecture: '京都府' }), row(3, { prefecture: '大阪府', captcha: 'あり' }), row(4, { prefecture: '大阪府' }), row(5, { prefecture: '京都府' })];
    const r = await run(rows, { limit: 2, dryRun: true, countOnly: true, reviewRows: [{ row: { store_id: '5100', name: '本部系', address: '東京', phone: '03-1' }, free: [{ number: '0120555555', stores: 2 }], freeIds: [105] }] });
    ok(!r.error, 'countOnly: エラーなし');
    eq(Object.keys(r.files).sort(), ['result.json', 'まとめ.txt'], 'countOnly: 書くのは result.json とまとめ.txt だけ(送信CSV・要確認CSVなし)');
    eq([r.calls.fetch.length, r.calls.create.length], [0, 0], 'countOnly: fetchShops も createBatch も呼ばない');
    const js = JSON.parse(r.files['result.json']);
    eq([js.countOnly, js.dryRun, js.batches, js.available, js.limit, js.byPref], [true, true, [], 4, 2, [['大阪府', 2], ['京都府', 2]]], 'countOnly: result.json');
    ok(r.files['まとめ.txt'].includes('件数を数えただけ') && r.files['まとめ.txt'].includes('・大阪府: 2社') && r.files['まとめ.txt'].includes('画像認証あり: 1社'), 'countOnly: まとめ');
    ok(!/0120555555|example\.jp/.test(r.files['まとめ.txt'] + r.files['result.json']), 'countOnly: 宛先・電話番号を出さない');
    // 前の send_*.csv が残っていても消す
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listonly-c-'));
    fs.writeFileSync(path.join(dir, 'send_DRYRUN.csv'), 'x'); fs.writeFileSync(path.join(dir, '要確認_freedial.csv'), 'x');
    await L.buildListOnlyFiles({ rows, outDir: dir, now: NOW, dryRun: true, countOnly: true, wh: null });
    eq(fs.readdirSync(dir).sort(), ['result.json', 'まとめ.txt'], 'countOnly: 古い送信CSVは消す');
    // CLI の引数検査
    const c1 = parseArgs(['--source', 'warehouse', '--direct', '--no-scan', '--count-only']);
    eq([c1.countOnly, c1.dryRun, noScanArgsError(c1)], [true, true, null], '--count-only: --dry-run を含み、検査OK');
    ok(noScanArgsError(parseArgs(['--source', 'warehouse', '--direct', '--count-only'])), '--count-only だけ(--no-scan なし)は拒否');
    ok(noScanArgsError(parseArgs(['--no-scan', '--count-only'])), '--count-only に --direct なしは拒否');
    const a = buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir: '/x/exports', now: new Date(2026, 9, 25, 10, 15, 0), dryRun: true });
    ok(a.args.includes('--count-only') && a.args.includes('--dry-run'), '管理: 件数確認の引数に --count-only と --dry-run');
    ok(!buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir: '/x/exports', now: new Date() }).args.includes('--count-only'), '管理: 送信リストだけ作るには --count-only なし');
  }
  // ---- 要確認_freedial ----
  {
    const r = await run([row(1)], { reviewRows: [{ row: { store_id: '5100', name: '本部系', address: '東京', phone: '03-1' }, free: [{ number: '0120555555', stores: 2 }], freeIds: [105, 106] }] });
    ok(r.files['要確認_freedial.csv'] && r.files['要確認_freedial.csv'].includes('0120555555'), '要確認_freedial.csv を出す');
    ok(r.files['まとめ.txt'].includes('要確認・送っていません): 1社'), 'まとめ: 要確認の件数');
  }
  // ---- 試し(--dry-run) ----
  {
    const r = await run([row(1), row(2)], { dryRun: true });
    eq(r.calls.create.length, 0, '試し: createBatch を呼ばない');
    ok(r.files['send_DRYRUN.csv'] && r.res.batches[0].code === 'DRYRUN', '試し: コードは DRYRUN');
    ok(r.files['まとめ.txt'].includes('--dry-run'), '試し: まとめに明記');
  }
  // ---- 5,000件超は複数バッチ(同じ秒でもコードは重ならない) ----
  {
    const n = S.BATCH_MAX + 1;
    const r = await run(Array.from({ length: n }, (_, i) => row(i + 1)));
    eq(r.res.batches.map((b) => b.count), [S.BATCH_MAX, 1], '分割: 5,000+1');
    eq(new Set(r.res.batches.map((b) => b.code)).size, 2, '分割: コードは別');
    ok(r.res.batches.every((b) => WS.WH_BATCH_CODE_RE.test(b.code)), '分割: どちらも whd_ の形式');
    eq(r.calls.create.map((c) => [c.filter.batch_no, c.filter.batch_total]), [[1, 2], [2, 2]], '分割: batch_no / batch_total');
    const d = await run(Array.from({ length: n }, (_, i) => row(i + 1)), { dryRun: true });
    eq(d.res.batches.map((b) => b.code), ['DRYRUN', 'DRYRUN-2'], '分割(試し): DRYRUN, DRYRUN-2');
  }
  // ---- 2つ目の登録に失敗: 登録済みのコードを案内 ----
  {
    const r = await run(Array.from({ length: S.BATCH_MAX + 1 }, (_, i) => row(i + 1)), { failAt: 2 });
    ok(r.error && /boom/.test(r.error.message) && /登録済みのバッチ: whd_/.test(r.error.message), '失敗: 登録済みバッチのコードを案内');
  }
  // ---- 古いファイルを消す ----
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listonly-clean-'));
    fs.writeFileSync(path.join(dir, 'send_whd_old.csv'), 'x'); fs.writeFileSync(path.join(dir, 'まとめ.txt'), 'old'); fs.writeFileSync(path.join(dir, 'keep.txt'), 'k');
    await L.buildListOnlyFiles({ rows: [row(1)], outDir: dir, now: NOW, dryRun: true, wh: { fetchShops: async (ids) => new Map(ids.map((i) => [i, shop(i)])), createBatch: async () => ({}) } });
    const names = fs.readdirSync(dir);
    ok(!names.includes('send_whd_old.csv') && names.includes('keep.txt') && fs.readFileSync(path.join(dir, 'まとめ.txt'), 'utf8') !== 'old', '古い send_*.csv・まとめ.txt は消す(他のファイルは残す)');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  Math.random = REAL_RANDOM;

  // ---- お店発見伝用: [param3] に w<店ID> ----
  {
    const csvOf = (r) => parseCsv(r.files[Object.keys(r.files).find((n) => /^send_.+\.csv$/.test(n))]);
    const rows = [row(1), row(123), row(99999999999999)]; // 3つ目は14桁(w + 1〜12桁の形に合わない)
    const off = await run(rows);
    const on = await run(rows, { param3ShopId: true });
    ok(!off.error && !on.error, 'param3: エラーなし');
    const to = csvOf(off), tn = csvOf(on);
    eq(to.map((x) => x[5]), ['評価・口コミ', S.ratingInfo(shop(1)), S.ratingInfo(shop(123)), S.ratingInfo(shop(99999999999999))], 'param3 なし: 6列目は評価・口コミのまま');
    eq(tn.map((x) => x[5]), ['評価・口コミ', 'w1', 'w123', ''], 'param3 あり: 6列目は w<店ID>(12桁を超える店IDは空欄)');
    eq(tn.map((x) => x.filter((_, i) => i !== 5 && i !== 6)), to.map((x) => x.filter((_, i) => i !== 5 && i !== 6)), 'param3 あり: 6列目(とバッチコード)以外は同じ');
    // オプション無しの出力は今までと完全に同じ(まとめ・result.json に [param3] の行もキーも出ない)
    ok(!off.files['まとめ.txt'].includes('param3') && !off.files['まとめ.txt'].includes('店ID(お店発見伝用)') && !('param3ShopId' in JSON.parse(off.files['result.json'])), 'param3 なし: まとめ・result.json に出さない');
    const sm = on.files['まとめ.txt'];
    ok(sm.includes('[param3] = 店ID(お店発見伝用)') && sm.includes('&id=[param3]') && sm.includes('空欄にした店: 1社'), 'param3 あり: まとめに行と空欄の件数');
    const js = JSON.parse(on.files['result.json']);
    eq([js.param3ShopId, js.param3Label, js.param3Blank], [true, '[param3] = 店ID(お店発見伝用)', 1], 'param3 あり: result.json');
    const n0 = await run([row(1), row(2)], { param3ShopId: true });
    ok(n0.files['まとめ.txt'].includes('空欄にした店: 0社'), 'param3: 普通は空欄0社');
    // 倉庫の送信履歴への記録は変わらない
    eq(on.calls.create[0].items.map((i) => i.shopId), off.calls.create[0].items.map((i) => i.shopId), 'param3: 送信履歴に記録する店は同じ');
    // 件数だけ数えるときは付いていても何も変わらない
    const c0 = await run(rows, { dryRun: true, countOnly: true });
    const c1 = await run(rows, { dryRun: true, countOnly: true, param3ShopId: true });
    eq([c1.files['まとめ.txt'], c1.files['result.json']], [c0.files['まとめ.txt'], c0.files['result.json']], 'param3: 件数だけのときは出力が変わらない');
    // shopIdParam3
    eq([L.shopIdParam3(5), L.shopIdParam3('0012'), L.shopIdParam3(''), L.shopIdParam3(null), L.shopIdParam3('abc'), L.shopIdParam3('12a'), L.shopIdParam3(0), L.shopIdParam3(123456789012), L.shopIdParam3(1234567890123)],
      ['w5', 'w12', '', '', '', '', '', 'w123456789012', ''], 'shopIdParam3: 数字だけ・12桁まで');
    ok(/^w(\d{1,12})$/.test(L.shopIdParam3(123)), 'shopIdParam3: 取り込み側の形 /^w(\\d{1,12})$/ に合う');
    // CLI の引数
    const p1 = parseArgs(['--source', 'warehouse', '--direct', '--no-scan', '--param3-shop-id']);
    eq([p1.param3ShopId, noScanArgsError(p1)], [true, null], 'CLI: --direct --no-scan --param3-shop-id は通る');
    const p2 = parseArgs(['--source', 'warehouse', '--direct', '--no-scan', '--count-only', '--param3-shop-id']);
    eq(noScanArgsError(p2), null, 'CLI: --count-only に付けてもエラーにしない');
    ok(noScanArgsError(parseArgs(['--source', 'warehouse', '--direct', '--param3-shop-id'])), 'CLI: --no-scan なし(診断あり)はエラー');
    ok(noScanArgsError(parseArgs(['--source', 'warehouse', '--param3-shop-id'])), 'CLI: --direct なしはエラー');
    ok(noScanArgsError(parseArgs(['--param3-shop-id'])), 'CLI: 単独はエラー');
    eq(noScanArgsError(parseArgs(['--source', 'warehouse', '--direct', '--no-scan'])), null, 'CLI: 付けなければ今までどおり');
    // 管理画面の引数
    const exportDir = '/x/exports';
    const ba = buildListOnlyArgs({ pref: ['大阪府'], param_shop_id: '1' }, { exportDir, now: NOW });
    ok(ba.args.includes('--param3-shop-id') && ba.param3ShopId === true, '管理: チェックで --param3-shop-id');
    const bn = buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir, now: NOW });
    ok(!bn.args.includes('--param3-shop-id') && !('param3ShopId' in bn), '管理: チェックなしなら付かない');
    const bc = buildListOnlyArgs({ pref: ['大阪府'], param_shop_id: '1' }, { exportDir, now: NOW, dryRun: true });
    ok(!bc.args.includes('--param3-shop-id'), '管理: 件数を数えるときは付けない');
    eq(parseArgs(ba.args.slice(1)).param3ShopId, true, '管理: 作った引数を CLI が読める');
  }
  // ---- 管理画面の引数 ----
  {
    const exportDir = '/x/exports';
    const now = new Date('2026-10-25T01:15:00Z');
    const b = buildListOnlyArgs({ pref: ['大阪府', '京都府'], main_category: '美容、エステ', size: 'exclude_large', limit: '3000', direct_days: '30' }, { exportDir, now });
    eq(b.args.map((x) => x.replace(/(b2b_20261025-101500)-[0-9a-f]{4}$/, '$1')), ['cli/batch-scan.js', '--source', 'warehouse', '--template', 'b2b', '--prefecture', '大阪府,京都府', '--main-category', '美容,エステ', '--form-found', '--exclude-large',
      '--limit', '3000', '--single-out', '/x/exports/b2b_20261025-101500', '--direct', '--no-scan', '--min-days-since-sent-wh', '30'], '管理: 引数');
    ok(/^b2b_20261025-101500-[0-9a-f]{4}$/.test(b.singleDir) && b.args.includes(path.join('/x/exports', b.singleDir)), '管理: 出力フォルダ名(同じ秒でも重ならない末尾付き)');
    eq([b.direct, b.listOnly, b.withPage, b.estimateHours], [true, true, false, 1], '管理: 戻り値');
    {
      // 同じ時刻で何度作っても、送信リスト同士・件数確認とも別のフォルダ名になる(フォルダを作らなくても)
      const names = [];
      for (let i = 0; i < 20; i++) names.push(buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir, now }).singleDir);
      names.push(buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir, now, dryRun: true }).singleDir);
      eq(new Set(names).size, names.length, '管理: 同じ時刻の作業でフォルダ名が重ならない');
      const c = buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir, now, dryRun: true });
      ok(/^count_20261025-101500-[0-9a-f]{4}$/.test(c.singleDir) && c.args.includes('--dry-run'), '管理: 件数確認は count_ で始まる');
      // すでにあるフォルダとも重ならない
      const ex2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-ex-'));
      const first = buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir: ex2, now }).singleDir;
      fs.mkdirSync(path.join(ex2, first));
      for (let i = 0; i < 20; i++) { const n = buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir: ex2, now }).singleDir; if (n === first) fail++; }
    }
    eq(buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir, now }).args.slice(-2), ['--min-days-since-sent-wh', '30'], '管理: 既定30日');
    ok(buildListOnlyArgs({ pref: ['大阪府', '兵庫県'] }, { exportDir, now }).error, '管理: 6県は拒否(兵庫)');
    for (const p of ['岡山県', '徳島県', '香川県', '愛媛県', '高知県']) ok(buildListOnlyArgs({ pref: [p] }, { exportDir, now }).error, `管理: ${p}は拒否`);
    ok(buildListOnlyArgs({ pref: ['大阪府'], preset: 'stocsent' }, { exportDir, now }).error, '管理: 送信成功済みの店は拒否');
    ok(buildListOnlyArgs({ pref: [] }, { exportDir, now }).error, '管理: 県なし');
    ok(buildListOnlyArgs({ pref: ['大阪府'], direct_days: '-1' }, { exportDir, now }).error, '管理: 不正な日数');
    ok(buildListOnlyArgs({ pref: ['大阪府'], limit: '1;x' }, { exportDir, now }).error, '管理: 不正な上限');
    ok(buildListOnlyArgs({ pref: ['大阪府'], limit: '1000001' }, { exportDir, now }).error, '管理: 上限超え');
    ok(!buildListOnlyArgs({ pref: ['大阪府'], limit: '1000000' }, { exportDir, now }).error, '管理: 上限100万まで');
    ok(buildListOnlyArgs({ pref: ['大阪府'], main_category: 'あ'.repeat(21) }, { exportDir, now }).error, '管理: 長すぎるキーワード');
  }

  // ---- 前に送れなかった店(除外・再送用) ----
  {
    const FAILED = EX.REASON.whFailed;
    const rows = [row(1), row(2), row(3)];
    // まとめ.txt・result.json に「前に送れなかったので除いた店: N件」(上限はこの除外のあとの件数で数える。除外は上流で済んでいる)
    const a = await run(rows, { preExcluded: { '倉庫の送信履歴で送信済み(日数以内)': 4, [FAILED]: 706 }, limit: 2 });
    ok(!a.error, '失敗除外: エラーなし');
    const sa = a.files['まとめ.txt'], ja = JSON.parse(a.files['result.json']);
    ok(sa.includes('前に送れなかったので除いた店: 706件') && sa.includes(`・${FAILED}: 706社`), '失敗除外: まとめに件数(専用の行と、除外した店の一覧)');
    eq([ja.failedExcluded, ja.onlyFailed, ja.count, ja.pickedCount, ja.cutCount], [706, false, 2, 3, 1], '失敗除外: result.json(上限は除外のあとの3社から2社)');
    ok(!sa.includes('再送用です'), '失敗除外: 再送用の文言は出ない');
    eq(a.calls.create[0].filter.only_failed, undefined, '失敗除外: ふだんのバッチに再送用の印は付かない');
    // 除外がなくても 0件 と出す
    const z = await run(rows);
    ok(z.files['まとめ.txt'].includes('前に送れなかったので除いた店: 0件') && JSON.parse(z.files['result.json']).failedExcluded === 0, '失敗除外: 0件でも行を出す');
    // 件数だけ(--count-only)にも出る
    const c = await run(rows, { dryRun: true, countOnly: true, preExcluded: { [FAILED]: 706 } });
    ok(c.files['まとめ.txt'].includes('前に送れなかったので除いた店: 706件'), '件数だけ: まとめに件数');
    eq([JSON.parse(c.files['result.json']).failedExcluded, JSON.parse(c.files['result.json']).onlyFailed, JSON.parse(c.files['result.json']).available], [706, false, 3], '件数だけ: result.json');
    // 再送用: バッチの記録(filter_json)に印・まとめに文言
    const r = await run(rows, { filter: { ...WS.ONLY_FAILED_FILTER }, preExcluded: { [EX.REASON.whNotFailed]: 9000, '倉庫の送信履歴で送信済み(日数以内)': 1 } });
    ok(!r.error, '再送用: エラーなし');
    eq([r.calls.create[0].filter.only_failed, r.calls.create[0].filter.note], [true, '再送用(前に送れなかった店だけ)'], '再送用: バッチの記録に印(列は足さない)');
    ok(r.files['まとめ.txt'].includes('再送用です(前に送れなかった店だけでリストを作りました') && JSON.parse(r.files['result.json']).onlyFailed === true, '再送用: まとめと result.json');
    ok(r.files['まとめ.txt'].includes(`・${EX.REASON.whNotFailed}: 9000社`), '再送用: 前に送れなかった店ではない店の件数');
    const rc = await run(rows, { dryRun: true, countOnly: true, filter: { ...WS.ONLY_FAILED_FILTER } });
    ok(rc.files['まとめ.txt'].includes('再送用です') && JSON.parse(rc.files['result.json']).onlyFailed === true, '再送用の件数だけ: 文言と result.json');
    ok(rc.files['まとめ.txt'].includes('前に送れなかった店だけを数えました。リストは作っていません') && !rc.files['まとめ.txt'].includes('リストを作りました'), '再送用の件数だけ: 「数えました」の文言・「リストを作りました」は出ない');
    ok(c.files['まとめ.txt'].includes('送れる件数を数えました(リストは作っていません)') && !c.files['まとめ.txt'].includes('リストを作りました') && !c.files['まとめ.txt'].includes('再送用'), 'ふだんの件数だけ: 数えただけの文言');
    ok(r.files['まとめ.txt'].includes('リストを作りました'), '再送用の送信リスト: 「リストを作りました」');
    // 試し(dry-run)では何も書かない(createBatch を呼ばない)ので、印は付かない
    const rd = await run(rows, { dryRun: true, filter: { ...WS.ONLY_FAILED_FILTER } });
    eq(rd.calls.create.length, 0, '再送用の試し: 倉庫に書かない');
    // 再送用でない出力は、ふだんと同じ(param3 の比較と同様、他の行は変わらない)
    ok(!z.files['まとめ.txt'].includes('再送用'), '再送用でなければ文言は出ない');

    // CLI
    const pf = parseArgs(['--source', 'warehouse', '--direct', '--no-scan', '--only-failed']);
    eq([pf.onlyFailed, noScanArgsError(pf)], [true, null], 'CLI: --direct --no-scan --only-failed は通る');
    eq(noScanArgsError(parseArgs(['--source', 'warehouse', '--direct', '--only-failed'])), null, 'CLI: 診断あり(--direct だけ)でも通る');
    eq(noScanArgsError(parseArgs(['--source', 'warehouse', '--direct', '--no-scan', '--count-only', '--only-failed'])), null, 'CLI: --count-only にも付けられる');
    ok(noScanArgsError(parseArgs(['--source', 'warehouse', '--only-failed'])), 'CLI: --direct なし(営業管理経由)は拒否');
    ok(noScanArgsError(parseArgs(['--only-failed'])), 'CLI: 単独は拒否');
    eq(parseArgs(['--source', 'warehouse', '--direct', '--no-scan']).onlyFailed, undefined, 'CLI: 付けなければ今までどおり');

    // 管理画面の引数(build〜Args)
    const exportDir = '/x/exports';
    const lo = buildListOnlyArgs({ pref: ['大阪府'], only_failed: '1' }, { exportDir, now: NOW });
    ok(lo.args.includes('--only-failed') && lo.onlyFailed === true && !lo.args.includes('--dry-run'), '管理: 送信リスト: チェックで --only-failed');
    ok(lo.args.indexOf('--only-failed') > lo.args.indexOf('--no-scan'), '管理: --only-failed は --direct --no-scan のあと');
    const lc = buildListOnlyArgs({ pref: ['大阪府'], only_failed: '1' }, { exportDir, now: NOW, dryRun: true });
    ok(lc.args.includes('--only-failed') && lc.args.includes('--count-only') && lc.onlyFailed === true, '管理: 件数を数える: チェックで --only-failed も付く');
    const ln = buildListOnlyArgs({ pref: ['大阪府'] }, { exportDir, now: NOW });
    ok(!ln.args.includes('--only-failed') && !('onlyFailed' in ln), '管理: チェックなしなら付かない(既定)');
    for (const v of ['', '0', 'no']) ok(!buildListOnlyArgs({ pref: ['大阪府'], only_failed: v }, { exportDir, now: NOW }).args.includes('--only-failed'), `管理: only_failed=「${v}」は付かない`);
    eq(parseArgs(lo.args.slice(1)).onlyFailed, true, '管理: 作った引数を CLI が読める');
    const bd = buildB2bScanArgs({ pref: ['大阪府'], send_mode: 'direct', only_failed: '1' }, { exportDir, now: NOW });
    ok(bd.args.includes('--only-failed') && bd.args.includes('--direct') && bd.onlyFailed === true && !bd.error, '管理: 診断(倉庫から直接): チェックで --only-failed');
    eq(parseArgs(bd.args.slice(1)).onlyFailed, true, '管理: 診断の引数を CLI が読める');
    ok(buildB2bScanArgs({ pref: ['大阪府'], send_mode: 'stoc', only_failed: '1' }, { exportDir, now: NOW }).error, '管理: 診断(営業管理経由): 再送用は止める(黙って全店に送らない)');
    const bn = buildB2bScanArgs({ pref: ['大阪府'], send_mode: 'direct' }, { exportDir, now: NOW });
    ok(!bn.args.includes('--only-failed') && !('onlyFailed' in bn), '管理: 診断: チェックなしなら付かない');
    eq(buildB2bScanArgs({ pref: ['大阪府'] }, { exportDir, now: NOW }).args, buildB2bScanArgs({ pref: ['大阪府'], only_failed: '' }, { exportDir, now: NOW }).args, '管理: 営業管理経由の引数は今までどおり');
  }

  // ---- --no-scan の引数検査 ----
  {
    const base = ['--source', 'warehouse', '--template', 'b2b', '--single-out', '/x/o', '--prefecture', '大阪府'];
    const a1 = parseArgs([...base, '--direct', '--no-scan']);
    eq([a1.noScan, a1.direct, !!a1.withPage, noScanArgsError(a1)], [true, true, false, null], '--direct --no-scan: 専用ページなし・検査OK');
    const a2 = parseArgs([...base, '--no-scan']);
    ok(noScanArgsError(a2), '--no-scan だけは拒否');
    const a3 = parseArgs([...base, '--direct']);
    eq([!!a3.noScan, a3.withPage, noScanArgsError(a3)], [false, true, null], '--direct だけ(診断あり)は今までどおり専用ページ付き');
  }

  console.log(`listonly: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { Math.random = REAL_RANDOM; console.error(e); process.exit(1); });
