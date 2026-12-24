#!/bin/sh
# 収集PCからCSVを送ってもらうための「送り口専用ユーザー(gmpup)」と受け取りフォルダを作る。何度実行してもよい(あるものは壊さない)。
#   使い方(VPSで root):  sh ops/setup-gmp-inbox-user.sh            ユーザー・フォルダ・sshd の設定を作る
#                        sh ops/setup-gmp-inbox-user.sh 'ssh-ed25519 AAAA... gmp-upload-note'   さらに公開鍵を1つ登録する(restrict を自動で付ける)
#                        sh ops/setup-gmp-inbox-user.sh -      公開鍵を標準入力から1行読んで登録する(PCから type 鍵.pub | ssh root@VPS "sh ... -" で使う)
#
#   gmpup は SFTP 専用で、シェルは使えません(/usr/sbin/nologin + ForceCommand internal-sftp + ChrootDirectory)。
#   鍵が漏れても、できるのは /var/data/gmp-in(PCからは / に見える)の中の inbox/<PC名>/ にファイルを置くことだけです。VPS の他のファイルは見えません。
#   構成:  /var/data/gmp-in            root 所有 755(sshd の ChrootDirectory の条件)
#          /var/data/gmp-in/inbox      root 所有 755(gmpup は書けない)
#          /var/data/gmp-in/inbox/{note,stoc,toc,tabelog,hpb}   gmpup が書ける(取り込みの自動実行=root が読んで、取り込み後に移す)
#          /var/data/gmp-in/inbox/_done, _error     root だけ(700)。gmpup からは中身が見えない
#   sshd の設定: /etc/ssh/sshd_config.d/gmpup.conf を書き、`sshd -t` で確かめてから reload します。失敗したら書いたファイルを元に戻して止まります。
#   sshd_config 本体は書き換えません(Include /etc/ssh/sshd_config.d/*.conf がなければ、案内を出して止まります)。
#
#   手元・テスト用の差し替え(本番では使わない):
#     GMP_USER(既定 gmpup) / GMP_CHROOT(既定 /var/data/gmp-in) / SSHD_CONF_DIR(/etc/ssh/sshd_config.d) / SSHD_CONFIG(/etc/ssh/sshd_config)
#     SSHD_TEST_CMD(sshd -t) / SSHD_RELOAD_CMD(ssh か sshd を自動判定して systemctl reload) / SKIP_CHROOT_PARENT_CHECK=1(親フォルダの権限検査を飛ばす)
set -eu

USER_NAME="${GMP_USER:-gmpup}"
CHROOT="${GMP_CHROOT:-/var/data/gmp-in}"
INBOX="$CHROOT/inbox"
PCS="note stoc toc tabelog hpb"   # tabelog / hpb は取り込み元ごとに分けて置きたいとき用
CONF_DIR="${SSHD_CONF_DIR:-/etc/ssh/sshd_config.d}"
SSHD_MAIN="${SSHD_CONFIG:-/etc/ssh/sshd_config}"
CONF="$CONF_DIR/gmpup.conf"
SSHD_TEST="${SSHD_TEST_CMD:-sshd -t}"

if [ "$(id -u)" -ne 0 ]; then echo "root で実行してください。" >&2; exit 1; fi

NOLOGIN="$(command -v nologin 2>/dev/null || true)"
[ -n "$NOLOGIN" ] || NOLOGIN=/usr/sbin/nologin

# --- 先に確かめられることを確かめる(途中で止まって中途半端にならないように) ---
# 1. sshd_config が drop-in(sshd_config.d)を読む設定か
if ! grep -Eqs '^[[:space:]]*Include[[:space:]].*sshd_config\.d' "$SSHD_MAIN"; then
  echo "止まりました: $SSHD_MAIN に「Include /etc/ssh/sshd_config.d/*.conf」の行がありません。" >&2
  echo "  この行を $SSHD_MAIN の先頭近くに足してから(または gmpup.conf の内容を手で sshd_config に書いてから)、もう一度実行してください。" >&2
  echo "  (sshd_config 本体は、このスクリプトでは書き換えません。)" >&2
  exit 1
fi
# 2. ChrootDirectory の親フォルダがすべて root 所有で、他の人が書けないか(sshd がそうでないと接続を断る)
if [ "${SKIP_CHROOT_PARENT_CHECK:-}" != "1" ]; then
  d="$CHROOT"
  while [ "$d" != "/" ] && [ -n "$d" ]; do
    if [ -e "$d" ]; then
      owner="$(stat -c '%u' "$d")"; mode="$(stat -c '%a' "$d")"
      # 既にある閉じ込め先そのものは、この後 root 755 に直すので検査しない(親だけ見る)
      if [ "$d" != "$CHROOT" ]; then
        if [ "$owner" != "0" ] || [ $((0$mode & 022)) -ne 0 ]; then
          echo "止まりました: $d が root 所有でない、または他の人が書ける権限(mode $mode)です。sshd の ChrootDirectory の条件を満たしません。" >&2
          echo "  chown root:root $d && chmod go-w $d  で直してから、もう一度実行してください。" >&2
          exit 1
        fi
      fi
    fi
    d="$(dirname "$d")"
  done
fi

# --- ユーザー(あれば何もしない)。シェルなし(nologin)・パスワードなし(鍵でだけ入る) ---
if id "$USER_NAME" >/dev/null 2>&1; then
  echo "ユーザー $USER_NAME はあります(そのまま使います)。"
  usermod --shell "$NOLOGIN" "$USER_NAME"
else
  useradd --create-home --shell "$NOLOGIN" "$USER_NAME"
  echo "ユーザー $USER_NAME を作りました。"
