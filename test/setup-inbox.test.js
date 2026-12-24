'use strict';
/**
 * ops/setup-gmp-inbox-user.sh のテスト(本物の /etc/ssh は書き換えない。sshd の確認・再読み込み・設定の置き場所は環境変数で差し替える)。
 *   ユーザーを作るので、root で useradd があるときだけ実行する(なければ「スキップ」と表示して成功扱い)。
 *   確かめること: sshd 設定の中身 / sshd -t が失敗したら書いたファイルを消して止まる(既存の設定は元に戻す) / Include がなければ止まる /
 *   何度実行しても同じ / シェルは nologin / フォルダの持ち主と権限 / 鍵に restrict が付き重複しない
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let pass = 0, fail = 0;
function eq(a, b, msg) {
  if (JSON.stringify(a) === JSON.stringify(b)) pass++;
  else { fail++; console.log('  x ' + msg + ' got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
}
const ok = (c, msg) => eq(!!c, true, msg);

const SCRIPT = path.join(__dirname, '..', 'ops', 'setup-gmp-inbox-user.sh');
const has = (c) => spawnSync('sh', ['-c', `command -v ${c}`]).status === 0;
if (process.platform !== 'linux' || typeof process.getuid !== 'function' || process.getuid() !== 0 || !has('useradd') || !has('userdel')) {
  console.log('setup-inbox: スキップ(root で useradd がある linux でだけ実行します)');
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-inbox-'));
fs.chmodSync(tmp, 0o755);
const user = 'gmptst' + process.pid;
const chroot = path.join(tmp, 'gmp-in');
const confDir = path.join(tmp, 'sshd_config.d');
const mainCfg = path.join(tmp, 'sshd_config');
const reloadLog = path.join(tmp, 'reload.log');
const base = { ...process.env, GMP_USER: user, GMP_CHROOT: chroot, SSHD_CONF_DIR: confDir, SSHD_CONFIG: mainCfg, SKIP_CHROOT_PARENT_CHECK: '1', SSHD_TEST_CMD: 'true', SSHD_RELOAD_CMD: `echo reloaded >> ${reloadLog}` };
const run = (args = [], env = {}, input) => spawnSync('sh', [SCRIPT, ...args], { env: { ...base, ...env }, encoding: 'utf8', input });
const sh = (cmd) => spawnSync('sh', ['-c', cmd], { encoding: 'utf8' }).stdout.trim();
const stat = (p) => sh(`stat -c '%U:%G %a' ${p}`);

try {
  // Include がなければ止まる(何も作らない)
  fs.writeFileSync(mainCfg, 'Port 22\n');
  let r = run();
  eq(r.status, 1, 'Include なし: 止まる');
  ok(/Include/.test(r.stderr) && /書き換えません/.test(r.stderr), 'Include なし: 案内を出す');
  ok(!fs.existsSync(confDir) && sh(`id ${user} 2>/dev/null || true`) === '', 'Include なし: ユーザーも設定も作らない');
  eq(fs.readFileSync(mainCfg, 'utf8'), 'Port 22\n', 'sshd_config 本体は書き換えない');

  // 正常
  fs.writeFileSync(mainCfg, 'Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n');
  r = run(['ssh-ed25519 AAAAkey1 gmp-upload-note']);
  eq(r.status, 0, '正常: 成功 ' + r.stderr);
  const conf = fs.readFileSync(path.join(confDir, 'gmpup.conf'), 'utf8');
  ok(/^Match User /m.test(conf) && conf.includes(`Match User ${user}`) && /^\s+ForceCommand internal-sftp$/m.test(conf) && conf.includes(`ChrootDirectory ${chroot}`) && /AllowTcpForwarding no/.test(conf) && /X11Forwarding no/.test(conf) && /PermitTTY no/.test(conf), 'sshd 設定の中身');
  eq(sh(`getent passwd ${user} | cut -d: -f7`).endsWith('nologin'), true, 'シェルは nologin');
  eq(stat(chroot), 'root:root 755', '閉じ込め先は root 755');
  eq(stat(path.join(chroot, 'inbox')), 'root:root 755', 'inbox は root 755(gmpup は書けない)');
  for (const pc of ['note', 'stoc', 'toc', 'tabelog', 'hpb']) eq(stat(path.join(chroot, 'inbox', pc)), `${user}:${user} 755`, `${pc} は gmpup が書ける`);
  for (const d of ['_done', '_error', '_work']) eq(stat(path.join(chroot, 'inbox', d)), 'root:root 700', `${d} は root だけ`);
  const ak = path.join(sh(`getent passwd ${user} | cut -d: -f6`), '.ssh', 'authorized_keys');
  eq(fs.readFileSync(ak, 'utf8'), 'restrict ssh-ed25519 AAAAkey1 gmp-upload-note\n', '鍵に restrict が付く');
  eq(fs.readFileSync(reloadLog, 'utf8'), 'reloaded\n', '設定を書いたときだけ reload');

  // 何度実行しても同じ(reload しない・鍵は増えない)
  r = run(['ssh-ed25519 AAAAkey1 gmp-upload-note']);
  eq(r.status, 0, '2回目: 成功');
  ok(/設定済み/.test(r.stdout) && /すでに登録/.test(r.stdout), '2回目: 変更なし');
  eq(fs.readFileSync(reloadLog, 'utf8'), 'reloaded\n', '2回目: reload しない');
  eq(fs.readFileSync(ak, 'utf8').trim().split('\n').length, 1, '2回目: 鍵は増えない');
  fs.writeFileSync(path.join(chroot, 'inbox', 'note', 'gmp_keep.csv'), 'x');
  r = run();
  ok(fs.existsSync(path.join(chroot, 'inbox', 'note', 'gmp_keep.csv')), '3回目: 置いてあるファイルは消えない');
  // 標準入力から(CRLF付き)・restrict なしの既存行にも restrict が付く
  fs.appendFileSync(ak, 'ssh-ed25519 AAAAold old\n');
  r = run(['-'], {}, 'ssh-ed25519 AAAAkey2 gmp-upload-toc\r\n');
  eq(r.status, 0, '標準入力の鍵: 成功');
  eq(fs.readFileSync(ak, 'utf8').trim().split('\n'), ['restrict ssh-ed25519 AAAAkey1 gmp-upload-note', 'restrict ssh-ed25519 AAAAold old', 'restrict ssh-ed25519 AAAAkey2 gmp-upload-toc'], '標準入力の鍵: restrict が付き、CRは落ちる');
  r = run(['not a key']);
  eq(r.status, 1, '鍵の形が違えば止まる');

  // sshd -t が失敗: 既存の設定は元に戻す
  fs.writeFileSync(path.join(confDir, 'gmpup.conf'), '# 古い設定\n');
  r = run([], { SSHD_TEST_CMD: 'false' });
  eq(r.status, 1, 'sshd -t 失敗: 止まる');
  ok(/元に戻しました/.test(r.stderr), 'sshd -t 失敗: 案内');
  eq(fs.readFileSync(path.join(confDir, 'gmpup.conf'), 'utf8'), '# 古い設定\n', 'sshd -t 失敗: 既存の設定は元のまま');
  eq(fs.readFileSync(reloadLog, 'utf8'), 'reloaded\n', 'sshd -t 失敗: reload しない');
  // sshd -t が失敗: 新規なら書いたファイルを消す
  fs.rmSync(path.join(confDir, 'gmpup.conf'));
  r = run([], { SSHD_TEST_CMD: 'false' });
  eq([r.status, fs.existsSync(path.join(confDir, 'gmpup.conf'))], [1, false], 'sshd -t 失敗(新規): 書いたファイルを消す');
  // 直して再実行 → 書き直して reload
  r = run();
  eq(r.status, 0, '直したあとの再実行: 成功');
  eq(fs.readFileSync(reloadLog, 'utf8'), 'reloaded\nreloaded\n', '直したあとの再実行: reload');

  // 親フォルダの権限検査(tmp は他人が書ける)
  r = run([], { SKIP_CHROOT_PARENT_CHECK: '0', GMP_CHROOT: path.join(os.tmpdir(), 'x-' + process.pid, 'in') });
  eq(r.status, 1, '親フォルダが他人に書ける: 止まる');
  ok(/ChrootDirectory/.test(r.stderr), '親フォルダの案内');
} finally {
  spawnSync('userdel', ['-r', user], { stdio: 'ignore' });
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`setup-inbox: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
