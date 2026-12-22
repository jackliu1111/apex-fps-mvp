"""Build the working tree, test the local services and collect browser evidence."""
import json
import os
from pathlib import Path
import socket
import subprocess as sp
import sys
import tempfile
import time
import urllib.request
from contextlib import ExitStack, contextmanager

scripts = Path(__file__).resolve().parent
root = scripts.parents[3]
os.chdir(root)
parent = Path(sys.argv[1]).expanduser() if len(sys.argv) > 1 else Path.home() / "Movies/ApexLocalCut"
parent.mkdir(parents=True, exist_ok=True)
out = Path(tempfile.mkdtemp(prefix=time.strftime("%Y%m%d-%H%M%S-"), dir=parent.resolve()))
print(out, flush=True)
report = {"head": sp.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
          "workingTree": sp.check_output(["git", "status", "--short"], text=True).splitlines(),
          "stages": {}}


@contextmanager
def server(name, command, tmp):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    address = f"127.0.0.1:{port}"
    url = f"http://{address}/"
    env = dict(os.environ, TMPDIR=tmp, REVIEW_ROOM_ADDR=address, REVIEW_ROOM_CREATE_KEY="")
    with (out / (name + ".log")).open("w") as log:
        proc = sp.Popen([arg.replace("{port}", str(port)) for arg in command],
                        stdout=log, stderr=sp.STDOUT, env=env)
        try:
            for _ in range(100):
                if proc.poll() is not None:
                    break
                try:
                    with urllib.request.urlopen(url, timeout=1) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError(name + " startup timed out")
            if proc.poll() is not None:
                raise RuntimeError(name + " exited during startup")
            yield url
        finally:
            proc.terminate()
            proc.wait(timeout=10)


def run(name, *cmd, cwd=root):
    with (out / (name + ".log")).open("w") as log:
        result = sp.run(cmd, cwd=cwd, stdout=log, stderr=sp.STDOUT)
    status = "FAIL" if result.returncode else "PASS"
    report["stages"][name] = status
    print(name, status, flush=True)
    return not result.returncode


def probe(path, packets=False):
    entries = "stream=codec_name,width,height,start_time,duration,extradata_hash"
    if packets:
        entries += ":packet=stream_index,pts_time,data_hash"
    return json.loads(sp.check_output(["ffprobe", "-v", "error", "-show_entries", entries,
                                       "-show_data_hash", "sha256", "-of", "json", path]))


def verify():
    original = probe("site/demo-apex-clip.mp4", True)
    clip = probe(out / "clip.mp4", True)
    meta = json.loads((out / "manifest.json").read_text())["clips"][0]
    if len(clip["streams"]) != 2:
        raise ValueError("Expected one video and one audio track")
    if abs(float(clip["streams"][0]["duration"]) - (meta["endMs"] - meta["startMs"])/1000) > .002:
        raise ValueError("Video duration differs from actual range")
    counts = {}
    for index, kind in enumerate(("video", "audio")):
        src, dest = original["streams"][index], clip["streams"][index]
        if src["extradata_hash"] != dest["extradata_hash"]:
            raise ValueError(kind + " configuration changed")
        packets = [p for p in original["packets"] if p["stream_index"] == index]
        saved = [p for p in clip["packets"] if p["stream_index"] == index]
        shift = float(original["streams"][0]["start_time"]) + meta["startMs"]/1000
        first = next(i for i, p in enumerate(packets) if abs(float(p["pts_time"]) - float(saved[0]["pts_time"]) - shift) < .001)
        for i, p in enumerate(saved):
            q = packets[first+i]
            if p["data_hash"] != q["data_hash"] or abs(float(q["pts_time"]) - float(p["pts_time"]) - shift) > .001:
                raise ValueError(f"{kind} packet {i} changed")
        counts[kind] = len(saved)
    report["matchingPackets"] = counts


def main():
    room = root / "review-room"
    run("site-unit", "npm", "run", "test:unit")
    run("room-unit", "node", "--test", *sorted(room.glob("tests/*.test.mjs")), cwd=room)
    run("go-test", "go", "test", "-count=1", "./...", cwd=room)
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        binary = str(Path(tmp) / "room")
        if not run("build", "go", "build", "-o", binary, ".", cwd=room):
            return
        site = stack.enter_context(server("site", [sys.executable, "model_web_ui/browser.prototype/serve.py", "--port", "{port}"], tmp))
        url = stack.enter_context(server("room", [binary], tmp))
        for test in ("raster-ui", "directory-drop", "auto-cut"):
            run(test, "node", f"tests/{test}-smoke.mjs", url, cwd=room)
        if not run("capture", "node", scripts / "capture.mjs", site, url, out):
            return
    if not run("encode", "ffmpeg", "-v", "error", "-i", out / "capture.webm", "-an", "-c:v", "libx264",
               "-crf", "17", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out / "workflow.mp4"):
        return
    (out / "capture.webm").unlink()
    for name in ("workflow", "clip"):
        path = out / (name + ".mp4")
        run("decode-" + name, "ffmpeg", "-v", "error", "-xerror", "-i", path, "-f", "null", "-")
        report[name] = {"bytes": path.stat().st_size, "streams": probe(path)["streams"]}
    report["stages"]["sample-match"] = "FAIL"
    verify()
    report["stages"]["sample-match"] = "PASS"


try:
    main()
except Exception as error:
    report["error"] = str(error)
    raise
finally:
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
if "FAIL" in report["stages"].values() or "matchingPackets" not in report:
    sys.exit(1)
