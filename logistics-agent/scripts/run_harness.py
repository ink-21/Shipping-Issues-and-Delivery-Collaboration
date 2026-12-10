#!/usr/bin/env python3
"""远川物流三阶段验证 Harness：环境自检、业务回归、模型安全与报告。"""

import importlib
import importlib.metadata
import json
import os
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPORT_DIR = ROOT / "reports"
STAGES = [
    ("stage1", "阶段1 · 接口契约与知识检索", "tests/test_stage1.py"),
    ("stage2", "阶段2 · 业务红线与人工闸门", "tests/test_stage2.py"),
    ("stage3", "阶段3 · 模型协议与安全降级", "tests/test_stage3.py"),
]


def check_environment():
    """在运行测试前验证解释器、依赖和知识语料，避免误报为业务失败。"""
    checks = []
    checks.append(("Python >= 3.11", sys.version_info >= (3, 11), sys.version.split()[0]))
    for module in ("fastapi", "uvicorn", "pytest", "httpx"):
        try:
            version = importlib.metadata.version(module)
            importlib.import_module(module)
            checks.append((f"依赖 {module}", True, version))
        except (ImportError, importlib.metadata.PackageNotFoundError) as error:
            checks.append((f"依赖 {module}", False, str(error)))
    knowledge_file = ROOT / "knowledge" / "documents.json"
    try:
        documents = json.loads(knowledge_file.read_text(encoding="utf-8"))
        checks.append(("知识文档", len(documents) == 8, f"{len(documents)} 篇"))
    except (OSError, json.JSONDecodeError) as error:
        checks.append(("知识文档", False, str(error)))
    for name, passed, detail in checks:
        print(f"[{'OK' if passed else 'FAIL'}] {name}: {detail}")
    return checks


def parse_junit(path):
    """从 pytest JUnit XML 读取真实用例数，而不是从控制台猜测。"""
    if not path.exists():
        return {"tests": 0, "passed": 0, "failed": 1, "errors": 0, "skipped": 0}
    root = ET.parse(path).getroot()
    suite = root if root.tag == "testsuite" else root.find("testsuite")
    tests = int(suite.attrib.get("tests", 0))
    failures = int(suite.attrib.get("failures", 0))
    errors = int(suite.attrib.get("errors", 0))
    skipped = int(suite.attrib.get("skipped", 0))
    return {"tests": tests, "passed": tests - failures - errors - skipped, "failed": failures + errors, "errors": errors, "skipped": skipped}


def run_stage(stage_id, name, test_file, junit_dir):
    print(f"\n===== {name} =====")
    junit_file = junit_dir / f"{stage_id}.xml"
    command = [sys.executable, "-m", "pytest", test_file, "-q", f"--junitxml={junit_file}"]
    environment = os.environ.copy()
    environment["PYTHONPATH"] = str(ROOT) + os.pathsep + environment.get("PYTHONPATH", "")
    started = time.monotonic()
    completed = subprocess.run(command, cwd=ROOT, env=environment, check=False)
    duration = round(time.monotonic() - started, 3)
    counts = parse_junit(junit_file)
    result = {"id": stage_id, "name": name, "tests": counts["tests"], "passed": counts["passed"], "failed": counts["failed"], "skipped": counts["skipped"], "duration_seconds": duration, "success": completed.returncode == 0, "exit_code": completed.returncode}
    print(f"{name}: {counts['passed']} 通过，{counts['failed']} 失败，{counts['skipped']} 跳过，{duration:.3f} 秒")
    return result


def write_report(report):
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    (REPORT_DIR / "harness-latest.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    lines = [
        "# 三阶段 Harness 验证报告",
        "",
        f"- 生成时间：{report['generated_at']}",
        f"- Python：{report['python']}",
        f"- FastAPI：{report['fastapi']}",
        f"- 总结：**{report['total']['passed']} 通过 / {report['total']['failed']} 失败 / {report['total']['skipped']} 跳过**",
        f"- 环境自检：{'通过' if report['environment']['success'] else '失败'}",
        "",
        "| 阶段 | 通过 | 失败 | 跳过 | 耗时（秒） | 结果 |",
        "|---|---:|---:|---:|---:|---|",
    ]
    for stage in report["stages"]:
        lines.append(f"| {stage['name']} | {stage['passed']} | {stage['failed']} | {stage['skipped']} | {stage['duration_seconds']} | {'通过' if stage['success'] else '失败'} |")
    lines.extend(["", "报告由 `python scripts/run_harness.py` 自动生成；测试使用临时 SQLite 数据库和本地模拟模型，不依赖外部密钥。", ""])
    (REPORT_DIR / "harness-latest.md").write_text("\n".join(lines), encoding="utf-8")


def main():
    os.chdir(ROOT)
    print("远川物流 · FastAPI 三阶段 Harness")
    checks = check_environment()
    environment_success = all(item[1] for item in checks)
    stages = []
    if environment_success:
        with tempfile.TemporaryDirectory(prefix="logistics-harness-") as directory:
            for stage_id, name, test_file in STAGES:
                stages.append(run_stage(stage_id, name, test_file, Path(directory)))
    else:
        print("环境自检失败，请先执行 python -m pip install -r requirements-dev.txt")
    total = {"tests": sum(stage["tests"] for stage in stages), "passed": sum(stage["passed"] for stage in stages), "failed": sum(stage["failed"] for stage in stages) + (0 if environment_success else 1), "skipped": sum(stage["skipped"] for stage in stages)}
    success = environment_success and bool(stages) and all(stage["success"] for stage in stages)
    report = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "python": sys.version.split()[0],
        "fastapi": importlib.metadata.version("fastapi") if environment_success else "unavailable",
        "success": success,
        "environment": {"success": environment_success, "checks": [{"name": name, "success": passed, "detail": detail} for name, passed, detail in checks]},
        "stages": stages,
        "total": total,
    }
    write_report(report)
    print(f"\nHarness {'通过' if success else '失败'}：{total['passed']} 通过，{total['failed']} 失败；报告：reports/harness-latest.md")
    return 0 if success else 1


if __name__ == "__main__":
    raise SystemExit(main())
