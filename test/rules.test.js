'use strict';
const fs = require('fs');
const path = require('path');
const { parseListt, compileRules } = require('../src/rules');
const { globToRegExp } = require('../cli/warehouse-import');
const { build } = require('../cli/warehouse-rules');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);

const SRC = path.join(__dirname, '..', 'rules', 'source', 'GMAPSTOC.listt');
const r = parseListt(fs.readFileSync(SRC, 'utf8'));

// --- 実ファイルの解析 ---
ok(r.exclude.name.length > 100, 'name keywords count ' + r.exclude.name.length);
for (const k of ['ダイワハウス', '積水ハウス', '警察', '店']) ok(r.exclude.name.includes(k), 'name has ' + k);
for (const k of ['役所', '郵便局']) ok(r.exclude.category.includes(k), 'category has ' + k);
ok(r.exclude.website.includes('instagram'), 'website has instagram');
ok(r.exclude.phone.includes('0078'), 'phone has 0078');
ok(r.exclude.name.concat(r.exclude.category).includes('B&B'), 'B&B decoded from &amp;');
ok(!r.exclude.name.some((k) => k.includes('&amp;')), 'no raw entities');
ok(r.exclude.name.includes('SS ') && r.exclude.name.includes('カーブス '), 'trailing spaces kept');
eq(r.ignored.length, 1, 'one ignored whitespace-only value (業種); the 電話番号 one means 電話番号なしを除外');
ok(r.ignored.every((x) => x.value.trim() === ''), 'ignored are whitespace-only');
ok(Object.values(r.exclude).every((l) => l.length === new Set(l).size), 'no duplicate keywords');
ok(Object.values(r.exclude).every((l) => l.every((k) => k.trim() !== '' && !/[\r\n]$/.test(k))), 'no empty / CRLF-terminated keywords');
eq(Object.keys(r.other), [], 'no unknown columns');
eq(r.replace, [{ column: '業種', from: '、.*', to: '', regex: true }], 'replace rule');
eq(r.dedupeColumns, ['電話番号'], 'dedupe column');

// --- 小さなXML ---
const mini = parseListt(`<x><option_filter_columns>
<column><out_column_name>屋号</out_column_name><filter>A&amp;B&lt;</filter><type>1</type></column>
<column><out_column_name>屋号</out_column_name><filter>A&amp;B&lt;</filter><type>1</type></column>
<column><out_column_name>屋号</out_column_name><filter> \r\n </filter><type>1</type></column>
<column><out_column_name>謎</out_column_name><filter>zz</filter><type>1</type></column>
</option_filter_columns></x>`);
eq(mini.exclude.name, ['A&B<'], 'entities + dedupe');
eq([mini.other, mini.ignored.length, mini.dedupeColumns], [{ '謎': ['zz'] }, 1, []], 'unknown column under other');

// --- 判定 ---
const check = compileRules(r);
const row = (o) => ({ name: 'ふつうの美容室', category_main: '美容院', website_url: '', phone: '078-000-0000', ...o });
eq(check(row({})), null, 'normal row kept');
eq(check(row({ name: 'ダイワハウス 神戸' })), { column: '屋号', keyword: 'ダイワハウス' }, 'name keyword');
eq(check(row({ name: 'ダイワハウス 神戸営業所' })).column, '屋号', 'name with 営業所 excluded (first match may be 営業)');
// リスツールと同じ挙動: 屋号キーワード「店」を含む名前はすべて除外される(例: ○○工務店)
eq(check(row({ name: '山田工務店' })), { column: '屋号', keyword: '店' }, '工務店 excluded by "店" (mirrors the tool)');
eq(check(row({ category_main: '役所' })).column, '業種', 'category 役所 excluded');
// 業種は先頭の1つだけで判定(置換が先に走るため)
eq(check(row({ category_main: '美容院' /* 全体: 美容院、カフェ */ })), null, 'first category 美容院 kept even if later category is cafe');
eq(check(row({ website_url: 'https://www.instagram.com/foo' })), { column: '登録URL', keyword: 'instagram' }, 'instagram url');
eq(check(row({ phone: '0078-12-3456' })), { column: '電話番号', keyword: '0078' }, 'phone 0078');
eq((check(row({ name: null, category_main: null, website_url: null, phone: null })) || {}).keyword, '(空欄)', 'no phone -> excluded (電話番号なしを除外)');
eq(check(row({ name: null, category_main: null, website_url: null, phone: '079-000-0000' })), null, 'other nulls kept');
eq(compileRules({ exclude: { name: ['SS '] } })({ name: 'ss x' }), null, 'case-sensitive');
eq(compileRules({ exclude: { name: ['SS '] } })({ name: 'SS x' }).keyword, 'SS ', 'trailing-space keyword matches');
eq(compileRules({ exclude: { name: ['SS '] } })({ name: 'SSx' }), null, 'trailing-space keyword needs the space');

