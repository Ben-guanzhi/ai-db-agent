package main

import (
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

// 入口：定位项目根目录 → 起本地 HTTP 服务 → 托管前端 + REST API。
// 默认走桌面窗口模式（Wails v3，见 gui.go）；-headless 时只起 HTTP 服务，供浏览器/自动化测试使用。

// resolveRoot 依次尝试 AI_DB_AGENT_ROOT、可执行文件目录、工作目录及其上 4 层：
// 先找完整根目录（public/index.html + bin/llamaserver + models），
// 找不到再退化为只含 public/index.html 的目录（安装包未捆绑引擎/模型时）。
func resolveRoot() string {
	if v := os.Getenv("AI_DB_AGENT_ROOT"); v != "" {
		return v
	}
	starts := []string{}
	if exe, err := os.Executable(); err == nil {
		starts = append(starts, filepath.Dir(exe))
	}
	if wd, err := os.Getwd(); err == nil {
		starts = append(starts, wd)
	}
	for _, match := range []func(string) bool{isProjectRoot, hasFrontend} {
		for _, s := range starts {
			d := s
			for i := 0; i < 4; i++ {
				if match(d) {
					return d
				}
				parent := filepath.Dir(d)
				if parent == d {
					break
				}
				d = parent
			}
		}
	}
	wd, _ := os.Getwd()
	return wd
}

func hasFrontend(d string) bool {
	_, err := os.Stat(filepath.Join(d, "public", "index.html"))
	return err == nil
}

func isProjectRoot(d string) bool {
	if !hasFrontend(d) {
		return false
	}
	if _, err := os.Stat(filepath.Join(d, "bin", "llamaserver")); err != nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(d, "models")); err != nil {
		return false
	}
	return true
}

func main() {
	defer guardPanic()

	defaultPort := 3820
	if v := os.Getenv("PORT"); v != "" {
		if p, err := strconv.Atoi(v); err == nil {
			defaultPort = p
		}
	}
	port := flag.Int("port", defaultPort, "监听端口（0 表示随机）；仅 -headless 模式生效")
	root := flag.String("root", "", "项目根目录（默认自动探测）")
	headless := flag.Bool("headless", false, "只起本地 HTTP 服务，不开桌面窗口（浏览器访问 / 自动化测试）")
	openBrowser := flag.Bool("open", false, "启动后自动打开浏览器（配合 -headless）")
	flag.Parse()

	projectRoot := *root
	if projectRoot == "" {
		projectRoot = resolveRoot()
	}
	// 日志先于一切：窗口版没有控制台，日志文件是唯一排障入口。
	setupLogging(resolveDataDir(projectRoot))
	log.Printf("根目录: %s", projectRoot)
	if !hasFrontend(projectRoot) {
		log.Printf("警告: %s 下没有 public/index.html，界面将无法加载", projectRoot)
	} else if !isProjectRoot(projectRoot) {
		log.Printf("提示: %s 缺少 bin/llamaserver 或 models，真实推理不可用（demo 模式仍可用）", projectRoot)
	}

	app := NewApp(projectRoot)

	if !*headless {
		// 桌面窗口模式：窗口直接从 Assets.Handler 取页面与 /api，不监听端口。
		guiMode = true
		if err := runDesktop(app); err != nil {
			app.Shutdown()
			fatalExit("桌面窗口启动失败: %v\n（若为 WebView2 控制器创建失败，请把程序放到普通目录或用安装包运行）", err)
		}
		// 窗口关闭后（Run 返回）清理推理子进程。
		app.Shutdown()
		return
	}

	runHTTP(app, projectRoot, *port, *openBrowser)
}

// runHTTP 以本地端口方式托管前端与 API（浏览器访问、e2e 测试、多实例调试）。
func runHTTP(app *App, projectRoot string, port int, openBrowser bool) {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		log.Fatalf("端口监听失败: %v", err)
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port
	url := fmt.Sprintf("http://127.0.0.1:%d", actualPort)

	srv := &http.Server{Handler: app.Handler()}
	log.Printf("HTTP 模式已启动: %s", url)

	fmt.Printf("AI 数据库管家（Go 骨架版）已启动: %s\n", url)
	fmt.Printf("  项目根目录: %s\n", projectRoot)
	fmt.Printf("  数据目录:   %s\n", app.cfg.Path())
	fmt.Printf("  推理引擎:   %s\n", filepath.Join(projectRoot, "bin", "llamaserver"))

	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Printf("HTTP 服务退出: %v", err)
		}
	}()

	if openBrowser && runtime.GOOS == "windows" {
		_ = exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop

	fmt.Println("\n正在退出，清理推理子进程…")
	app.Shutdown()
	_ = srv.Close()
	time.Sleep(200 * time.Millisecond)
}
