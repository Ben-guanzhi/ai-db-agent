//go:build !windows

package main

// notifyFatal 非 Windows 平台无消息框，错误只写 stderr 与日志文件。
func notifyFatal(string) {}