// --- 保存済みJSONが.listtと一致 ---
const saved = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rules', '問い合わせ営業.json'), 'utf8'));
const fresh = build(SRC);
eq([saved.exclude, saved.replace, saved.dedupeColumns, saved.ignored], [fresh.exclude, fresh.replace, fresh.dedupeColumns, fresh.ignored], 'rules/問い合わせ営業.json is up to date');
eq(saved.meta.source_file, 'GMAPSTOC.listt', 'meta source');

// --- glob ---
const g = globToRegExp('gmp_*.csv');
eq([g.test('gmp_長崎県_20261016-101752.csv'), g.test('GMP_a.CSV'), g.test('nagasaki.csv'), g.test('xgmp_a.csv'), g.test('gmp_a.csvx')], [true, true, false, false, false], 'glob');
eq(globToRegExp('a?.csv').test('ab.csv') && !globToRegExp('a?.csv').test('a.csv') && !globToRegExp('a.csv').test('abcsv'), true, 'glob ? and dot escaped');

// ---- 上書き設定(社内判断): 「店」を外す / 電話番号なしを除外 ----
{
  const { parseListt: pl, compileRules: cr, applyOverrides: ao } = require('../src/rules');
  const base = pl(require('fs').readFileSync(require('path').join(__dirname, '..', 'rules', 'source', 'GMAPSTOC.listt'), 'utf8'));
  eq(base.excludeEmpty.phone, true, 'listt: 電話番号の空白条件は「電話番号なしを除外」');
  const ov = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'rules', '問い合わせ営業.overrides.json'), 'utf8'));
  const c2 = cr(ao(base, ov));
  eq(c2({ name: '山田工務店', category_main: '工務店', phone: '079-000-0000' }), null, 'override: 工務店は残る(「店」を外した)');
  eq((c2({ name: '山田工務店', category_main: '工務店', phone: '' }) || {}).keyword, '(空欄)', '電話番号なしは除外');
  eq((c2({ name: 'ダイワハウス 神戸営業所', category_main: '住宅', phone: '078' }) || {}).column, '屋号', '営業所は引き続き除外');
}

