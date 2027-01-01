# Workbench environment

The commands that let a fresh workbench session run every test. They are part of the workbench project, not read from this file: when they change there, change them here too. They work on branches from before this code as well.

It needs no root. Debian's packages go into the shared toolchains, so only the first session downloads them.

## Setup

```sh
set -e
if [ -f package-lock.json ]; then npm ci; fi

# What real Obsidian and Playwright's WebKit need. There is no root here, so Debian's packages are unpacked
# into the shared toolchains instead of installed. apt checks their signatures and checksums.
libs="$WORKBENCH_TOOLCHAINS/reader-libs-1"
if [ ! -f "$libs/done" ]; then
  work=$(mktemp -d)
  mkdir -p "$work/lists/partial" "$work/cache/archives/partial" "$work/debs" "$work/root"
  apt="-o Dir::State::Lists=$work/lists -o Dir::Cache=$work/cache -o Debug::NoLocking=1"
  apt-get $apt update -qq
  apt-get $apt install --simulate --no-install-recommends \
    libgtk-3-0 libgtk-4-1 libsoup-3.0-0 libenchant-2-2 libgstreamer-gl1.0-0 libgstreamer-plugins-bad1.0-0 \
    gstreamer1.0-plugins-base libharfbuzz-icu0 libhyphen0 libmanette-0.2-0 libsecret-1-0 libwoff1 libxslt1.1 \
    libatomic1 libevent-2.1-7 libavif15 libgles2 libegl1 libevdev2 libnotify4 libopus0 libwebpdemux2 libwebpmux3 \
    libjpeg62-turbo liblcms2-2 | awk '/^Inst/ { print $2 }' > "$work/names"
  (cd "$work/debs" && apt-get $apt download -qq $(cat "$work/names"))
  for deb in "$work"/debs/*.deb; do dpkg-deb -x "$deb" "$work/root"; done
  touch "$work/root/done"
  # Moved into place at once, as another session may be doing the same.
  cp -a "$work/root" "$libs.$$"
  mv -T "$libs.$$" "$libs" 2>/dev/null || rm -rf "$libs.$$"
  rm -rf "$work"
fi

# Runs a command with those libraries, and with a screen for Obsidian.
mkdir -p "$WORKBENCH_TOOLCHAINS/bin"
cat > "$WORKBENCH_TOOLCHAINS/bin/with-test-libs.$$" <<EOF
#!/bin/sh
export LD_LIBRARY_PATH="$libs/usr/lib/x86_64-linux-gnu:$libs/lib/x86_64-linux-gnu"
export __EGL_VENDOR_LIBRARY_DIRS="$libs/usr/share/glvnd/egl_vendor.d"
export PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1
export OBSIDIAN_CACHE="$WORKBENCH_TOOLCHAINS/obsidian"
exec xvfb-run --auto-servernum "\$@"
EOF
chmod +x "$WORKBENCH_TOOLCHAINS/bin/with-test-libs.$$"
mv "$WORKBENCH_TOOLCHAINS/bin/with-test-libs.$$" "$WORKBENCH_TOOLCHAINS/bin/with-test-libs"

if [ -f test/obsidian/download.ts ]; then OBSIDIAN_CACHE="$WORKBENCH_TOOLCHAINS/obsidian" node test/obsidian/download.ts; fi
if [ -f vitest.engines.config.ts ]; then
  PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1 npx playwright install chromium webkit
  # WebKit's own start script replaces LD_LIBRARY_PATH with its folders, so the libraries are linked into one.
  for webkit in "$PLAYWRIGHT_BROWSERS_PATH"/webkit-*/minibrowser-wpe/sys/lib; do
    find "$libs/usr/lib/x86_64-linux-gnu" "$libs/lib/x86_64-linux-gnu" -maxdepth 1 -name '*.so*' -exec ln -sfn -t "$webkit" {} +
  done
fi
```

## Test

Runs after every turn, in under 10 seconds.

```sh
if [ -f package.json ]; then npm test; fi
```

## Test before merge

Runs once per delivery. In three warm runs, the median time was about 12½ minutes, down from just over 15 minutes in sequence.

Obsidian and the engines each get a virtual screen. One engine worker runs both Chromium and WebKit. Two workers alongside Obsidian exhausted the workbench's 2 GiB memory limit. Wait for both suites, print their logs separately and fail if either failed.

```sh
set -e
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT

run_suite() {
  suite=$1
  shift
  if [ -f "vitest.$suite.config.ts" ]; then
    with-test-libs npm run "test:$suite" "$@" > "$logs/$suite" 2>&1
  fi
}

run_suite obsidian &
obsidian=$!
run_suite engines -- --maxWorkers=1 &
engines=$!

status=0
wait "$obsidian" || status=$?
wait "$engines" || status=$?
for suite in obsidian engines; do
  if [ -f "$logs/$suite" ]; then
    echo "=== $suite ==="
    cat "$logs/$suite"
  fi
done
exit "$status"
```

No start command, ports, services or variables are needed.

## By hand

```sh
with-test-libs npm run test:obsidian
with-test-libs npm run test:engines
with-test-libs npx vitest run --config vitest.engines.config.ts test/engines/ui.engine.ts -t webkit
```

`with-test-libs` is made by the setup. It points to the unpacked libraries and to the shared Obsidian download, and starts a virtual screen. If `test/obsidian/version.ts` or Playwright's version changes, run the setup again.
