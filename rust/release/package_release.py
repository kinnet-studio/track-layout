#!/usr/bin/env python3
"""Stage/test release builds and assemble the multi-platform Godot addon."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import tomllib
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
NAME = "track-layout"
CRATE = NAME + "-godot"
STEM = CRATE.replace("-", "_")
VERSION = tomllib.loads((ROOT / "rust/godot/Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]
GODOT = "4.3"
BASE = f"https://github.com/godotengine/godot-builds/releases/download/{GODOT}-stable/"
WEB = "web-wasm32"
PLATFORMS = {
    "linux-x86_64": ("x86_64-unknown-linux-gnu", f"lib{STEM}.so", f"lib{STEM}.so", "linux.x86_64", "linux.x86_64.zip", f"Godot_v{GODOT}-stable_linux.x86_64"),
    "windows-x86_64": ("x86_64-pc-windows-msvc", f"{STEM}.dll", f"{STEM}.dll", "windows.x86_64", "win64.exe.zip", f"Godot_v{GODOT}-stable_win64_console.exe"),
    "macos-arm64": ("aarch64-apple-darwin", f"lib{STEM}.dylib", f"lib{STEM}.arm64.dylib", "macos.arm64", "macos.universal.zip", "Godot.app/Contents/MacOS/Godot"),
    "macos-x86_64": ("x86_64-apple-darwin", f"lib{STEM}.dylib", f"lib{STEM}.x86_64.dylib", "macos.x86_64", "macos.universal.zip", "Godot.app/Contents/MacOS/Godot"),
    # The Godot program here is the one that exports; the test itself runs in browsers.
    WEB: ("wasm32-unknown-emscripten", f"{STEM}.wasm", f"{STEM}.wasm", "web.wasm32", "linux.x86_64.zip", f"Godot_v{GODOT}-stable_linux.x86_64"),
}
WEB_TEMPLATE = "web_dlink_nothreads_release.zip"
WEB_PRESET = """[preset.0]
name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter="*.json"
exclude_filter=""
script_export_mode=0

[preset.0.options]
custom_template/release="{template}"
variant/extensions_support=true
variant/thread_support=false
"""


def descriptor() -> str:
    lines = ['[configuration]', 'entry_symbol = "gdext_rust_init"', f'compatibility_minimum = "{GODOT}"', '', '[libraries]']
    for _, _, filename, feature, _, _ in PLATFORMS.values():
        lines.append(f'{feature} = "./bin/{filename}"')
    return "\n".join(lines) + "\n"


def stage(platform: str, stage_dir: Path) -> Path:
    target, source, filename, _, _, _ = PLATFORMS[platform]
    addon = stage_dir / "addons" / NAME
    (addon / "bin").mkdir(parents=True, exist_ok=True)
    (addon / f"{NAME}.gdextension").write_text(descriptor(), encoding="utf-8")
    shutil.copy2(ROOT / "rust/target" / target / "release" / source, addon / "bin" / filename)
    for file in ("project.godot", "smoke.gd", "graph_smoke.gd", "fixtures.json"):
        shutil.copy2(ROOT / "rust/godot-demo" / file, stage_dir / file)
    cache = stage_dir / ".godot"
    cache.mkdir(exist_ok=True)
    (cache / "extension_list.cfg").write_text(f"res://addons/{NAME}/{NAME}.gdextension\n", encoding="utf-8")
    return stage_dir


def fetch(name: str, path: Path) -> None:
    request = urllib.request.Request(BASE + name, headers={"User-Agent": "Godot-addon-release"})
    with urllib.request.urlopen(request, timeout=120) as response, path.open("wb") as out:
        shutil.copyfileobj(response, out)


def smoke_web(exe: Path, stage_dir: Path, temp: Path) -> None:
    """Export the staged demo and run its checks in Chromium and Firefox."""
    templates = temp / "templates.tpz"
    fetch(f"Godot_v{GODOT}-stable_export_templates.tpz", templates)
    with zipfile.ZipFile(templates) as z:
        template = Path(z.extract("templates/" + WEB_TEMPLATE, temp))
    (stage_dir / "export_presets.cfg").write_text(WEB_PRESET.format(template=template.as_posix()), encoding="utf-8")
    site = temp / "site"
    site.mkdir()
    # This editor has no library of its own in the stage and says so; the browsers judge the export.
    subprocess.run([str(exe), "--headless", "--path", str(stage_dir), "--export-release", "Web", str(site / "index.html")],
                   check=True, timeout=300)
    subprocess.run(["node", str(ROOT / "rust/release/web_smoke.mjs"), str(site)], check=True, timeout=300)


def smoke(platform: str, stage_dir: Path) -> None:
    _, _, _, _, suffix, executable = PLATFORMS[platform]
    with tempfile.TemporaryDirectory(prefix="godot-release-test-") as tmp:
        temp = Path(tmp)
        archive = temp / "godot.zip"
        fetch(f"Godot_v{GODOT}-stable_{suffix}", archive)
        if platform.startswith("macos"):
            subprocess.run(["ditto", "-x", "-k", str(archive), str(temp)], check=True)
        else:
            with zipfile.ZipFile(archive) as z:
                z.extractall(temp)
        exe = temp / executable
        if not exe.is_file():
            raise RuntimeError(f"Godot executable not found: {exe}")
        exe.chmod(0o755)
        if platform == WEB:
            smoke_web(exe, stage_dir, temp)
            return
        proc = subprocess.run([str(exe), "--headless", "--path", str(stage_dir), "--audio-driver", "Dummy", "--script", "res://smoke.gd"],
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8", errors="replace", timeout=180)
        print(proc.stdout, flush=True)
        marker = "TRACK_RESULT"
        if proc.returncode or marker not in proc.stdout or re.search(r"SCRIPT ERROR|ERROR:", proc.stdout):
            raise RuntimeError("Native Godot smoke test failed")


def package(parts: Path, dist: Path, source_sha: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{40}", source_sha):
        raise ValueError("Expected full source commit")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", VERSION):
        raise ValueError("Expected a stable major.minor.patch version")
    dist.mkdir(parents=True, exist_ok=True)
    archive = dist / f"{CRATE}-v{VERSION}.zip"
    prefix = f"addons/{NAME}/"
    manifest = {"schema": 1, "name": NAME, "version": VERSION, "source_commit": source_sha,
                "godot_minimum": GODOT, "platforms": list(PLATFORMS)}
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(prefix + f"{NAME}.gdextension", descriptor())
        z.writestr(prefix + "package.json", json.dumps(manifest, indent=2) + "\n")
        for platform, (_, _, filename, _, _, _) in PLATFORMS.items():
            binary = parts / ("native-" + platform) / filename
            if not binary.is_file() or not binary.stat().st_size:
                raise ValueError(f"Missing or empty tested library: {binary}")
            z.write(binary, prefix + "bin/" + filename)
    checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_suffix(".zip.sha256").write_text(f"{checksum}  {archive.name}\n", encoding="ascii")
    return archive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("version")
    s = commands.add_parser("test")
    s.add_argument("platform", choices=PLATFORMS)
    s.add_argument("stage", type=Path)
    p = commands.add_parser("package")
    p.add_argument("parts", type=Path)
    p.add_argument("dist", type=Path)
    p.add_argument("source_commit")
    args = parser.parse_args()
    if args.command == "version":
        if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", VERSION):
            raise ValueError("Expected a stable major.minor.patch version")
        print(VERSION)
    elif args.command == "test":
        smoke(args.platform, stage(args.platform, args.stage))
    else:
        print(package(args.parts, args.dist, args.source_commit))


if __name__ == "__main__":
    main()
