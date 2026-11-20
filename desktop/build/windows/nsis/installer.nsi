; AI 数据库管家 —— NSIS 安装包
;
; 输入目录（由 scripts/build-installer.sh 准备）：
;   dist\windows\aidbagent-desktop.exe
;   dist\windows\public\...
;   dist\windows\bin\llamaserver        （仅 BUNDLE_ENGINE 时）
;
; 是否捆绑 llama.cpp 推理引擎用 -DBUNDLE_ENGINE=1 控制：
;   引擎目录约 95MB，压缩后 >32MB；部分环境（含本机）的 makensis 在输出超过
;   32 MiB 时会报 "Internal compiler error #12345: error creating mmap"，此时只能
;   生成不含引擎的安装包，安装后自行把 bin/llamaserver 与 models/*.gguf 放进去。
; 安装后目录结构与源码一致（exe 同级有 public/、bin/llamaserver/、models/），
; main.go 的 resolveRoot 因此能直接用 exe 所在目录定根。
;
; 编译：makensis build\windows\nsis\installer.nsi

Unicode true
ManifestDPIAware true

!define APP_NAME      "AI 数据库管家"
!define APP_ID        "AIDBAgent"
!define APP_EXE       "aidbagent-desktop.exe"
!define APP_VERSION   "0.1.0"
!define APP_PUBLISHER "ai-db-agent"
; 相对 .nsi 所在目录（build\windows\nsis）解析
!define STAGE_DIR     "..\..\..\dist\windows"
!define OUT_FILE      "..\..\..\dist\AI-DB-Agent-${APP_VERSION}-setup.exe"
!define UNINST_KEY    "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"

Name "${APP_NAME}"
OutFile "${OUT_FILE}"
; 按用户安装（$LOCALAPPDATA），不触发 UAC
InstallDir "$LOCALAPPDATA\Programs\${APP_ID}"
InstallDirRegKey HKCU "Software\${APP_ID}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "${APP_VERSION}.0"
VIFileVersion    "${APP_VERSION}.0"
VIAddVersionKey "ProductName"     "${APP_NAME}"
VIAddVersionKey "FileDescription" "${APP_NAME} 安装程序"
VIAddVersionKey "ProductVersion"  "${APP_VERSION}"
VIAddVersionKey "FileVersion"     "${APP_VERSION}"
VIAddVersionKey "CompanyName"     "${APP_PUBLISHER}"
VIAddVersionKey "LegalCopyright"  "© 2026 ${APP_PUBLISHER}"

!include "MUI2.nsh"
!include "x64.nsh"
!include "WinVer.nsh"

!define MUI_ICON "..\icon.ico"
!define MUI_UNICON "..\icon.ico"
!define MUI_ABORTWARNING

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
    ${IfNot} ${AtLeastWin10}
        MessageBox MB_ICONSTOP "本程序需要 Windows 10 或更高版本。"
        Quit
    ${EndIf}
    ${IfNot} ${RunningX64}
        MessageBox MB_ICONSTOP "本程序仅支持 64 位 Windows。"
        Quit
    ${EndIf}
FunctionEnd

; Wails 窗口依赖 WebView2 运行时：已装则跳过，未装则用官方 bootstrapper 静默安装
!macro EnsureWebView2
    SetRegView 64
    ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
    ${If} $0 == ""
        ReadRegStr $0 HKCU "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
    ${EndIf}
    ${If} $0 == ""
        DetailPrint "未检测到 WebView2 运行时，正在静默安装…"
        InitPluginsDir
        SetOutPath "$PLUGINSDIR"
        File "MicrosoftEdgeWebview2Setup.exe"
        ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install'
        SetOutPath "$INSTDIR"
    ${Else}
        DetailPrint "已安装 WebView2 运行时：$0"
    ${EndIf}
!macroend

Section "主程序" SEC_MAIN
    SetShellVarContext current

    SetOutPath "$INSTDIR"
    File "${STAGE_DIR}\${APP_EXE}"

    SetOutPath "$INSTDIR\public"
    File /r "${STAGE_DIR}\public\*.*"

    ; 推理引擎（可选）：llama.cpp 官方 Vulkan 构建，含 llama-server.exe 与 ggml DLL
    CreateDirectory "$INSTDIR\bin"
    !ifdef BUNDLE_ENGINE
        SetOutPath "$INSTDIR\bin"
        File /r "${STAGE_DIR}\bin\*.*"
        SetOutPath "$INSTDIR"
    !endif

    ; models 目录必须存在（resolveRoot 用它判定项目根）；模型文件由用户自行放入
    CreateDirectory "$INSTDIR\models"
    CreateDirectory "$INSTDIR\data"

    !insertmacro EnsureWebView2

    CreateShortCut "$SMPROGRAMS\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
    CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

    WriteUninstaller "$INSTDIR\uninstall.exe"

    WriteRegStr HKCU "Software\${APP_ID}" "InstallDir" "$INSTDIR"
    WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
    WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
    WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
    WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
    WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
    WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
    WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
    SetShellVarContext current

    Delete "$INSTDIR\${APP_EXE}"
    RMDir /r "$INSTDIR\public"
    RMDir /r "$INSTDIR\bin"   ; 含用户后续放入的引擎文件
    ; data（配置）与 models（数 GB 模型）属于用户数据：仅在为空时删除
    RMDir "$INSTDIR\models"
    RMDir "$INSTDIR\data"
    Delete "$INSTDIR\uninstall.exe"
    RMDir "$INSTDIR"

    Delete "$SMPROGRAMS\${APP_NAME}.lnk"
    Delete "$DESKTOP\${APP_NAME}.lnk"

    ; Wails 默认把 WebView2 用户数据放在 %APPDATA%\<exe 文件名>
    RMDir /r "$APPDATA\${APP_EXE}"

    DeleteRegKey HKCU "${UNINST_KEY}"
    DeleteRegKey HKCU "Software\${APP_ID}"
SectionEnd
