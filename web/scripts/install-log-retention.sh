#!/bin/bash
# 仅由可信本机通过 SSH 送入，保留发行版的日志重开、权限与压缩设置
set -euo pipefail
umask 077
test "$(id -u)" = 0
work=$(mktemp -d /root/mapletools-log-policy.XXXXXXXX)
echo "Original files: $work"
cd "$work"
cp -a /etc/logrotate.d ./rules
for rule in nginx rsyslog ufw; do
  file="rules/$rule"
  test "$(grep -c '^[[:space:]]*rotate [0-9]' "$file")" = 1
  if [ "$rule" = nginx ]; then
    limits='rotate 14\n    maxage 14\n    maxsize 32M'
  else
    limits='rotate 4\n    maxage 30\n    maxsize 16M'
  fi
  sed -i -E "/^[[:space:]]*max(age|size) /d; s/^[[:space:]]*rotate [0-9]+/    $limits/" "$file"
done
cat >rules/mapletools <<'EOF'
/var/log/mapletools-index.log /var/log/mapletools-backup.log /var/log/mapletools-history.log {
    su root root
    weekly
    rotate 8
    maxage 60
    maxsize 4M
    compress
    missingok
    notifempty
    copytruncate
}
/var/log/mapletools-build.log {
    su root root
    daily
    rotate 10
    maxage 30
    maxsize 8M
    compress
    missingok
    notifempty
    copytruncate
}
EOF
sed "s|^include /etc/logrotate.d$|include $work/rules|" /etc/logrotate.conf >preview.conf
logrotate -d preview.conf >preview.txt 2>&1 || { grep 'error:' preview.txt; exit 1; }
grep -q mapletools-history.log preview.txt
cat >journal <<'EOF'
[Journal]
SystemMaxUse=512M
SystemKeepFree=2G
SystemMaxFileSize=32M
RuntimeMaxUse=128M
MaxRetentionSec=30day
EOF
cat >timer <<'EOF'
[Timer]
OnCalendar=
OnCalendar=hourly
AccuracySec=1min
Persistent=true
EOF
cat >legacy <<'EOF'
d /var/log/mapletools-old-builds 0700 root root 30d
EOF
cat >disk <<'EOF'
#!/bin/bash
set -euo pipefail
umask 077
usage=$(df -P /opt | awk 'END {print $5+0}')
level=ok
if ((usage >= 90)); then level=crit
elif ((usage >= 85)); then level=err
elif ((usage >= 75)); then level=warning
fi
state=/run/mapletools-disk.level
last=ok
if [[ -f "$state" ]]; then read -r last < "$state"; fi
if [[ "$level" != "$last" ]]; then
  priority=$level
  if [[ "$level" = ok ]]; then priority=notice; fi
  logger -p "daemon.$priority" -t mapletools-disk -- "/opt usage=$usage% level=$level previous=$last"
  echo "$level" > "$state"
fi
EOF
echo '17 * * * * root /usr/bin/flock -n /run/mapletools-disk.lock /usr/local/bin/mapletools-disk.sh' >cron
put() {
  if [ -e "$2" ]; then cp -a --parents "$2" "$work/"; fi
  install -D -o root -g root -m "$3" "$1" "$2"
}
for rule in nginx rsyslog ufw mapletools; do put "rules/$rule" "/etc/logrotate.d/$rule" 0644; done
put journal /etc/systemd/journald.conf.d/90-mapletools.conf 0644
put timer /etc/systemd/system/logrotate.timer.d/90-mapletools.conf 0644
put legacy /etc/tmpfiles.d/mapletools-builds.conf 0644
systemd-tmpfiles --create /etc/tmpfiles.d/mapletools-builds.conf
put disk /usr/local/bin/mapletools-disk.sh 0755
put cron /etc/cron.d/mapletools-disk 0644
logrotate -d /etc/logrotate.conf >installed.txt 2>&1
systemctl daemon-reload
systemctl restart logrotate.timer
systemctl restart systemd-journald
systemctl is-active systemd-journald logrotate.timer cron mapletools-web nginx
/usr/local/bin/mapletools-disk.sh