// ---- 完全一致(=)と例外(keep) ----
{
  const { compileRules: cr, applyOverrides: ao } = require('../src/rules');
  const c = cr({ exclude: { category: ['=イン', 'バー'] }, keep: { category: ['動物病院'] } });
  const k = (o) => c({ name: 'a', category_main: 'x', phone: '1', ...o });
  eq([k({ category_main: 'イン' }).keyword, k({ category_main: ' イン ' }).keyword], ['=イン', '=イン'], '=イン は全体一致(前後の空白は無視)');
  eq(k({ category_main: 'インド料理店' }), null, '=イン は部分一致しない');
  eq(k({ category_main: 'ビアバー' }).keyword, 'バー', '=なしは従来どおり部分一致');
  eq(cr({ exclude: { category: ['病院'] }, keep: { category: ['動物病院'] } })({ category_main: '動物病院', phone: '1' }), null, 'keep: 動物病院は通る');
  eq(cr({ exclude: { category: ['病院'] }, keep: { category: ['動物病院'] } })({ category_main: '総合病院', phone: '1' }).keyword, '病院', 'keep: 病院は除外のまま');
  eq(cr({ exclude: { category: ['病院'], name: ['市役所'] }, keep: { category: ['動物病院'] } })({ category_main: '動物病院', name: '市役所前', phone: '1' }).column, '屋号', 'keep は他の列の判定に影響しない');
  const merged = ao({ exclude: { category: ['病院'] }, keep: { category: ['a'] } }, { keep: { category: ['動物病院', 'a'] }, add: { category: ['=イン'] } });
  eq([merged.keep.category, merged.exclude.category], [['a', '動物病院'], ['病院', '=イン']], 'applyOverrides: keep と add(=)を反映');
  eq(ao({ exclude: {} }, { remove: {} }).keep, {}, 'applyOverrides: keep なしでも動く');

  // 社内判断ファイルを反映した実際のルール
  const real = cr(require('../cli/warehouse-promote').loadRules(undefined));
  const r = (o) => real({ name: '山田', category_main: '美容院', phone: '078-000-0000', ...o });
  for (const [o, label] of [[{ category_main: 'インテリア用品店' }, 'インテリア用品店'], [{ category_main: 'インド料理店' }, 'インド料理店'], [{ category_main: 'ハンバーガー' }, 'ハンバーガー'],
    [{ category_main: '動物病院' }, '動物病院'], [{ category_main: 'クリニック・医院・診療所' }, 'クリニック'], [{ category_main: '内科医' }, '内科医'], [{ category_main: '企業のオフィス' }, '企業のオフィス'],
    [{ name: '○○料理教室' }, '教室'], [{ name: '○○工場' }, '工場'], [{ name: '○○市場' }, '市場']]) eq(r(o), null, '通る: ' + label);
  for (const [o, label] of [[{ category_main: 'イン' }, 'イン'], [{ category_main: 'バー' }, 'バー'], [{ category_main: '病院' }, '病院'], [{ name: '姫路市役所' }, '市役所'], [{ name: '○○市立中学' }, '市立'],
    [{ name: '兵庫県庁' }, '県庁'], [{ name: '○○営業所' }, '営業所']]) ok(r(o) !== null, '除外のまま: ' + label);

  // お店発見伝の無料掲載用に、カフェ・喫茶・軽食・テイクアウト、クリーニング・ランドリー、ホテル・宿泊を調べる対象にした(overrides の remove)
  const shop = (o) => real({ id: 1, form_status: null, name: '山田', category: o.category_main, category_main: '美容院', postal: '670-0945', address_raw: '兵庫県姫路市北条梅原町229', phone: '03-1234-5678', rating: 4.2, review_count: 10, gbp_registered: 1, website_url: 'https://example.com/', gmap_url: 'https://maps.google.com/?cid=1', photo_count: 5, site_host: 'example.com', prefecture: '兵庫県', ...o });
  for (const c of ['カフェ', 'クリーニング店', 'ホテル', 'ゲスト ハウス', '喫茶', '軽食店', 'テイクアウト', 'ランドリー', '宿泊施設', 'ユースホステル', '貸別荘', 'ヴィラ']) eq(shop({ category_main: c }), null, '通る(店探し用): ' + c);
  eq(shop({ category_main: 'カフェ', name: '純喫茶ルル' }), null, '通る: 屋号に喫茶');
  for (const c of ['病院', 'スーパーマーケット', '花屋', '衣料品店']) ok(shop({ category_main: c }) !== null, '除外のまま: ' + c);
  eq(shop({ category_main: '動物病院' }), null, '通る: 動物病院(keep)');
  ok(shop({ category_main: 'カフェ', website_url: 'https://www.instagram.com/cafe' }) !== null, '除外のまま: instagram');
  ok(shop({ category_main: 'カフェ', name: '○○カフェ 姫路支店' }) !== null, '除外のまま: 支店');
  // 判定に使う業種の列は category_main だけ(src/rules.js の spec)。category は見ない
  eq(shop({ category_main: 'カフェ', category: 'サービス' }), null, 'category_main だけ許可値なら通る(category=サービス)');
  eq(shop({ category_main: 'カフェ', category: '' }), null, 'category_main だけ許可値なら通る(category 空)');
  ok(shop({ category_main: '病院', category: 'カフェ' }) !== null, 'category が許可値でも category_main が病院なら除外');
  for (const c of ['宿泊所', 'B&B', 'ドミトリー', 'ファームステイ']) eq(shop({ category_main: c }), null, '通る(店探し用): ' + c);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
