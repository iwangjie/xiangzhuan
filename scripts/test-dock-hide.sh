#!/bin/sh
# Exercise the packaged helper in a small host without starting a rest window.
set -eu

APP="${1:-.nsh/out/香篆.app}"
PLIST="$APP/Contents/Info.plist"
LIB=$(/usr/libexec/PlistBuddy -c 'Print :LSEnvironment:DYLD_INSERT_LIBRARIES' "$PLIST")
test "$LIB" = '@executable_path/../Resources/dock_hide.dylib'

PROBE=$(mktemp -d "${TMPDIR:-.nsh}/dock-hide-test.XXXXXX")
trap 'rm -rf "$PROBE"' EXIT
mkdir "$PROBE/MacOS" "$PROBE/Resources"
cp "$APP/Contents/Resources/dock_hide.dylib" "$PROBE/Resources/"
clang -x c -o "$PROBE/MacOS/probe" - <<'C'
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (getenv("DYLD_INSERT_LIBRARIES")) {
        fputs("dock_hide.dylib left DYLD_INSERT_LIBRARIES in the updater environment\n", stderr);
        return 1;
    }
    // Use the same strict signature check as the macOS updater.
    execl("/usr/bin/codesign", "codesign", "--verify", "--deep", "--strict", argv[1], NULL);
    perror("codesign");
    return 1;
}
C
DYLD_INSERT_LIBRARIES="$LIB" "$PROBE/MacOS/probe" "$APP"
