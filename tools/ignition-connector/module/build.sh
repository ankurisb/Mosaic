#!/bin/bash
# Build + sign both module variants in Docker (no local JDK/Gradle needed).
# usage: build.sh <module-dir> <sign-dir> <gradle-home> <out-dir>
# sign-dir holds keystore.jks + chain.p7b; gradle-home/gradle.properties holds the ignition.signing.* keys (600).
set -e
M=$(cd "$1" && pwd); S=$(cd "$2" && pwd); G=$(cd "$3" && pwd); O=$(mkdir -p "$4" && cd "$4" && pwd)
for V in 8.3.11 8.1.57; do
  docker run --rm -u "$(id -u):$(id -g)" -v "$M":/m -v "$S":/sign:ro -v "$G":/gh -e GRADLE_USER_HOME=/gh -w /m \
    gradle:8.10-jdk17 gradle -q --no-daemon clean signModule -PsdkVersion=$V
  cp "$M"/build/Mosaic-Connector-${V%.*}.modl "$O"/
done
ls -la "$O"
