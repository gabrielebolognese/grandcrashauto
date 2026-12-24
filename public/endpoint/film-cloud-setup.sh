#!/usr/bin/env bash
# GRAND CRASH AUTO · film on a cloud GPU: one-command setup.
# For Kaggle (T4) and Google Colab (T4 / L4): Ubuntu, an NVIDIA GPU, no display. Run it once per machine / session.
#
#   bash film-cloud-setup.sh           install what is missing, then check that WebGL draws on the GPU
#   bash film-cloud-setup.sh --cft     Chrome for Testing (unpacked, no apt package) instead of Google Chrome's .deb
#   bash film-cloud-setup.sh --check   install nothing: report what is there and run the GPU check
#
# Installs only what is missing: Google Chrome, ffmpeg with libx264, fonts, Node 22 (the recorder needs 22+), the
# Vulkan loader, and the two small files that tell the Vulkan and EGL loaders where NVIDIA's driver is. Cloud
# containers mount the driver's libraries but not those files; without them Chrome draws in software.
# Writes the command "gca-film" = the recorder (film.mjs next to this script) with that Node, Chrome and ffmpeg.
# Safe to run again. Exit 0 = the browser draws on the GPU; anything else: send the whole output back.
# Guide: docs/FILMING.md §2l in the game repo · https://grandcrashauto.netlify.app/endpoint.md
set -u

MODE=install
CFT=0
for a in "$@"; do
  case "$a" in
    --check) MODE=check ;;
    --cft) CFT=1 ;;
    -h | --help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown option: $a (--cft, --check)" >&2; exit 2 ;;
  esac
done

WARNINGS=()
say() { printf '\n[setup] %s\n' "$*"; }
note() { printf '        %s\n' "$*"; }
warn() { printf '[setup] WARNING: %s\n' "$*" >&2; WARNINGS+=("$*"); }
die() { printf '[setup] FAILED: %s\n' "$*" >&2; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ "$(uname -s)" = Linux ] || die "this script is for Linux. Windows and macOS need no setup: node film.mjs --gpu-check"
ARCH="$(uname -m)"
[ "$ARCH" = x86_64 ] || warn "this is $ARCH: Google Chrome for Linux is x86_64 only (use a Chromium of your own with CHROME_PATH)"

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then SUDO="sudo"; else warn "not root and no sudo: system packages cannot be installed"; fi
fi
# what this script unpacks itself goes here
if [ -n "${GCA_FILM_HOME:-}" ]; then KIT="$GCA_FILM_HOME"; elif [ "$(id -u)" -eq 0 ]; then KIT=/opt/gca-film; else KIT="$HOME/.gca-film"; fi
[ "$MODE" = check ] || mkdir -p "$KIT/bin" || die "cannot create $KIT (set GCA_FILM_HOME to a folder you can write)"
APT_LOG=/tmp/gca-film-apt.log

