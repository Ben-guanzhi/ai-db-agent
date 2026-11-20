//go:build windows

package main

import (
	_ "embed"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// 桌面壳（Wails v3）：把同一套前端与 /api 直接交给 WebView2 承载。
// 窗口加载的 "/" 由 Assets.Handler（即 api.go 的 ServeMux）提供，
// 前端里的相对请求 fetch('/api/...') 因此落在同一个处理器上——前端源码零改动，且不需要监听端口。

//go:embed build/windows/icon.ico
var appIcon []byte

const (
	appTitle    = "AI 数据库管家"
	appUniqueID = "com.aidbagent.desktop"
)

func runDesktop(app *App) error {
	var win *application.WebviewWindow

	wailsApp := application.New(application.Options{
		Name:        appTitle,
		Description: "自然语言驱动的数据库助手",
		Icon:        appIcon,
		Assets: application.AssetOptions{
			Handler: app.Handler(),
		},
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID: appUniqueID,
			OnSecondInstanceLaunch: func(application.SecondInstanceData) {
				if win != nil { // 第二次启动时把已有窗口拉到前台
					win.Restore()
					win.Show()
					win.Focus()
				}
			},
		},
		OnShutdown: app.Shutdown, // 退出前清理 llama-server 子进程
	})

	win = wailsApp.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            appTitle,
		Width:            1440,
		Height:           900,
		MinWidth:         1024,
		MinHeight:        680,
		URL:              "/",
		InitialPosition:  application.WindowCentered,
		BackgroundColour: application.NewRGB(24, 26, 32),
	})

	return wailsApp.Run()
}
