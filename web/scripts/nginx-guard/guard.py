#!/usr/bin/python3 -I
import difflib
import fcntl
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import time
import traceback
from collections import deque
from datetime import datetime, timedelta, timezone
from pathlib import Path

NGINX = Path("/etc/nginx")
SITE = NGINX / "sites-available/mapletools-web"
STATE = Path("/var/lib/mapletools-nginx-guard")
OWNER = (0, 0)
MAX_FILE = 256 * 1024
CST = timezone(timedelta(hours=8))

# 主配置和站点取自 12 月 28 日离机快照；不能从待查服务器自动学习新基线
SITE_SHA = "78d5706ea4e1a0f1e7677807db440cfee4c66fa4b2953290802be5442f482627"
MAIN_SHA = "4869cddce1030ceffb99bf88b1a64a0ec2b5d51c0c2377958f48533bae320522"
# 12 月 29 日复核的 mime.types 和模块加载配置；新增 include 时也不应自动 reload
DEPS_SHA = "aa4eb5922d71133d5f3dd0a11d2717fa871a7c507bcba7bac465388c2e2323f2"
# 两份现场样本位置不同，10 条指令逐行去首尾空白后相同，不在仓库保存植入代码
DIRECTIVES_SHA = "f729e9cdd4e779fd4cedcd84f120bd37324dc999995386f597e5c82bcd2227b4"
COMMENT_SHA = "6ee9b1cf9f1932913a58e47128ca710f13fa0074e8da90327e154e9102d2f8dd"
INCLUDE = b"include /etc/nginx/sites-enabled/*;"


