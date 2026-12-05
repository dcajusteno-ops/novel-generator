#!/usr/bin/env python3
"""把一个 classes.dex 塞进 aapt2 产出的 APK，其余条目原样复制（保留存储/压缩方式）。"""
import sys
import zipfile

if len(sys.argv) != 4:
    print("usage: add-dex.py <base.apk> <classes.dex> <out.apk>", file=sys.stderr)
    raise SystemExit(2)

src, dex_path, out_path = sys.argv[1:4]

with open(dex_path, "rb") as fh:
    dex_bytes = fh.read()

with zipfile.ZipFile(src, "r") as zin, zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zout:
    for info in zin.infolist():
        data = zin.read(info.filename)
        entry = zipfile.ZipInfo(info.filename, date_time=info.date_time)
        entry.compress_type = info.compress_type
        entry.external_attr = info.external_attr
        entry.create_system = info.create_system
        zout.writestr(entry, data)
    zout.writestr("classes.dex", dex_bytes, compress_type=zipfile.ZIP_DEFLATED)

print("added classes.dex -> %s" % out_path)
