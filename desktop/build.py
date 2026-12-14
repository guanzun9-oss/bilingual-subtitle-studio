"""Build the desktop preview from the verified local Worker and the same static assets."""
from pathlib import Path
import os, plistlib, shutil, subprocess, sys, tempfile, urllib.request, zipfile

root = Path(__file__).resolve().parents[1]
port = int(sys.argv[1])
out = Path(sys.argv[2]).resolve()
out.mkdir(parents=True,exist_ok=True)
client = root / "dist/client"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
version = "1.0.0"
with tempfile.TemporaryDirectory() as scratch:
    base = Path(scratch)
    shutil.copy(root/"desktop/main.go",base)
    site = base / "site"
    site.mkdir()
    shutil.copytree(client/"_next",site/"_next",ignore=shutil.ignore_patterns("*.map"))
    for name in ("app192.png","app512.png","favicon.svg","cuewise-sw.js","manifest.webmanifest","og-v2.png"):
        shutil.copy(client/name,site)
    for locale in "zh-CN zh-TW en ja ko es fr de pt ru ar".split():
        req = urllib.request.Request(f"http://127.0.0.1:{port}/{locale}",headers={"Host":"127.0.0.1:38647","Accept":"text/html"})
        with opener.open(req,timeout=45) as response:
            body = response.read()
            assert b'Cuewise' in body and b'suite-tools' in body and b'/_next/static/' in body
            (site/(locale+".html")).write_bytes(body)
    for platform,arch in (("linux","amd64"),("windows","amd64"),("darwin","arm64"),("darwin","amd64")):
        flags = "-s -w" + (" -H=windowsgui" if platform=="windows" else "")
        name = "Cuewise.exe" if platform=="windows" else "Cuewise"
        binary = base/name
        print("Building",platform,arch,flush=True)
        subprocess.run(["go","build","-trimpath","-ldflags",flags,"-o",str(binary),"main.go"],
                       env=dict(os.environ,GOOS=platform,GOARCH=arch,CGO_ENABLED="0"),cwd=base,check=True)
        if platform=="linux":
            shutil.copy(binary,root/"tmp/Cuewise-test")
            continue
        label={"windows":"Windows-x64","darwin":"Mac-Apple-Silicon" if arch=="arm64" else "Mac-Intel"}[platform]
        with zipfile.ZipFile(out/f"Cuewise-{label}.zip","w",compression=zipfile.ZIP_DEFLATED) as z:
            if platform=="darwin":
                z.write(binary,"Cuewise.app/Contents/MacOS/Cuewise")
                z.writestr("Cuewise.app/Contents/Info.plist",plistlib.dumps(dict(
                    CFBundleName="Cuewise",CFBundleIdentifier="org.cuewise.studio",CFBundleExecutable="Cuewise",
                    CFBundleVersion=version,CFBundleShortVersionString=version,CFBundlePackageType="APPL",
                    LSMinimumSystemVersion="13.0",LSUIElement=True)))
            else:
                z.write(binary,name)
            z.write(root/"desktop/README.md","README.md")
