'use strict';
/**
 * test/pc/gmp-upload.pwsh-test.ps1(PC側スクリプトを実際に動かすテスト)を pwsh で走らせる。
 *   pwsh が無い環境と Windows(偽の sftp がシェルスクリプトのため)では「スキップ」と表示して成功扱い。
 *   pwsh の場所は、PATH か環境変数 PWSH。pwsh 7 で通っても、Windows PowerShell 5.1 と実機の確認にはならない。
 */
const path = require('path');
const { spawnSync } = require('child_process');

const pwsh = process.env.PWSH || 'pwsh';
if (process.platform === 'win32' || spawnSync(pwsh, ['-NoProfile', '-Command', 'exit 0']).status !== 0) {
  console.log('gmp-upload(pwsh): スキップ(pwsh がある linux / mac でだけ実行します。PC側スクリプトの動作は確かめていません)');
  process.exit(0);
}
const r = spawnSync(pwsh, ['-NoProfile', '-File', path.join(__dirname, 'pc', 'gmp-upload.pwsh-test.ps1')], { encoding: 'utf8', timeout: 600000 });
process.stdout.write(r.stdout || '');
process.stderr.write(r.stderr || '');
process.exit(r.status === 0 ? 0 : 1);
