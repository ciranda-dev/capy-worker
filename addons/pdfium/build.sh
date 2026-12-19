#!/bin/sh
# Builds workers/pdfium/capy-pdfium.wasm.js, the PDF reader the worker presents PDFs with (11.18,
# 1.0.21): PDFium compiled to WebAssembly (wasm32-wasip1) as a Bare addon that bare-wasm-abi
# loads, so a memory bug a hostile PDF finds stays in the addon's own linear memory.
#
#   sh build.sh            the sources deps.txt pins, then the build (about 1,100 files)
#   sh build.sh --regen    GN describes //:pdfium again first (after deps.txt moves to a newer
#                          PDFium): pdfium-libs.cmake is written again from that description
#
# Needs git, node and npm (the toolchain is this folder's devDependencies: LLVM through bare-make's
# llvm-runtime, the WASI sysroot through wasi-sysroot), python3 for --regen, and about 1 GB of disk
# for the sources (PDFIUM_SRC, .src here by default). Online for the first run only.
set -e

here=$(cd "$(dirname "$0")" && pwd)
src=${PDFIUM_SRC:-$here/.src}
out="$here/../../workers/pdfium/capy-pdfium.wasm.js"

regen=0
[ "$1" = "--regen" ] && regen=1

# A shallow checkout of one repository at one commit
checkout() {
  dir=$1
  url=$2
  rev=$3
  mkdir -p "$dir"
  if [ "$(git -C "$dir" rev-parse HEAD 2>/dev/null)" = "$rev" ]; then return; fi
  [ -d "$dir/.git" ] || git -C "$dir" init -q
  git -C "$dir" fetch -q --depth 1 "$url" "$rev"
  git -C "$dir" checkout -q FETCH_HEAD
}

grep -v '^#' "$here/deps.txt" | while read -r kind path url rev; do
  [ -n "$kind" ] || continue
  [ "$kind" = gn ] && [ "$regen" = 0 ] && continue
  if [ "$path" = pdfium ]; then checkout "$src" "$url" "$rev"; else checkout "$src/$path" "$url" "$rev"; fi
done

if [ "$regen" = 1 ]; then
  # GN, the version PDFium's DEPS pins, from Chrome's package index; then a description of the
  # library for a Linux CPU with no SIMD paths, without V8, XFA, Skia or PartitionAlloc
  gn_version=$(sed -n "s/.*'gn_version': 'git_revision:\([0-9a-f]*\)'.*/\1/p" "$src/DEPS")
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) gn_platform=mac-arm64 ;;
    Darwin-*) gn_platform=mac-amd64 ;;
    Linux-aarch64) gn_platform=linux-arm64 ;;
    *) gn_platform=linux-amd64 ;;
  esac
  mkdir -p "$src/.gn-tool"
  curl -sSL -o "$src/.gn-tool/gn.zip" "https://chrome-infra-packages.appspot.com/dl/gn/gn/$gn_platform/+/git_revision:$gn_version"
  (cd "$src/.gn-tool" && unzip -o -q gn.zip)
  printf '%s\n' 'android_ndk_version = "2@30.0.15729638"' 'build_with_chromium = false' \
    'checkout_android = false' 'checkout_libpng = true' 'checkout_skia = false' \
    > "$src/build/config/gclient_args.gni"
  (cd "$src" && .gn-tool/gn gen out/wasm --root-pattern=//:pdfium --script-executable=python3 --ide=json \
    --args='target_os="linux" target_cpu="riscv64" is_debug=false is_component_build=false pdf_is_complete_lib=true pdf_enable_v8=false pdf_enable_xfa=false pdf_use_skia=false pdf_use_partition_alloc=false use_custom_libcxx=false clang_use_chrome_plugins=false treat_warnings_as_errors=false use_sysroot=false use_glib=false dcheck_always_on=false clang_base_path="/usr" use_clang_modules=false use_system_xcode=true')
  python3 -I "$here/gen-cmake.py" "$src/out/wasm/project.json" "$here/pdfium-libs.cmake" "$here/exclude.txt"
fi

cd "$here"
npm ci --no-audit --no-fund
npx bare-make generate --build build --platform wasi --arch wasm32 -D "PDFIUM_ROOT=$src"
npx bare-make build --build build
# The bytes as a base64 module (workers/pdf.js says why), with their size and SHA-256 on top
node -e '
const fs = require("fs")
const bytes = fs.readFileSync(process.argv[1])
const sha = require("crypto").createHash("sha256").update(bytes).digest("hex")
fs.writeFileSync(process.argv[2],
  "// PDFium compiled to WebAssembly (addons/pdfium; build.sh writes this file): the module\x27s bytes in\n" +
  "// base64, so a text bundle carries them intact (the phone\x27s bare-pack .bundle.js is a UTF-8 string,\n" +
  "// which would mangle raw bytes). " + bytes.length + " bytes, SHA-256 " + sha + "\n" +
  "module.exports = \x27" + bytes.toString("base64") + "\x27\n")
console.log(process.argv[2], bytes.length, "bytes, SHA-256", sha)
' build/capy-pdfium@0.wasm "$out"