export DEBIAN_FRONTEND=noninteractive
APT_UPDATED=0
apt_update() {
  [ "$APT_UPDATED" = 1 ] && return 0
  APT_UPDATED=1
  $SUDO apt-get update -qq >"$APT_LOG" 2>&1 || warn "apt-get update failed: no internet? (Kaggle: Settings, Internet on) See $APT_LOG"
}
has_pkg() { dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q "install ok installed"; }
# the first of the names this Ubuntu knows (24.04 renamed some: libasound2 is libasound2t64 there)
pk() {
  local p
  for p in "$1t64" "$1"; do
    if apt-cache show "$p" >/dev/null 2>&1; then echo "$p"; return 0; fi
  done
  echo "$1"
}
# installs the missing ones of its arguments; one by one when the batch fails, so one bad name does not block the rest
apt_install() {
  local need=() p
  for p in "$@"; do has_pkg "$p" || need+=("$p"); done
  [ ${#need[@]} -eq 0 ] && return 0
  if [ "$MODE" = check ]; then note "not installed: ${need[*]}"; return 1; fi
  if ! command -v apt-get >/dev/null 2>&1; then warn "no apt-get here: install by hand: ${need[*]}"; return 1; fi
  apt_update
  note "apt-get install ${need[*]}"
  if ! $SUDO apt-get install -y -qq --no-install-recommends "${need[@]}" >>"$APT_LOG" 2>&1; then
    for p in "${need[@]}"; do
      $SUDO apt-get install -y -qq --no-install-recommends "$p" >>"$APT_LOG" 2>&1 || warn "could not install $p (see $APT_LOG)"
    done
  fi
}

# ── 1. the graphics card ──
say "1/7 graphics card"
DRIVER=""
GPUS=""
if command -v nvidia-smi >/dev/null 2>&1; then
  GPUS="$(nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader 2>/dev/null || true)"
fi
if [ -n "$GPUS" ]; then
  printf '%s\n' "$GPUS" | sed 's/^/        /'
  DRIVER="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -1 | tr -d ' ')"
else
  warn "nvidia-smi shows no NVIDIA GPU. Kaggle: Settings, Accelerator, GPU T4 x2. Colab: Runtime, Change runtime type, T4 GPU. Without one the browser draws in software and the recorder refuses to film."
fi

# ── 2. system packages ──
say "2/7 system packages: tools, fonts, the Vulkan and EGL loaders, ffmpeg"
# fonts: the game paints signs, plates and instruments with system-ui / sans-serif / serif / monospace / Arial / Georgia;
# without any font installed that text comes out as empty boxes
apt_install ca-certificates curl unzip xz-utils fontconfig libvulkan1 vulkan-tools libegl1 libgles2 libgl1 libglvnd0 \
  fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-color-emoji
has_x264() { "$1" -hide_banner -encoders 2>/dev/null | grep -q libx264; }
FFMPEG=""
for c in "$(command -v ffmpeg 2>/dev/null || true)" /usr/bin/ffmpeg; do
  if [ -n "$c" ] && [ -x "$c" ] && has_x264 "$c"; then FFMPEG="$c"; break; fi
done
if [ -z "$FFMPEG" ]; then
  # (a conda ffmpeg without libx264 may be first on PATH: the apt one goes to /usr/bin and the recorder is pointed at it)
  apt_install ffmpeg
  if [ -x /usr/bin/ffmpeg ] && has_x264 /usr/bin/ffmpeg; then FFMPEG=/usr/bin/ffmpeg; fi
fi
if [ -n "$FFMPEG" ]; then
  note "ffmpeg: $FFMPEG ($("$FFMPEG" -version 2>/dev/null | head -1 | cut -d' ' -f1-3))"
else
  warn "no ffmpeg with libx264: the MP4 cannot be written (a --dry rehearsal still works)"
fi

# ── 3. Chrome ──
say "3/7 Chrome"
CHROME=""
find_chrome() {
  local c
  # --cft asked: the unpacked one first
  for c in "${CHROME_PATH:-}" $([ "$CFT" = 1 ] && echo "$KIT/chrome-linux64/chrome") /usr/bin/google-chrome-stable /usr/bin/google-chrome /opt/google/chrome/chrome "$KIT/chrome-linux64/chrome"; do
    if [ -n "$c" ] && [ -x "$c" ]; then CHROME="$c"; return 0; fi
  done
  return 1
}
install_deb() {
  curl -fsSL -o /tmp/gca-film-chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb || return 1
  apt_update
  # (apt resolves the .deb's own dependencies: its libraries, fonts-liberation, libvulkan1)
  $SUDO apt-get install -y -qq /tmp/gca-film-chrome.deb >>"$APT_LOG" 2>&1 || return 1
  rm -f /tmp/gca-film-chrome.deb
}
install_cft() {
  local url
  url="$(curl -fsSL https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json | grep -o 'https://[^"]*/linux64/chrome-linux64\.zip' | head -1)"
  [ -n "$url" ] || return 1
  note "$url"
  curl -fsSL -o /tmp/gca-film-cft.zip "$url" || return 1
  rm -rf "$KIT/chrome-linux64"
  (cd "$KIT" && { unzip -q /tmp/gca-film-cft.zip 2>/dev/null || python3 -m zipfile -e /tmp/gca-film-cft.zip .; }) || return 1
  rm -f /tmp/gca-film-cft.zip
  chmod +x "$KIT"/chrome-linux64/chrome* 2>/dev/null
  # what the .deb would have pulled in
  apt_install libnss3 libnspr4 "$(pk libatk1.0-0)" "$(pk libatk-bridge2.0-0)" "$(pk libcups2)" libdrm2 libxkbcommon0 libxcomposite1 \
    libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 "$(pk libasound2)" libx11-6 libxcb1 libxext6 libdbus-1-3 \
    "$(pk libglib2.0-0)" libexpat1 libudev1
  [ -x "$KIT/chrome-linux64/chrome" ]
}
if [ "$CFT" = 1 ] && [ ! -x "$KIT/chrome-linux64/chrome" ] && [ "$MODE" = install ]; then
  note "installing Chrome for Testing into $KIT/chrome-linux64"
  install_cft || warn "Chrome for Testing did not install"
fi
if ! find_chrome && [ "$MODE" = install ]; then
  note "installing google-chrome-stable (the .deb from dl.google.com)"
  if ! install_deb; then
    warn "the Chrome .deb did not install (see $APT_LOG): trying Chrome for Testing"
    install_cft || warn "Chrome for Testing did not install either"
  fi
  find_chrome || true
fi
if [ -n "$CHROME" ]; then
  note "$CHROME · $("$CHROME" --version 2>/dev/null || echo 'version unknown')"
else
  warn "no Chrome: set CHROME_PATH to a Chrome / Chromium 120+ binary"
fi

# ── 4. Node 22+ ──
say "4/7 Node 22 or newer"
node_ok() { [ -x "$1" ] && "$1" -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)' 2>/dev/null; }
NODE=""
for c in "$(command -v node 2>/dev/null || true)" "$KIT/node/bin/node"; do
  if [ -n "$c" ] && node_ok "$c"; then NODE="$c"; break; fi
done
if [ -z "$NODE" ] && [ "$MODE" = install ]; then
  case "$ARCH" in x86_64) NA=x64 ;; aarch64) NA=arm64 ;; *) NA="" ;; esac
  TAR="$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o "node-v[0-9.]*-linux-$NA\.tar\.xz" | head -1)"
  if [ -n "$NA" ] && [ -n "$TAR" ]; then
    note "this machine's node is older ($(node -v 2>/dev/null || echo none)): unpacking $TAR into $KIT/node (the system's node stays as it is)"
    if curl -fsSL -o /tmp/gca-film-node.tar.xz "https://nodejs.org/dist/latest-v22.x/$TAR"; then
      rm -rf "$KIT/node"
      mkdir -p "$KIT/node"
      tar -xJf /tmp/gca-film-node.tar.xz -C "$KIT/node" --strip-components=1 && rm -f /tmp/gca-film-node.tar.xz
      if node_ok "$KIT/node/bin/node"; then NODE="$KIT/node/bin/node"; fi
    fi
  fi
