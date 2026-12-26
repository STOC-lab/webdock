'use strict';
// 取り出し画面の「業種グループ」。レ点を付けるだけで主業種のキーワードが入る。
// キーワードは倉庫の category_main に対する部分一致(LIKE %語%)の OR で使う(cli/batch-scan.js・cli/warehouse-promote.js)。
// 表示はこの配列の順。factory は今までの既定(adminWarehouse.js の DEFAULT_MAIN_CATEGORY)と同じ並び。

const INDUSTRY_GROUPS = [
  { id: 'factory', label: '工場・製造・建設(今までの既定)', keywords: ['製造', '加工', '建設', '工事', '工務店', '板金', '鉄工', '製作所', '塗装', '設備', '機械', '金属', '工場', '整備'] },
  { id: 'beauty_health', label: 'エステ・健康系', keywords: ['エステ', '脱毛', '痩身', '整体', '整骨', '接骨', '鍼', '灸', 'マッサージ', 'リラクゼーション', 'カイロ', 'もみほぐし', '足つぼ', 'リフレクソロジー'] },
  { id: 'beauty', label: '美容室・ネイル・まつげ', keywords: ['美容院', '美容室', 'ヘアサロン', '理容', '床屋', 'ネイル', 'まつげ', 'アイラッシュ'] },
  { id: 'reform', label: 'リフォーム・建築系', keywords: ['リフォーム', '工務店', '建築', '住宅', '塗装', '外壁', '屋根', '内装', '水道', '設備', '解体', '左官', '大工', '畳', '建具'] },
  { id: 'food', label: '飲食', keywords: ['飲食', 'レストラン', '食堂', 'カフェ', '喫茶', '居酒屋', 'ラーメン', '寿司', '焼肉', 'そば', 'うどん', 'バー', '弁当', 'パン', 'ケーキ', '洋菓子'] },
  { id: 'care', label: '介護・福祉', keywords: ['介護', '福祉', 'デイサービス', 'デイケア', '障害', '放課後', 'グループホーム', '老人ホーム', '訪問看護', '高齢者'] },
];

// 画面や入力の区切り(今までのキーワード欄と同じ: カンマ・読点・空白・改行)
const SPLIT = /[,、，\s]+/;

function toList(v) {
  return v === undefined || v === null ? [] : Array.isArray(v) ? v : [v];
}

function uniq(list) {
  const seen = new Set();
  const out = [];
  for (const k of list) {
    if (!seen.has(k)) { seen.add(k); out.push(k); }
  }
  return out;
}

/** 選んだグループのキーワード(重複なし・定義の順)。未知の groupId は無視する。 */
function keywordsFor(groupIds) {
  const want = new Set(toList(groupIds).map(String));
  const all = [];
  for (const g of INDUSTRY_GROUPS) if (want.has(g.id)) all.push(...g.keywords);
  return uniq(all);
}

/** グループのキーワード + 自由入力(カンマ・読点・空白・改行区切り)を、重複なしで「,」区切りの文字列にする。 */
function mergeKeywords(groupIds, freeText) {
  const free = String(freeText === undefined || freeText === null ? '' : freeText).split(SPLIT).map((x) => x.trim()).filter(Boolean);
  return uniq([...keywordsFor(groupIds), ...free]).join(',');
}

const DEFAULT_MAIN_CATEGORY = INDUSTRY_GROUPS[0].keywords.join(',');

module.exports = { INDUSTRY_GROUPS, DEFAULT_MAIN_CATEGORY, keywordsFor, mergeKeywords };