class Unsafe(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Unsafe(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def trusted_dir(path, private=False):
    s = path.lstat()
    require(stat.S_ISDIR(s.st_mode) and (s.st_uid, s.st_gid) == OWNER
            and not s.st_mode & (0o077 if private else 0o022), "unsafe-directory")


def read_config(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and (s.st_uid, s.st_gid) == OWNER
                and not s.st_mode & 0o022 and s.st_size <= MAX_FILE, "unsafe-file")
        data = source.read(MAX_FILE + 1)
        require(len(data) == s.st_size and os.fstat(fd).st_ctime_ns == s.st_ctime_ns, "file-changing")
        return data, (s.st_dev, s.st_ino, s.st_ctime_ns, stat.S_IMODE(s.st_mode))


def check_scope():
    enabled = NGINX / "sites-enabled"
    link = enabled / SITE.name
    for path in (NGINX, SITE.parent, enabled, NGINX / "conf.d", NGINX / "modules-enabled"):
        trusted_dir(path)
    require(list(enabled.iterdir()) == [link] and link.is_symlink() and link.resolve(strict=True) == SITE,
            "enabled-site-changed")
    require(not list((NGINX / "conf.d").glob("*.conf")), "extra-include")
    main = read_config(NGINX / "nginx.conf")[0]
    require(digest(main) == MAIN_SHA and main.count(INCLUDE) == 1, "main-changed")
    paths = [NGINX / "mime.types", *(NGINX / "modules-enabled").glob("*.conf")]
    deps = {p.relative_to(NGINX).as_posix(): digest(read_config(p.resolve(strict=True))[0]) for p in paths}
    require(digest(json.dumps(deps, sort_keys=True).encode()) == DEPS_SHA, "dependencies-changed")
    return main


def known_insertions(current, approved):
    # 拒绝混合变更：除已知块外，包括空行在内的每个原字节都必须还在
    rows = current.splitlines(keepends=True)
    good = approved.splitlines(keepends=True)
    ranges = []
    i = 0
    for expected in [*good, None]:
        while i < len(rows) and rows[i] != expected:
            start = i
            if digest(rows[i].strip()) == COMMENT_SHA:
                i += 1
            block = b"\n".join(row.strip() for row in rows[i:i + 10])
            if digest(block) != DIRECTIVES_SHA:
                return []
            i += 10
            if i < len(rows) and not rows[i].strip() and (
                rows[i] != expected or rows[i + 1:i + 2] == [expected]
            ):
                i += 1
            ranges.append([start + 1, i])
        if expected is not None:
            if i == len(rows):
                return []
            i += 1
    # 指纹定位和实际删减分开核对，未来扩充指纹时也不能顺带删掉别的字节
    for first, last in reversed(ranges):
        del rows[first - 1:last]
    return ranges if b"".join(rows) == approved else []


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_file(path, data):
    with path.open("xb") as out:
        os.fchmod(out.fileno(), 0o600)
        out.write(data)
        out.flush()
        os.fsync(out.fileno())


def record(info, action, reason):
    row = dict(info, time=datetime.now(CST).isoformat(timespec="seconds"), action=action, reason=reason)
    line = json.dumps(row, ensure_ascii=True)
    priority = 3 if action in ("review", "failed") else 5
    print(f"<{priority}>{line}", flush=True)
    fd = os.open(STATE / "events.jsonl", os.O_APPEND | os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "a") as log:
        log.write(line + "\n")
        log.flush()
        os.fsync(fd)
    sync_dir(STATE)


def archive(info, current, approved):
    # 存满时保留老证据并停止自动写站点，避免异常变更挤满系统盘
    size = sum(p.lstat().st_size for p in STATE.rglob("*"))
    require(size < 64 * 1024 * 1024 and os.statvfs(STATE).f_bavail * os.statvfs(STATE).f_frsize > 128 * 1024 * 1024,
            "evidence-storage-low")
    folder = Path(tempfile.mkdtemp(prefix=datetime.now(CST).strftime("%Y%m%d-%H%M%S-"), dir=STATE))
    info["id"] = folder.name
    delta = b"".join(difflib.diff_bytes(difflib.unified_diff, current.splitlines(True),
                                       approved.splitlines(True), b"before.conf", b"approved.conf"))
    for name, data in (("before.conf", current), ("approved.conf", approved), ("to-approved.diff", delta)):
        path = folder / name
        write_file(path, data)
        require(path.read_bytes() == data, "archive-readback-failed")
    sync_dir(folder)
    info["diff_sha256"] = digest(delta)


def command(*args):
    result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            timeout=8, env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"})
    # 配置报错和 HTTP 正文可能含凭据，不把原文复制进系统日志
    if result.returncode:
        raise subprocess.CalledProcessError(result.returncode, args, stderr=result.stderr[-4096:])
    return result.stdout


def check_candidate(main, approved):
    with tempfile.TemporaryDirectory(dir=STATE) as scratch:
        site = Path(scratch) / SITE.name
        config = Path(scratch) / "nginx.conf"
        write_file(site, approved)
        write_file(config, main.replace(INCLUDE, f"include {site};".encode()))
        command("/usr/sbin/nginx", "-t", "-c", str(config))


def master():
    pid = command("/usr/bin/systemctl", "show", "nginx.service", "-p", "MainPID", "--value").strip()
    require(pid.isdigit() and int(pid) > 1, "nginx-not-active")
    return int(pid)


def workers(pid):
    result = set()
    for child in Path(f"/proc/{pid}/task/{pid}/children").read_text().split():
        try:
            if Path(f"/proc/{child}/cmdline").read_bytes().startswith(b"nginx: worker process"):
                result.add(child)
        except FileNotFoundError:
            # 刚退出的旧 worker 不是一次重载成功的证据
            continue
    return result


def check_response():
    response = command("/usr/bin/curl", "-q", "--noproxy", "*", "--resolve", "anime.alcmaple.cn:443:127.0.0.1",
                       "--connect-timeout", "2", "--max-time", "6", "--max-filesize", "524288",
                       "--http1.1", "-fsS", "-D", "-", "https://anime.alcmaple.cn/")
    headers, _, html = response.partition(b"\r\n\r\n")
    policies = [h.lower() for h in headers.splitlines() if h.lower().startswith(b"content-security-policy:")]
    require(headers.startswith(b"HTTP/1.1 200 ") and len(policies) == 1 and b"'unsafe-inline'" not in policies[0]
            and b"frame-src 'none'" in policies[0] and b'http-equiv="Content-Security-Policy"' in html
            and not any(s in response.lower() for s in (b"weifile.sbs", b"g17-csp", b"g17-subfilter")),
            "origin-policy-or-html")


def unchanged(snapshot):
    check_scope()
    require(read_config(SITE) == snapshot, "site-changed-concurrently")


def replace_site(snapshot, approved):
    fd, name = tempfile.mkstemp(prefix=".maple-guard-", dir=SITE.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(approved)
            out.flush()
            os.fchmod(fd, 0o644)
            os.fsync(fd)
        unchanged(snapshot)
        os.replace(name, SITE)
        sync_dir(SITE.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def handle(mode):
    info = {"site": str(SITE), "approved": SITE_SHA}
    phase = "inspection"
    try:
        approved = read_config(STATE / "approved.conf")[0]
        require(digest(approved) == SITE_SHA, "invalid-baseline")
        trusted_dir(SITE.parent)
        snapshot = read_config(SITE)
        current, identity = snapshot
        info["before"] = digest(current)
        if current != approved and mode == "run":
            phase = "preserve"
            archive(info, current, approved)
            phase = "inspection"
        require(identity[-1] == 0o644, "site-mode")
        main = check_scope()
        if current == approved:
            if mode == "verify":
                check_candidate(main, approved)
                unchanged(snapshot)
                command("/usr/sbin/nginx", "-t")
                require(workers(master()), "no-active-workers")
                check_response()
            print(f"clean {SITE_SHA} mode={mode} no change, no reload")
            return 0
        info["lines"] = known_insertions(current, approved)
        reason = "known-weifile-iframe" if info["lines"] else "unapproved-change"
        if mode != "run":
            print(f"{reason} {info['before']} no change, no reload")
            return 2
        phase = "preserve"
        if not info["lines"]:
            record(info, "review", reason)
            return 2
        record(info, "prepared", reason)
        phase = "candidate-test"
        check_candidate(main, approved)
        pid = master()
        old = workers(pid)
        require(old, "no-active-workers")
        phase = "atomic-replace"
        replace_site(snapshot, approved)
        installed = read_config(SITE)
        require(installed[0] == approved, "unexpected-installed-bytes")
        info["after"] = digest(installed[0])
        record(info, "replaced", reason)
        phase = "installed-test"
        unchanged(installed)
        command("/usr/sbin/nginx", "-t")
        phase = "reload"
        unchanged(installed)
        require(master() == pid, "nginx-master-changed")
        command("/usr/bin/systemctl", "reload", "nginx.service")
        # reload 只代表信号送达，另查新 worker 和一次本机 HTTPS，不重试 HTTP
        phase = "post-reload"
        time.sleep(1)
        require(master() == pid and workers(pid) - old, "worker-generation-unconfirmed")
        check_response()
        unchanged(installed)
        record(info, "verified", reason)
        return 0
    except Exception as error:
        if not isinstance(error, (Unsafe, OSError, subprocess.SubprocessError)):
            traceback.print_exc()
        why = str(error) if isinstance(error, Unsafe) else f"{type(error).__name__}:{getattr(error, 'errno', '-')}"
        if isinstance(error, subprocess.CalledProcessError):
            why = f"{Path(error.cmd[0]).name}-exit-{error.returncode}"
            if "id" in info and error.stderr:
                try:
                    write_file(STATE / info["id"] / "error.txt", error.stderr)
                except OSError:
                    traceback.print_exc()
        if mode == "run":
            record(info, "review" if phase == "inspection" else "failed", f"{phase}:{why}")
        else:
            print(f"{phase}:{why}", file=sys.stderr)
        return 1


def history():
    log = STATE / "events.jsonl"
    if not log.exists() or not log.stat().st_size:
        print("暂无清除或待复核记录")
        return
    labels = {"prepared": "已保全原件", "replaced": "已写入，待验收", "verified": "已清除并验收",
              "review": "未自动清除，待复核", "failed": "处置失败，需核对运行状态"}
    with log.open() as source:
        for line in deque(source, maxlen=30):
            row = json.loads(line)
            print(row["time"], row.get("id", "-"), labels[row["action"]], row["reason"],
                  "行", row.get("lines", []), "原文件", row.get("before", "-"), "写入", row.get("after", "-"))


def main():
    os.umask(0o077)
    require(os.geteuid() == 0, "root-required")
    trusted_dir(STATE, private=True)
    mode = sys.argv[1:] or ["status"]
    if mode not in (["run"], ["status"], ["verify"], ["history"]):
        raise SystemExit("usage: mapletools-nginx-guard [status|verify|history|run]")
    lock = os.open(STATE, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_SH if mode in (["status"], ["history"]) else fcntl.LOCK_EX)
        if mode == ["history"]:
            history()
            return 0
        return handle(mode[0])
    finally:
        os.close(lock)


if __name__ == "__main__":
    sys.exit(main())
