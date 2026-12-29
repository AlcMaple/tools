#!/bin/bash
# 只从 root 独占且校验过的临时目录安装，不让 root 执行网站用户可改的脚本
set -euo pipefail
umask 077
cd "$(dirname "$0")"
[[ "$(id -u)" == 0 && "$(stat -c '%a:%u:%g' .)" == 700:0:0 ]]
unit=mapletools-nginx-guard
bin=/usr/local/sbin/$unit
units=/etc/systemd/system
state=/var/lib/$unit
site=/etc/nginx/sites-available/mapletools-web
collector=/usr/local/bin/mapletools-backup-collect.sh
for file in guard.py "$unit.service" "$unit.path" backup-collect.sh rollback.sh; do
  [[ -f "$file" && ! -L "$file" && "$(stat -c '%u:%g' "$file")" == 0:0 ]]
done
for file in "$bin" "$units/$unit.path" "$units/$unit.service" "$state"; do
  if [[ -e "$file" || -L "$file" ]]; then
    echo "已有 $file，停止首次安装，先核查之前的状态" >&2
    exit 1
  fi
done
[[ "$(systemctl show -p LoadState --value "$unit.path")" == not-found ]]
[[ "$(systemctl show -p LoadState --value "$unit.service")" == not-found ]]
systemd-analyze verify "$PWD/$unit.path" "$PWD/$unit.service" 2>&1
systemctl is-active --quiet nginx.service
bash -n backup-collect.sh
[[ "$(sha256sum "$collector" | cut -d' ' -f1)" == 395e74fd7978543a897d101d81adc9750132ca474b8daaad0d4864fc476c6355 ]]
[[ -f "$site" && ! -L "$site" && "$(stat -c '%a:%u:%g:%h' "$site")" == 644:0:0:1 ]]
[[ "$(sha256sum "$site" | cut -d' ' -f1)" == 78d5706ea4e1a0f1e7677807db440cfee4c66fa4b2953290802be5442f482627 ]]
install -d -o root -g root -m 0700 "$state"
install -o root -g root -m 0600 "$site" "$state/approved.conf"
install -o root -g root -m 0600 /dev/null "$state/events.jsonl"
/usr/bin/python3 -I -B guard.py verify
install -o root -g root -m 0755 guard.py "$bin"
install -o root -g root -m 0644 "$unit.path" "$unit.service" "$units/"
install -o root -g root -m 0755 backup-collect.sh "$collector.$$.tmp"
mv -T "$collector.$$.tmp" "$collector"
cmp guard.py "$bin"
cmp backup-collect.sh "$collector"
cmp "$unit.path" "$units/$unit.path"
cmp "$unit.service" "$units/$unit.service"
systemctl daemon-reload
trap 'echo "启用或验收失败，停用护栏并保留证据" >&2; bash ./rollback.sh' ERR
systemctl enable "$unit.service" "$unit.path"
systemctl start "$unit.path"
systemctl start "$unit.service"
systemctl is-active --quiet "$unit.path"
systemctl is-enabled --quiet "$unit.service"
systemctl is-enabled --quiet "$unit.path"
"$bin" status
trap - ERR
echo 'Nginx guard active'
