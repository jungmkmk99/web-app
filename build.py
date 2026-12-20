"""교육 웹앱10 단일 파일 빌드: apps/01.html ~ apps/10.html 을 base64로 셸에 내장.

  python build.py                      # apps/ 의 현재 파일로 빌드 (기본)
  python build.py <웹앱 10종 폴더>      # 폴더의 "NN 이름.html" 10개를 apps/ 로 가져온 뒤 빌드
  python build.py <폴더|-> <파일> ...   # 가져오면서 번호가 같은 앱을 지정 파일로 교체 (- 는 폴더 없이 교체만)

apps/ 가 원본입니다. 앱을 고치면 apps/NN.html 을 직접 고치고 다시 빌드하세요.
"""
import base64, pathlib, shutil, sys

HERE = pathlib.Path(__file__).parent
APPS = HERE / "apps"
OUT = HERE / "index.html"
APPS.mkdir(exist_ok=True)

args = sys.argv[1:]
if args and args[0] != "-":
    files = sorted(pathlib.Path(args[0]).glob("[0-9][0-9] *.html"))
    assert len(files) == 10, [f.name for f in files]
    for f in files:
        shutil.copyfile(f, APPS / f"{f.name[:2]}.html")
for o in map(pathlib.Path, args[1:]):
    shutil.copyfile(o, APPS / f"{o.name[:2]}.html")

ids = [f"{i:02d}" for i in range(1, 11)]
blocks = []
for app_id in ids:
    f = APPS / f"{app_id}.html"
    b64 = base64.b64encode(f.read_bytes()).decode("ascii")
    blocks.append(f'<script type="application/octet-stream" id="app-{app_id}">{b64}</script>')
    print(app_id, f.stat().st_size)

tpl = (HERE / "shell_template.html").read_text(encoding="utf-8")
OUT.write_text(tpl.replace("/*__APPS__*/", "\n".join(blocks)), encoding="utf-8")
print("->", OUT, OUT.stat().st_size)