fi
passwd -l "$USER_NAME" >/dev/null 2>&1 || true
# sudo グループなどに入っていないことを確かめる(入っていたら外す)
for g in sudo wheel admin; do
  if id -nG "$USER_NAME" | tr ' ' '\n' | grep -qx "$g"; then gpasswd -d "$USER_NAME" "$g" >/dev/null && echo "$g グループから外しました。"; fi
done

HOME_DIR="$(getent passwd "$USER_NAME" | cut -d: -f6)"
mkdir -p "$HOME_DIR/.ssh"
touch "$HOME_DIR/.ssh/authorized_keys"
chown -R "$USER_NAME:$USER_NAME" "$HOME_DIR/.ssh"
chmod 700 "$HOME_DIR/.ssh"
chmod 600 "$HOME_DIR/.ssh/authorized_keys"

# --- 受け取りフォルダ: 閉じ込め先と inbox は root 所有(gmpup は書けない)、PC名のフォルダだけ gmpup が書ける ---
mkdir -p "$INBOX"
chown root:root "$CHROOT" "$INBOX"
chmod 755 "$CHROOT" "$INBOX"
for pc in $PCS; do
  mkdir -p "$INBOX/$pc"
  chown "$USER_NAME:$USER_NAME" "$INBOX/$pc"
  chmod 755 "$INBOX/$pc"   # gmpup が書く・root と他は読むだけ
done
# 取り込み済み・失敗は閉じ込めの中の root 専用(700)。gmpup からは中身が見えない
mkdir -p "$INBOX/_done" "$INBOX/_error" "$INBOX/_work"
chown root:root "$INBOX/_done" "$INBOX/_error" "$INBOX/_work"
chmod 700 "$INBOX/_done" "$INBOX/_error" "$INBOX/_work"
echo "受け取りフォルダ: $INBOX/{$(echo "$PCS" | tr ' ' ',')}  (PCからは /inbox/<PC名>/ に見えます)"

# --- sshd: gmpup は SFTP 専用・フォルダに閉じ込め ---
mkdir -p "$CONF_DIR"
WANT="$(mktemp)"
BACKUP="$(mktemp)"
trap 'rm -f "$WANT" "$BACKUP"' EXIT
cat > "$WANT" <<CONFEOF
# WEBドック: gmp のCSVを送るPC用。SFTPだけ・$CHROOT に閉じ込め(ops/setup-gmp-inbox-user.sh が書きます)
Match User $USER_NAME
    ForceCommand internal-sftp
    ChrootDirectory $CHROOT
    AllowTcpForwarding no
    X11Forwarding no
    PermitTTY no
CONFEOF
CHANGED=0
if [ -f "$CONF" ] && cmp -s "$WANT" "$CONF"; then
  echo "sshd の設定($CONF)は設定済みです。"
else
  HAD=0
  if [ -f "$CONF" ]; then HAD=1; cp -p "$CONF" "$BACKUP"; fi
  cp "$WANT" "$CONF"
  chmod 644 "$CONF"
  if ! sh -c "$SSHD_TEST"; then
    if [ "$HAD" = "1" ]; then cp -p "$BACKUP" "$CONF"; else rm -f "$CONF"; fi
    echo "止まりました: sshd の設定の確認(${SSHD_TEST})に失敗したので、書いた $CONF を元に戻しました。sshd は変更していません。" >&2
    exit 1
  fi
  CHANGED=1
  echo "sshd の設定を書きました($CONF)。確認(${SSHD_TEST})は成功しました。"
fi
if [ "$CHANGED" = "1" ]; then
  if [ -n "${SSHD_RELOAD_CMD:-}" ]; then
    RELOAD="$SSHD_RELOAD_CMD"
  elif systemctl cat ssh.service >/dev/null 2>&1; then
    RELOAD="systemctl reload ssh"
  else
    RELOAD="systemctl reload sshd"
  fi
  sh -c "$RELOAD"
  echo "sshd を再読み込みしました($RELOAD)。いま入っているSSHの接続は切れません。"
fi

# --- 公開鍵の登録(引数があるときだけ)。すでに同じ鍵があれば足さない。restrict がなければ付ける ---
if [ $# -ge 1 ]; then
  if [ "$1" = "-" ]; then KEY="$(head -n 1 | tr -d '\r')"; else KEY="$1"; fi
  case "$KEY" in
    restrict\ *) LINE="$KEY" ;;
    ssh-*|ecdsa-*|sk-*) LINE="restrict $KEY" ;;
    *) echo "公開鍵の形が正しくありません(ssh-ed25519 で始まる1行を渡してください)。" >&2; exit 1 ;;
  esac
  BODY="$(printf '%s' "$LINE" | sed 's/^restrict //' | awk '{print $1" "$2}')"
  if grep -qF "$BODY" "$HOME_DIR/.ssh/authorized_keys"; then
    echo "この鍵はすでに登録されています。"
  else
    printf '%s\n' "$LINE" >> "$HOME_DIR/.ssh/authorized_keys"
    echo "鍵を登録しました。"
  fi
fi

# 既存の行に restrict がないものがあれば付ける(コメント・空行は触らない)
TMP="$(mktemp)"
awk '/^[[:space:]]*(#|$)/ {print; next} /^restrict[ ,]/ {print; next} {print "restrict " $0}' "$HOME_DIR/.ssh/authorized_keys" > "$TMP"
cat "$TMP" > "$HOME_DIR/.ssh/authorized_keys"
rm -f "$TMP"
chown "$USER_NAME:$USER_NAME" "$HOME_DIR/.ssh/authorized_keys"
chmod 600 "$HOME_DIR/.ssh/authorized_keys"

echo "登録されている鍵: $(grep -cv '^[[:space:]]*\(#\|$\)' "$HOME_DIR/.ssh/authorized_keys" || true)本"
echo "完了。"
