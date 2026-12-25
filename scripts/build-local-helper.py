"""Cross-compile the optional pure-Go Apex Local Helper binaries."""
import argparse
import os
from pathlib import Path
import subprocess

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
    args = parser.parse_args()
    build(args.output.resolve(), args.platforms)


if __name__ == "__main__":
    main()
