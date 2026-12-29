#!/bin/bash
# 只撤销自动处置，不回灌曾经带有植入的文件，也不删除用于追溯的归档
set -euo pipefail
unit=mapletools-nginx-guard
[[ "$(id -u)" == 0 ]]
systemctl disable --now "$unit.path"
systemctl disable "$unit.service"
if [[ "$(systemctl show -p ActiveState --value "$unit.service")" == activating ]]; then
  echo '本轮检查尚未结束，已禁止新触发，不强行中断正在进行的写入' >&2
  exit 1
fi
for target in "$unit.path" "$unit.service"; do
  [[ "$(systemctl is-enabled "$target" || :)" == disabled ]]
  ! systemctl is-active --quiet "$target" || exit 1
done
echo '已停用变动监听和开机检查，站点配置、审计记录和备份仍保留'
