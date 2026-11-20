#!/usr/bin/env bash
# 构建 Windows 桌面版并打出 NSIS 安装包。
#
#   cd desktop && ./scripts/build-installer.sh
#
# 产物：
#   desktop/aidbagent.exe                       控制台版（-headless 可用，开发/测试用）
#   desktop/build/windows/aidbagent-desktop.exe  窗口版（打包进安装包）
#   desktop/dist/AI-DB-Agent-<版本>-setup.exe    安装包
set -euo pipefail
cd "$(dirname "$0")/.."
export GOWORK=off   # 上一层目录有 go.work，未包含本模块

VERSION="$(sed -n 's/^!define APP_VERSION *"\(.*\)"$/\1/p' build/windows/nsis/installer.nsi)"
echo "==> 版本: ${VERSION}"

# makensis：优先 PATH，其次项目内的便携版（见 README）
MAKENSIS="${MAKENSIS:-}"
if [ -z "$MAKENSIS" ]; then
	if command -v makensis >/dev/null 2>&1; then
		MAKENSIS="$(command -v makensis)"
	elif [ -x .tools/nsis-3.11/makensis.exe ]; then
		MAKENSIS="$PWD/.tools/nsis-3.11/makensis.exe"
	else
		echo "找不到 makensis。请安装 NSIS 3.x 并加入 PATH，或解压便携版到 desktop/.tools/nsis-3.11/" >&2
		exit 1
	fi
fi

echo "==> 生成 Windows 资源（图标 / 清单 / 版本信息）"
if [ ! -f build/windows/icon.ico ]; then
	wails3 generate icons -input build/appicon.png -windowsfilename build/windows/icon.ico
fi
wails3 generate syso -arch amd64 -icon build/windows/icon.ico \
	-manifest build/windows/wails.exe.manifest -info build/windows/info.json \
	-out aidbagent.syso

echo "==> 编译"
go build -o aidbagent.exe .
go build -ldflags "-s -w -H windowsgui" -o build/windows/aidbagent-desktop.exe .

# 可选：UPX 压缩窗口版 exe。
# 本机环境的 makensis 存在 32MiB 文件映射上限（payload 超过 ~16.7MB 即报 #12345），
# 未压缩的窗口版 exe（~17.8MB）无法打包；UPX 后 ~5.7MB 可以正常出包。
if [ "${UPX_PACK:-0}" = "1" ]; then
	UPX_BIN="${UPX_BIN:-}"
	if [ -z "$UPX_BIN" ]; then
		if command -v upx >/dev/null 2>&1; then
			UPX_BIN="$(command -v upx)"
		else
			UPX_BIN="$(ls -d .tools/upx-*/upx.exe 2>/dev/null | head -1)"
		fi
	fi
	[ -n "$UPX_BIN" ] || { echo "UPX_PACK=1 但找不到 upx（装 UPX 4.x 并加入 PATH，或解压到 .tools/upx-*）" >&2; exit 1; }
	echo "==> UPX 压缩窗口版 exe: $UPX_BIN"
	"$UPX_BIN" --best --lzma -o build/windows/aidbagent-desktop.upx.exe build/windows/aidbagent-desktop.exe
	mv build/windows/aidbagent-desktop.upx.exe build/windows/aidbagent-desktop.exe
fi

echo "==> 准备打包目录 dist/windows"
rm -rf dist/windows
mkdir -p dist/windows/public
cp build/windows/aidbagent-desktop.exe dist/windows/
cp -r ../public/. dist/windows/public/

# 推理引擎（bin/llamaserver，约 95MB）默认不打进安装包：
# 压缩后超过 32MB，部分环境的 makensis 受 32MiB 映射上限限制会直接报 #12345。
NSI_FLAGS=()
if [ "${BUNDLE_ENGINE:-0}" = "1" ]; then
	mkdir -p dist/windows/bin
	cp -r ../bin/llamaserver dist/windows/bin/
	NSI_FLAGS+=("-DBUNDLE_ENGINE=1")
	echo "==> 已加入推理引擎 bin/llamaserver（安装包会较大）"
else
	echo "==> 未捆绑推理引擎；安装后用 BUNDLE_ENGINE=1 可生成完整安装包"
fi

echo "==> 调用 NSIS: $MAKENSIS"
"$MAKENSIS" -INPUTCHARSET UTF8 "${NSI_FLAGS[@]}" build/windows/nsis/installer.nsi

ls -la "dist/AI-DB-Agent-${VERSION}-setup.exe"
