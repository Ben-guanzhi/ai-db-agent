package main

import (
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime/debug"
)

// 日志：窗口版用 -H windowsgui 编译，没有控制台，stderr 无人接收。
// 因此所有日志同时落到 <数据目录>/logs/app.log，致命错误再弹窗告诉用户日志在哪。

const (
	appName     = "AI 数据库管家"
	logMaxBytes = 2 << 20 // 2MB：超过就滚一份 app.log.1
)

var (
	guiMode     bool
	logFilePath string
)

func setupLogging(dataDir string) {
	dir := filepath.Join(dataDir, "logs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		log.Printf("日志目录创建失败（仅输出到 stderr）: %v", err)
		return
	}
	path := filepath.Join(dir, "app.log")
	if st, err := os.Stat(path); err == nil && st.Size() > logMaxBytes {
		_ = os.Rename(path, path+".1") // 只保留一份历史日志
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		log.Printf("日志文件打开失败（仅输出到 stderr）: %v", err)
		return
	}
	logFilePath = path
	log.SetOutput(io.MultiWriter(os.Stderr, f))
	log.Printf("=== %s 启动 ===", appName)
}

func fatalHint(msg string) string {
	if logFilePath == "" {
		return msg
	}
	return msg + "\n\n详细日志：" + logFilePath
}

// fatalExit 记录致命错误并退出；窗口模式额外弹窗，避免用户只看到"程序没反应"。
func fatalExit(format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	log.Printf("致命错误: %s", msg)
	if guiMode {
		notifyFatal(fatalHint(msg))
	}
	os.Exit(1)
}

// guardPanic 兜住主 goroutine 的 panic：写栈到日志（窗口模式无 stderr）。
func guardPanic() {
	r := recover()
	if r == nil {
		return
	}
	log.Printf("panic: %v\n%s", r, debug.Stack())
	if guiMode {
		notifyFatal(fatalHint(fmt.Sprintf("程序发生异常：%v", r)))
	}
	os.Exit(1)
}
