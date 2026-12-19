"""JudgeBox 在线备份脚本（Windows / Linux 通用）。

用法：
    python scripts/backup.py [--out DIR] [--keep N] [--no-env]

备份内容：
  - data/judgebox.db 的 SQLite 在线一致快照（使用 Connection.backup，兼容 WAL）
  - problems/ 整个题目目录
  - .env（可选，含密钥，备份目录请自行限制访问权限）

默认保留最近 14 份备份（--keep，0 表示不清理）。备份目录默认 data/backups/。
恢复时停止后端，把 sqlite 快照覆盖 data/judgebox.db，problems/ 覆盖回项目目录后重启。
"""

from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
DB_PATH = DATA / "judgebox.db"
PROBLEMS_DIR = ROOT / "problems"
ENV_FILE = ROOT / ".env"


def backup(out_dir: Path, keep: int, include_env: bool) -> Path:
    if not DB_PATH.is_file():
        raise SystemExit(f"数据库不存在：{DB_PATH}")
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    dest = out_dir / f"judgebox-backup-{stamp}"
    dest.mkdir(parents=True, exist_ok=False)

    # SQLite 在线备份：通过 sqlite3 连接执行，WAL 下也能得到一致快照。
    src = sqlite3.connect(str(DB_PATH), timeout=30.0)
    try:
        dst = sqlite3.connect(str(dest / "judgebox.db"))
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()

    if PROBLEMS_DIR.is_dir():
        shutil.copytree(PROBLEMS_DIR, dest / "problems")
    if include_env and ENV_FILE.is_file():
        # 只备份服务端自身配置，不复制 data/.jwt_secret（若显式配置可另存）；
        # 复制 .env 后再收紧权限（Linux 600）。
        shutil.copy2(ENV_FILE, dest / ".env")
        try:
            (dest / ".env").chmod(0o600)
        except OSError:
            pass

    manifest = {
        "created_at": stamp,
        "database": "judgebox.db",
        "includes_problems": (dest / "problems").is_dir(),
        "includes_env": (dest / ".env").is_file(),
        "restore": "停止后端后用 judgebox.db 覆盖 data/judgebox.db，problems/ 覆盖回项目目录，再启动。",
    }
    _write_manifest(dest, manifest)

    if keep and keep > 0:
        _prune(out_dir, keep)
    return dest


def _write_manifest(dest: Path, manifest: dict) -> None:
    (dest / "backup-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def _prune(out_dir: Path, keep: int) -> None:
    backups = sorted(
        (p for p in out_dir.iterdir() if p.is_dir() and p.name.startswith("judgebox-backup-")),
        key=lambda p: p.name,
    )
    for old in backups[:-keep]:
        shutil.rmtree(old, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="JudgeBox 在线备份")
    parser.add_argument("--out", default=str(DATA / "backups"), help="备份输出目录")
    parser.add_argument("--keep", type=int, default=14, help="保留最近 N 份备份，0 不清理")
    parser.add_argument("--no-env", action="store_true", help="不备份 .env")
    args = parser.parse_args(argv)

    dest = backup(Path(args.out), args.keep, not args.no_env)
    print(f"备份完成：{dest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
