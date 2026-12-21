#!/bin/sh
# 収集PCからCSVを送ってもらうための「送り口専用ユーザー(gmpup)」と受け取りフォルダを作る。何度実行してもよい(あるものは壊さない)。
#   使い方(VPSで root):  sh ops/setup-gmp-inbox-user.sh            ユーザーとフォルダを作る
#                        sh ops/setup-gmp-inbox-user.sh 'ssh-ed25519 AAAA... note-pc'   さらに公開鍵を1つ登録する(restrict を自動で付ける)
#                        sh ops/setup-gmp-inbox-user.sh -      公開鍵を標準入力から1行読んで登録する(PCから type 鍵.pub | ssh root@VPS "sh ... -" で使う)
#   gmpup は sudo なし。ホームの .ssh/authorized_keys の各行に restrict を付ける(scp/sftp・コマンド実行はできるが、ポート転送・エージェント転送・端末は使えない)。
#   受け取りフォルダ: /var/data/gmp/inbox/{note,stoc,toc}。gmpup が書けて、root(自動取り込み)が読める。
#   _done/_error は root だけが使う(gmpup には見せない)。
set -eu

USER_NAME=gmpup
INBOX="${WAREHOUSE_INBOX_DIR:-/var/data/gmp/inbox}"
PCS="note stoc toc"

if [ "$(id -u)" -ne 0 ]; then echo "root で実行してください。" >&2; exit 1; fi

# ユーザー(あれば何もしない)。ログインシェルは /bin/sh、パスワードなし(鍵でだけ入る)
if id "$USER_NAME" >/dev/null 2>&1; then
  echo "ユーザー $USER_NAME はあります(そのまま使います)。"
else
  useradd --create-home --shell /bin/sh "$USER_NAME"
  passwd -l "$USER_NAME" >/dev/null 2>&1 || true
  echo "ユーザー $USER_NAME を作りました。"
fi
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

# 受け取りフォルダ: 全体は root が持ち(gmpup は中に入れるだけ)、PC名のフォルダだけ gmpup が書ける
mkdir -p "$INBOX"
chown root:root "$INBOX"
chmod 755 "$INBOX"
for pc in $PCS; do
  mkdir -p "$INBOX/$pc"
  chown "$USER_NAME:$USER_NAME" "$INBOX/$pc"
  chmod 755 "$INBOX/$pc"   # gmpup が書く・root と他は読むだけ
done
mkdir -p "$INBOX/_done" "$INBOX/_error"
chown root:root "$INBOX/_done" "$INBOX/_error"
chmod 700 "$INBOX/_done" "$INBOX/_error"
echo "受け取りフォルダ: $INBOX/{$(echo "$PCS" | tr ' ' ',')}"

# 公開鍵の登録(引数があるときだけ)。すでに同じ鍵があれば足さない。restrict がなければ付ける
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
