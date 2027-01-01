#!/usr/bin/env python3
"""从可信本机输入，只有明确列出并复核过的历史代码目录才允许移除。"""
import argparse
import fcntl
import os
from pathlib import Path
import re
import shutil

parser = argparse.ArgumentParser()
parser.add_argument("--keep", nargs=2, required=True)
parser.add_argument("--apply", action="store_true")
parser.add_argument("old", nargs="+", help="目录名:inode，预览时可省略 inode")
args = parser.parse_args()
lock = open("/run/mapletools-releases.lock", "a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
root = Path("/opt")
live = root / "mapletools"


def require(ok, value):
    if not ok:
        raise SystemExit(f"拒绝清理 {value}")


def release(spec, deleting):
    name, _, inode = spec.partition(":")
    require(re.fullmatch(r"mapletools[-.](?:rollback|prev|swap|old|review|cover|stats)-[A-Za-z0-9-]+", name), name)
    path = root / name
    require(path.resolve(strict=True) == path and path.is_dir(), name)
    if deleting and args.apply:
        require(inode == str(path.stat().st_ino), name)
    for marker in ["package.json", "package-lock.json", "web/package.json", "web/dist/index.html", "node_modules"]:
        child = path / marker
        require(child.exists() and child.resolve() == child, child)
    return path


keep = [release(s, False) for s in args.keep]
old = [release(s, True) for s in args.old]
require(len(set(keep + old)) == len(keep + old), "重复或受保护的目录")
require(shutil.rmtree.avoids_symlink_attacks, "系统不支持安全递归删除")
for path in old:
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        require(not Path(line.split()[4]).is_relative_to(path), line)
    for directory, dirs, files in os.walk(path, onerror=lambda e: require(False, e)):
        for name in dirs + files:
            item = Path(directory, name)
            rel = item.relative_to(path)
            if str(rel) in {"node_modules/tar-fs/test/fixtures/invalid.tar", "web/dist/episode-helper.zip"}:
                continue
            require(not re.search(r"(?i)\.(db|sqlite3?|tar|tgz|gz|zip|bak|pem|key|part|log)$", name), rel)
            require(name not in {".git", ".env", "backups", "uploads", "mapletools-data"}, rel)
            require(str(rel) not in {"web/data", "data", "web/covers", "server-backups"}, rel)
            require(not name.startswith(".env.") or name == ".env.example", rel)
            if rel.is_relative_to("node_modules") or rel.is_relative_to("web/node_modules") or rel.is_relative_to("web/dist"):
                continue
            require(not item.is_symlink() and ((live / rel).exists() or str(rel) in {
                "release-before", "docs/web/唐人云部署-重建前记录.md"}), rel)
    print("candidate", f"{path.name}:{path.stat().st_ino}", flush=True)

# 发布目录的时间可能来自归档，不能据此推断回滚顺序
for proc in Path("/proc").glob("[0-9]*"):
    try:
        refs = [os.readlink(proc / "cwd"),
                (proc / "cmdline").read_bytes().decode(errors="replace"), (proc / "maps").read_text()]
        for fd in (proc / "fd").iterdir():
            try:
                refs.append(os.readlink(fd))
            except FileNotFoundError:
                pass
    except (FileNotFoundError, ProcessLookupError):
        continue
    for path in old:
        require(not any(str(path) in ref for ref in refs), (proc, path))
for config in ["/etc/systemd/system", "/etc/cron.d", "/etc/nginx", "/var/spool/cron/crontabs", "/etc/mapletools"]:
    for file in Path(config).rglob("*"):
        if file.is_file():
            content = file.read_bytes()
            for path in old:
                require(str(path).encode() not in content, (file, path))
print("keep", *keep, flush=True)
if args.apply:
    for spec in args.old:
        path = release(spec, True)
        shutil.rmtree(path)
        print("removed", path, flush=True)