fi
if [ -n "$NODE" ]; then note "$NODE · $("$NODE" -v)"; else warn "no Node 22+ (the recorder uses its built-in WebSocket): install one and run this script again"; fi

# ── 5. NVIDIA's driver for Vulkan and EGL ──
say "5/7 NVIDIA driver files for Vulkan and EGL"
# where a driver library is: the loader's cache, then the folders cloud containers mount the driver in
findlib() {
  local n="$1" d f p
  p="$(ldconfig -p 2>/dev/null | awk -v n="$n" '$1 == n && /x86-64/ { print $NF; exit }')"
  if [ -n "$p" ] && [ -e "$p" ]; then echo "$p"; return 0; fi
  local IFS=':'
  for d in ${LD_LIBRARY_PATH:-} /usr/lib64-nvidia /usr/local/nvidia/lib64 /usr/local/nvidia/lib /usr/lib/x86_64-linux-gnu /usr/lib64 /usr/lib/nvidia "$KIT/nvidia-gl"; do
    [ -n "$d" ] || continue
    for f in "$d/$n" "$d/$n".*; do
      if [ -e "$f" ]; then echo "$f"; return 0; fi
    done
  done
  return 1
}
# the first loader file in these folders that names NVIDIA
has_json() { grep -ls -i nvidia "$@" 2>/dev/null | head -1; }
write_json() {
  if [ "$MODE" = check ]; then note "missing: $1 (the setup would write it)"; return 0; fi
  if $SUDO mkdir -p "$(dirname "$1")" && printf '%s\n' "$2" | $SUDO tee "$1" >/dev/null; then note "wrote $1"; else warn "could not write $1"; fi
}
# last resort: the libraries themselves are not in the container. Take them out of NVIDIA's own driver package of
# exactly the mounted version (another version cannot talk to the kernel module). Nothing is installed system-wide.
unpack_driver_libs() {
  local major="${DRIVER%%.*}" cand n u run=/tmp/gca-film-nvidia.run out=/tmp/gca-film-nvidia
  if [ "$MODE" = check ]; then note "the setup would fetch the NVIDIA $DRIVER Vulkan / EGL libraries"; return 1; fi
  apt_update
  cand="$(apt-cache policy "libnvidia-gl-$major" 2>/dev/null | awk '/Candidate:/ { print $2 }')"
  case "$cand" in
    "$DRIVER"-*)
      note "apt-get install libnvidia-gl-$major ($cand)"
      $SUDO apt-get install -y -qq --no-install-recommends "libnvidia-gl-$major" >>"$APT_LOG" 2>&1 && return 0
      ;;
  esac
  note "fetching NVIDIA's $DRIVER driver package for its Vulkan / EGL libraries (about 350 MB; only those files are kept, in $KIT/nvidia-gl)"
  for u in "https://us.download.nvidia.com/tesla/$DRIVER/NVIDIA-Linux-x86_64-$DRIVER.run" "https://download.nvidia.com/XFree86/Linux-x86_64/$DRIVER/NVIDIA-Linux-x86_64-$DRIVER.run"; do
    if curl -fsSL -o "$run" "$u"; then break; fi
    rm -f "$run"
  done
  [ -s "$run" ] || return 1
  rm -rf "$out"
  sh "$run" --extract-only --target "$out" >/dev/null 2>&1 || return 1
  mkdir -p "$KIT/nvidia-gl"
  for n in libEGL_nvidia libGLX_nvidia libGLESv2_nvidia libGLESv1_CM_nvidia libnvidia-eglcore libnvidia-glcore libnvidia-glsi libnvidia-glvkspirv libnvidia-tls libnvidia-gpucomp; do
    cp -f "$out"/$n.so.* "$KIT/nvidia-gl/" 2>/dev/null
  done
  rm -rf "$out" "$run"
  ldconfig -n "$KIT/nvidia-gl" 2>/dev/null # makes the .so.0 names
  if echo "$KIT/nvidia-gl" | $SUDO tee /etc/ld.so.conf.d/gca-film-nvidia.conf >/dev/null 2>&1; then $SUDO ldconfig 2>/dev/null; fi
  [ -e "$KIT/nvidia-gl/libEGL_nvidia.so.0" ] || [ -e "$KIT/nvidia-gl/libGLX_nvidia.so.0" ]
}
if [ -n "$DRIVER" ]; then
  EGL_LIB="$(findlib libEGL_nvidia.so.0 || true)"
  GLX_LIB="$(findlib libGLX_nvidia.so.0 || true)"
  if [ -z "$EGL_LIB" ] && [ -z "$GLX_LIB" ]; then
    note "the container has the NVIDIA driver $DRIVER but not its Vulkan / EGL libraries (libEGL_nvidia, libGLX_nvidia)"
    unpack_driver_libs || warn "could not get the NVIDIA $DRIVER Vulkan / EGL libraries: Chrome will draw in software"
    EGL_LIB="$(findlib libEGL_nvidia.so.0 || true)"
    GLX_LIB="$(findlib libGLX_nvidia.so.0 || true)"
  fi
  note "libEGL_nvidia: ${EGL_LIB:-not found} · libGLX_nvidia: ${GLX_LIB:-not found}"
  if [ -n "$EGL_LIB" ]; then
    J="$(has_json /usr/share/glvnd/egl_vendor.d/*.json /etc/glvnd/egl_vendor.d/*.json)"
    if [ -n "$J" ]; then
      note "EGL knows the driver: $J"
    else
      write_json /usr/share/glvnd/egl_vendor.d/10_nvidia.json "{ \"file_format_version\": \"1.0.0\", \"ICD\": { \"library_path\": \"$EGL_LIB\" } }"
    fi
  fi
  VK_LIB="${GLX_LIB:-$EGL_LIB}"
  if [ -n "$VK_LIB" ]; then
    J="$(has_json /usr/share/vulkan/icd.d/*.json /etc/vulkan/icd.d/*.json /usr/local/share/vulkan/icd.d/*.json)"
    if [ -n "$J" ]; then
      note "Vulkan knows the driver: $J"
    else
      if [ "${DRIVER%%.*}" -ge 510 ] 2>/dev/null; then VK_API=1.3.0; else VK_API=1.2.0; fi
      write_json /usr/share/vulkan/icd.d/nvidia_icd.json "{ \"file_format_version\": \"1.0.0\", \"ICD\": { \"library_path\": \"$VK_LIB\", \"api_version\": \"$VK_API\" } }"
    fi
  fi
  if command -v vulkaninfo >/dev/null 2>&1; then
    VK="$(vulkaninfo --summary 2>&1 | grep -E 'deviceName|deviceType|driverInfo' | sed 's/^ */        vulkan: /')"
    if [ -n "$VK" ]; then printf '%s\n' "$VK"; else note "vulkaninfo lists no device: $(vulkaninfo --summary 2>&1 | grep -i -m1 -E 'error|fail|cannot' || echo 'no message')"; fi
  fi
