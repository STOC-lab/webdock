'use strict';
// 業種グループ(取り出し画面の主業種キーワード)の純粋関数のテスト。DB・ネット不要。
const { INDUSTRY_GROUPS, DEFAULT_MAIN_CATEGORY, keywordsFor, mergeKeywords } = require('../src/industryGroups');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);

// 定義: 表示順と、今までの既定
eq(INDUSTRY_GROUPS.map((g) => g.id), ['factory', 'beauty_health', 'beauty', 'reform', 'food', 'care'], '表示順');
eq(DEFAULT_MAIN_CATEGORY, '製造,加工,建設,工事,工務店,板金,鉄工,製作所,塗装,設備,機械,金属,工場,整備', '既定値は今までと同じ並び');
eq(keywordsFor(['factory']).join(','), DEFAULT_MAIN_CATEGORY, 'factory = 既定値');
ok(INDUSTRY_GROUPS.every((g) => g.label && g.keywords.length && g.keywords.every((k) => k && k.length <= 20)), '各グループにラベルとキーワード(1語20文字まで)');
eq(INDUSTRY_GROUPS.find((g) => g.id === 'beauty').keywords, ['美容院', '美容室', 'ヘアサロン', '理容', '床屋', 'ネイル', 'まつげ', 'アイラッシュ'], 'beauty の中身');

eq(keywordsFor(['care']), ['介護', '福祉', 'デイサービス', 'デイケア', '障害', '放課後', 'グループホーム', '老人ホーム', '訪問看護', '高齢者'], '介護・福祉の中身');
eq(INDUSTRY_GROUPS.find((g) => g.id === 'care').label, '介護・福祉', '介護・福祉のラベル');
// 全グループを選んでも、管理画面の語数の上限(adminWarehouse.js の MAX_CATEGORY_WORDS)に収まる
{
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'adminWarehouse.js'), 'utf8');
  const max = Number(/const MAX_CATEGORY_WORDS = (\d+);/.exec(src)[1]);
  const all = keywordsFor(INDUSTRY_GROUPS.map((g) => g.id)).length;
  eq(all, 74, '全グループの語数');
  ok(all <= max, `全グループの語数 ${all} <= ${max}`);
}

// keywordsFor: 定義の順・重複なし・未知は無視
eq(keywordsFor([]), [], '空');
eq(keywordsFor(undefined), [], 'undefined');
eq(keywordsFor('beauty').length, 8, '文字列1つでも受ける');
eq(keywordsFor(['x', 'beauty', '__proto__']), keywordsFor(['beauty']), '未知のIDは無視');
eq(keywordsFor(['reform', 'factory']), keywordsFor(['factory', 'reform']), '選んだ順でなく定義の順');
const fr = keywordsFor(['factory', 'reform']);
eq(fr.length, new Set(fr).size, '重複(工務店・塗装・設備)は1つ');
eq(fr.length, 14 + 15 - 3, 'factory+reform の語数');
eq(fr.slice(0, 14).join(','), DEFAULT_MAIN_CATEGORY, '先に定義されたグループの並びを保つ');

// mergeKeywords
eq(mergeKeywords([], ''), '', '何もなし=空文字(呼び出し側で既定値にする)');
eq(mergeKeywords(undefined, undefined), '', 'undefined同士');
eq(mergeKeywords(['factory'], ''), DEFAULT_MAIN_CATEGORY, 'factoryだけ');
eq(mergeKeywords([], '製造、建設 工事'), '製造,建設,工事', '自由入力だけ(読点・空白区切り)');
eq(mergeKeywords([], '美容，エステ\n脱毛,,'), '美容,エステ,脱毛', '全角カンマ・改行・空要素');
eq(mergeKeywords(['beauty'], 'ネイル,歯科'), '美容院,美容室,ヘアサロン,理容,床屋,ネイル,まつげ,アイラッシュ,歯科', 'グループ+自由入力・重複なし');
eq(mergeKeywords(['nope'], '歯科'), '歯科', '未知のグループは無視');
eq(mergeKeywords(['beauty', 'beauty'], ''), mergeKeywords(['beauty'], ''), '同じグループを2回選んでも同じ');

console.log(`industryGroups: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
