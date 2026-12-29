'use strict';
/**
 * 食べログ・HPB の CSV / TSV を、掲載の表へ取り込む(sql/warehouse_migrate_016.sql を先に適用)。
 *   node cli/source-import.js --source tabelog|hpb --file <path> [--dry-run] [--batch 1000]
 *   --dry-run: 読み取りだけの接続で、書き込まずに件数を出す。
 *   最後に「取り込み結果JSON: {...}」の1行を出す(cli/inbox-import.js が読む)。倉庫の店の表(shops)には触らない。
 * 接続: WH_DB_HOST(127.0.0.1) WH_DB_PORT WH_DB_USER WH_DB_PASS (.env)
 */

const fs = require('fs');
const path = require('path');
const SL = require('../src/sourceListings');
const { isTransient, EXIT_TEMPFAIL } = require('../src/dbRetry');
const { makePool, makeReadOnlyPool } = require('./warehouse-import');

function parseArgs(argv) {
  const o = { source: null, file: null, dryRun: false, batch: 1000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--source') o.source = argv[++i];
    else if (a === '--file') o.file = argv[++i];
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--batch') o.batch = Math.floor(Number(argv[++i]));
    else throw new Error('不明なオプション: ' + a);
  }
  if (!Object.prototype.hasOwnProperty.call(SL.SPECS, o.source)) throw new Error('--source は tabelog か hpb を指定してください');
  if (!o.file) throw new Error('--file <パス> を指定してください');
  if (!Number.isFinite(o.batch) || o.batch < 1 || o.batch > 5000) throw new Error('--batch は1〜5000にしてください');
  return o;
}

async function main() {
  try { require('dotenv').config(); } catch { /* なくても動く */ }
  const o = parseArgs(process.argv.slice(2));
  const file = path.resolve(o.file);
  if (!fs.statSync(file).isFile()) throw new Error('ファイルではありません: ' + file);
  console.error(`${SL.SPECS[o.source].label}を取り込みます: ${path.basename(file)}${o.dryRun ? ' [試し取り込み: 書き込みません]' : ''}`);
  const pool = o.dryRun ? await makeReadOnlyPool() : makePool();
  let r;
  try { r = await SL.importFile({ ...o, file, pool }); } finally { await pool.end().catch(() => {}); }
  if (r.errors) console.error('  エラー: ' + r.message);
  console.error(`読込${r.rows} 新規${r.inserted} 更新${r.updated} 重複${r.duplicates} スキップ${r.skipped}`);
  console.error('取り込み結果JSON: ' + JSON.stringify({ dryRun: o.dryRun, source: o.source, ...r }));
}

module.exports = { parseArgs };
if (require.main === module) main().catch((e) => { console.error('エラー: ' + (e.message || e.code)); process.exit(isTransient(e) ? EXIT_TEMPFAIL : 1); });