else
  note "skipped: no NVIDIA driver on this machine"
fi

# ── 6. the command ──
say "6/7 the command gca-film"
FILM="$HERE/film.mjs"
if [ ! -f "$FILM" ]; then
  FILM="$KIT/film.mjs"
  if [ "$MODE" = install ]; then
    note "no film.mjs next to this script: fetching the recorder from the game's site"
    curl -fsSL -o "$FILM" https://grandcrashauto.netlify.app/endpoint/film.mjs || warn "could not fetch film.mjs"
  fi
fi
CMD=""
if [ "$MODE" = install ] && [ -n "$NODE" ] && [ -f "$FILM" ]; then
  CMD="$KIT/bin/gca-film"
  cat >"$CMD" <<EOF
#!/bin/sh
# written by film-cloud-setup.sh: the recorder with the Node, Chrome and ffmpeg found on this machine
export CHROME_PATH="\${CHROME_PATH:-$CHROME}"
export FFMPEG_PATH="\${FFMPEG_PATH:-${FFMPEG:-ffmpeg}}"
[ -d "$KIT/nvidia-gl" ] && export LD_LIBRARY_PATH="$KIT/nvidia-gl\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"
exec "$NODE" "$FILM" "\$@"
EOF
  chmod +x "$CMD"
  if $SUDO ln -sf "$CMD" /usr/local/bin/gca-film 2>/dev/null; then CMD=gca-film; fi
  note "$CMD = $NODE $FILM"
