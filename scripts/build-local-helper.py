"""Build the standalone helpers and, on Mac, the optional menu bar app."""
import argparse
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile

REPO_ROOT = Path(__file__).resolve().parents[1]
HELPER_DIR = REPO_ROOT / "local-helper"

TARGETS = {
    "windows-amd64": ("windows", "amd64", "Apex-Local-Helper-Windows-x64.exe"),
    "darwin-arm64": ("darwin", "arm64", "Apex-Local-Helper-macOS-arm64"),
}


def build(output_dir: Path, platforms: list[str]) -> list[Path]:
    output_dir.mkdir(parents=True, exist_ok=True)
    built: list[Path] = []
    for key in platforms:
        goos, goarch, filename = TARGETS[key]
        dest = output_dir / filename
        env = dict(os.environ, GOOS=goos, GOARCH=goarch, CGO_ENABLED="0", GOTOOLCHAIN="local")
        ldflags = "-s -w -H=windowsgui" if goos == "windows" else "-s -w"
        subprocess.run(
            ["go", "build", "-trimpath", f"-ldflags={ldflags}", "-o", str(dest), "./cmd/apex-local-helper"],
            cwd=HELPER_DIR,
            env=env,
            check=True,
        )
        size_mib = dest.stat().st_size / (1024 * 1024)
        print(f"Built {dest} ({size_mib:.2f} MiB)")
        built.append(dest)
    return built


def build_mac_app(output_dir: Path) -> Path:
    """Package an Apple silicon app, then check the copy users will unzip."""
    name = "Apex 桌面助手"
    binary = "ApexDesktopHelper"
    minimum = "13.0"
    source = (HELPER_DIR / "internal/helper/server.go").read_text(encoding="utf-8")
    version = re.search(r'^\s*Version\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"', source, re.M)
    if not version:
        raise ValueError("Cannot read the desktop helper version")
    archive = output_dir / (TARGETS["darwin-arm64"][2] + ".zip")
    env = dict(os.environ, GOOS="darwin", GOARCH="arm64", CGO_ENABLED="1",
               GOTOOLCHAIN="local", MACOSX_DEPLOYMENT_TARGET=minimum)

    def run(*command, cwd=REPO_ROOT):
        subprocess.run(command, cwd=cwd, env=env, check=True)

    with tempfile.TemporaryDirectory(dir=output_dir) as directory:
        temp = Path(directory)
        app = temp / (name + ".app")
        contents = app / "Contents"
        executable = contents / "MacOS" / binary
        resources = contents / "Resources"
        executable.parent.mkdir(parents=True)
        resources.mkdir()
        run("go", "build", "-tags", "desktop_menu", "-trimpath", "-ldflags=-s -w",
            "-o", executable, "./cmd/apex-local-helper", cwd=HELPER_DIR)
        iconset = temp / "AppIcon.iconset"
        iconset.mkdir()
        icon = temp / "brand.svg"
        with icon.open("wb") as output:
            subprocess.run(["node", "--input-type=module", "-e",
                            "import {buildFaviconSvg} from './site/brand-icon.mjs';"
                            "process.stdout.write(buildFaviconSvg())"],
                           stdout=output, cwd=REPO_ROOT, check=True)
        for size in (16, 32, 128, 256, 512):
            for scale, suffix in ((1, ""), (2, "@2x")):
                px = str(size * scale)
                png = iconset / f"icon_{size}x{size}{suffix}.png"
                run("sips", "-s", "format", "png", "-z", px, px, icon, "--out", png)
        run("iconutil", "-c", "icns", iconset, "-o", resources / "AppIcon.icns")
        info = {
            "CFBundleName": name,
            "CFBundleDisplayName": name,
            "CFBundleExecutable": binary,
            "CFBundleIdentifier": "com.fpslocalcut.desktop-helper",
            "CFBundleIconFile": "AppIcon.icns",
            "CFBundlePackageType": "APPL",
            "CFBundleInfoDictionaryVersion": "6.0",
            "CFBundleShortVersionString": version[1],
            "CFBundleVersion": version[1],
            "LSMinimumSystemVersion": minimum,
            "LSUIElement": True,
            "NSHighResolutionCapable": True,
        }
        for folder in ("DesktopFolder", "DocumentsFolder", "DownloadsFolder",
                       "RemovableVolumes", "NetworkVolumes"):
            info[f"NS{folder}UsageDescription"] = "读取你选择的录像目录，保存成片或复盘缓存。"
        (contents / "Info.plist").write_bytes(plistlib.dumps(info))
        # An ad-hoc signature provides integrity only, without notarization.
        run("codesign", "--force", "--sign", "-", app)
        run("codesign", "--verify", "--deep", "--strict", app)
        zipped = temp / archive.name
        run("ditto", "-c", "-k", "--keepParent", "--norsrc", "--noextattr", app, zipped)
        expanded = temp / "expanded"
        run("ditto", "-x", "-k", zipped, expanded)
        run("codesign", "--verify", "--deep", "--strict", expanded / app.name)
        if not os.access(expanded / executable.relative_to(temp), os.X_OK):
            raise ValueError("Unzipped helper is not executable")
        zipped.replace(archive)
    print(f"Built {archive} ({archive.stat().st_size / (1024 * 1024):.2f} MiB)")
    return archive


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=REPO_ROOT / "dist" / "local-helper")
    parser.add_argument(
        "--platforms",
        nargs="+",
        choices=sorted(TARGETS),
        default=list(TARGETS),
        help="Target platform pairs to compile",
    )
    parser.add_argument("--mac-app", action="store_true",
                        help="Also build the macOS menu bar app ZIP on a Mac with Xcode tools and Node")
    args = parser.parse_args()
    if args.mac_app and (sys.platform != "darwin" or "darwin-arm64" not in args.platforms):
        parser.error("--mac-app requires a Mac and the darwin-arm64 target")
    build(args.output.resolve(), args.platforms)
    if args.mac_app:
        build_mac_app(args.output.resolve())


if __name__ == "__main__":
    main()
