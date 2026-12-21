#!/bin/bash
# Build + sign both module variants in Docker (no local JDK/Gradle needed).
# usage: build.sh <module-dir> <sign-dir> <gradle-home> <out-dir>
# sign-dir holds keystore.jks + chain.p7b; gradle-home/gradle.properties holds the ignition.signing.* keys (600).
set -e
M=$(cd "$1" && pwd); S=$(cd "$2" && pwd); G=$(cd "$3" && pwd); O=$(mkdir -p "$4" && cd "$4" && pwd)
for V in 8.3.11 8.1.20; do   # 8.1 built on the 8.1.20 SDK (Java 11): runs on 8.1.20+ incl. Java 17 releases
  # mount the connector dir (module/ + webdev/): the module bundles ../webdev/*.py
  docker run --rm -u "$(id -u):$(id -g)" -v "$(dirname "$M")":/c -v "$S":/sign:ro -v "$G":/gh -e GRADLE_USER_HOME=/gh -w /c/$(basename "$M") \
    gradle:8.10-jdk17 sh -c "gradle -q --no-daemon clean -PsdkVersion=$V && gradle -q --no-daemon signModule -PsdkVersion=$V"
  # 'clean signModule' in ONE run can delete the copied Python after copyPy ran -> a module with no endpoints.
  F="$M"/build/Mosaic-Connector-${V%.*}.modl
  python3 - "$F" <<'PY'
import io, sys, zipfile
z = zipfile.ZipFile(sys.argv[1]); j = zipfile.ZipFile(io.BytesIO(z.read('gateway.jar')))
names = set(j.namelist()); need = ['ai/ugx/mosaic/connector/py/%s.py' % n for n in ('tags', 'read', 'hist', 'alarms', '_auth')]
miss = [n for n in need if n not in names]
if miss or 'signatures.properties' not in z.namelist(): sys.exit('bad module %s: missing %s' % (sys.argv[1], miss or 'signature'))
import ast, re
for n in need: ast.parse(re.sub(r'(\d)L\b', r'\1', j.read(n).decode()), n)   # syntax check every endpoint
PY
  cp "$F" "$O"/
done
ls -la "$O"