fi

# ── 7. the check ──
say "7/7 does the browser draw on the GPU?"
[ -n "$NODE" ] || die "no Node 22+: the check cannot run"
[ -f "$FILM" ] || die "no film.mjs: the check cannot run"
[ -n "$CHROME" ] || die "no Chrome: the check cannot run"
[ -d "$KIT/nvidia-gl" ] && export LD_LIBRARY_PATH="$KIT/nvidia-gl${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
CHROME_PATH="$CHROME" FFMPEG_PATH="${FFMPEG:-ffmpeg}" "$NODE" "$FILM" --gpu-check
RC=$?

echo
if [ ${#WARNINGS[@]} -gt 0 ]; then
  echo "[setup] warnings:"
  for w in "${WARNINGS[@]}"; do echo "  - $w"; done
fi
if [ "$RC" -eq 0 ]; then
  GAME="$(dirname "$HERE")"
  [ -f "$GAME/index.html" ] || GAME="<the kit folder or gca-film-kit.zip>"
  echo "[setup] READY: the browser draws on the GPU. Film with:"
  echo "  ${CMD:-$NODE $FILM} --serve $GAME --vertical --fps 30 --fast-preroll --strict --seed 7 --no-open --out-dir takes --batch s1.scene s2.scene"
else
  echo "[setup] NOT READY: no mode of the browser draws on the GPU. Send this whole output back to the game's builder."
fi
exit "$RC"
