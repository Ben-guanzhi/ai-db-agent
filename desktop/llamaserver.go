package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// llama-server 托管器：server/llm/llamaserver.js 的 Go 移植。
// 把 llama.cpp 官方 Vulkan 构建（bin/llamaserver/）作为子进程托管，
// 应用通过 OpenAI 兼容协议访问本机回环端口；显存不足时逐级降低 GPU 层数。

const (
	llamaIdleKill     = 10 * time.Minute
	llamaPortStart    = 39301
	llamaStartTimeout = 180 * time.Second
)

var nglLadder = []int{99, 16, 8, 4, 0}

var errNglRetry = errors.New("NGL_RETRY")

type LToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type LReply struct {
	Content   string
	ToolCalls []LToolCall
	Usage     any
}

type ToolCallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type ToolCallOut struct {
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function ToolCallFunction `json:"function"`
}

type Message struct {
	Role       string        `json:"role"`
	Content    string        `json:"content"`
	ToolCalls  []ToolCallOut `json:"tool_calls,omitempty"`
	ToolCallID string        `json:"tool_call_id,omitempty"`
	Name       string        `json:"name,omitempty"`
}

type ModelInfo struct {
	File     string  `json:"file"`
	SizeGB   float64 `json:"sizeGB"`
	Modified string  `json:"modified"`
	Size     int64   `json:"-"`
}

type LlamaServer struct {
	binDir    string
	modelsDir string
	exePath   string

	startMu sync.Mutex // 串行化启动

	mu        sync.Mutex
	cmd       *exec.Cmd
	port      int
	ngl       int
	model     string
	lastUsed  time.Time
	idleTimer *time.Timer
	exited    chan struct{}
}

func NewLlamaServer(root string) *LlamaServer {
	binDir := filepath.Join(root, "bin", "llamaserver")
	return &LlamaServer{
		binDir:    binDir,
		modelsDir: filepath.Join(root, "models"),
		exePath:   filepath.Join(binDir, "llama-server.exe"),
	}
}

func (l *LlamaServer) ModelsDir() string { return l.modelsDir }

func (l *LlamaServer) BinaryExists() bool {
	_, err := os.Stat(l.exePath)
	return err == nil
}

func (l *LlamaServer) Models() ([]ModelInfo, error) {
	if err := os.MkdirAll(l.modelsDir, 0o755); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(l.modelsDir)
	if err != nil {
		return nil, err
	}
	out := []ModelInfo{}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".gguf") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		out = append(out, ModelInfo{
			File:     e.Name(),
			SizeGB:   float64(int64(float64(info.Size())/1024/1024/1024*100)) / 100,
			Modified: info.ModTime().UTC().Format(time.RFC3339),
			Size:     info.Size(),
		})
	}
	return out, nil
}

func (l *LlamaServer) resolveModelFile(modelFile string) (string, error) {
	models, err := l.Models()
	if err != nil {
		return "", err
	}
	if modelFile != "" {
		p := filepath.Join(l.modelsDir, filepath.Base(modelFile))
		if _, err := os.Stat(p); err != nil {
			return "", fmt.Errorf("配置的模型文件不存在: %s", modelFile)
		}
		return p, nil
	}
	if len(models) == 0 {
		return "", fmt.Errorf("models 目录没有 GGUF 模型（%s）。请先导入模型。", l.modelsDir)
	}
	return filepath.Join(l.modelsDir, models[0].File), nil
}

func (l *LlamaServer) isRunning() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.cmd != nil
}

func (l *LlamaServer) touch() {
	l.mu.Lock()
	l.lastUsed = time.Now()
	l.mu.Unlock()
	l.scheduleIdleKill()
}

func (l *LlamaServer) scheduleIdleKill() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.idleTimer != nil {
		l.idleTimer.Stop()
	}
	l.idleTimer = time.AfterFunc(llamaIdleKill, func() { l.Stop("空闲超时") })
}

// EnsureRunning 启动（或复用）llama-server，返回端口。
func (l *LlamaServer) EnsureRunning(cfg LLMConfig) (int, error) {
	l.startMu.Lock()
	defer l.startMu.Unlock()

	modelPath, err := l.resolveModelFile(cfg.ModelFile)
	if err != nil {
		return 0, err
	}

	l.mu.Lock()
	same := l.cmd != nil && l.model == modelPath
	p := l.port
	l.mu.Unlock()
	if same && llamaHealth(p, 2*time.Second) {
		l.touch()
		return p, nil
	}
	if l.isRunning() {
		l.Stop("切换模型")
	}

	var lastErr error
	for _, ngl := range nglLadder {
		port, err := l.launch(modelPath, ngl)
		if err == nil {
			return port, nil
		}
		lastErr = err
		if !errors.Is(err, errNglRetry) {
			return 0, err
		}
	}
	if lastErr == nil {
		lastErr = errors.New("llama-server 启动失败")
	}
	return 0, lastErr
}

func (l *LlamaServer) launch(modelPath string, ngl int) (int, error) {
	if !l.BinaryExists() {
		return 0, fmt.Errorf("llama-server 二进制缺失: %s", l.exePath)
	}
	port, err := findFreePort(llamaPortStart)
	if err != nil {
		return 0, err
	}

	args := []string{
		"--model", modelPath,
		"--port", strconv.Itoa(port),
		"--host", "127.0.0.1",
		"--ctx-size", "4096",
		"-ngl", strconv.Itoa(ngl),
		"--no-webui",
		"--jinja", // 启用 Jinja 模板 → 支持 OpenAI tools API
	}
	cmd := exec.Command(l.exePath, args...)
	cmd.Dir = l.binDir
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000} // CREATE_NO_WINDOW
	if devnull, err := os.OpenFile(os.DevNull, os.O_RDWR, 0); err == nil {
		cmd.Stdout = devnull
		cmd.Stderr = devnull
	}
	if err := cmd.Start(); err != nil {
		return 0, err
	}

	exited := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(exited)
	}()

	l.mu.Lock()
	l.cmd = cmd
	l.port = port
	l.ngl = ngl
	l.model = modelPath
	l.exited = exited
	l.lastUsed = time.Now()
	l.mu.Unlock()

	deadline := time.Now().Add(llamaStartTimeout)
	for time.Now().Before(deadline) {
		select {
		case <-exited:
			l.mu.Lock()
			l.cmd = nil
			l.port = 0
			l.exited = nil
			l.mu.Unlock()
			return 0, fmt.Errorf("%w: llama-server 进程退出（可能显存不足）", errNglRetry)
		default:
		}
		if llamaHealth(port, 2*time.Second) {
			l.scheduleIdleKill()
			return port, nil
		}
		time.Sleep(800 * time.Millisecond)
	}

	l.Stop("健康检查超时")
	return 0, fmt.Errorf("%w: llama-server 健康检查超时（180s）", errNglRetry)
}

// Stop 终止子进程并释放显存。
func (l *LlamaServer) Stop(reason string) string {
	l.mu.Lock()
	if l.idleTimer != nil {
		l.idleTimer.Stop()
		l.idleTimer = nil
	}
	cmd := l.cmd
	exited := l.exited
	port := l.port
	l.cmd = nil
	l.port = 0
	l.model = ""
	l.ngl = 0
	l.exited = nil
	l.mu.Unlock()

	if cmd == nil || cmd.Process == nil {
		return "llama-server 未在运行"
	}
	_ = cmd.Process.Kill()
	if exited != nil {
		select {
		case <-exited:
		case <-time.After(3 * time.Second):
		}
	}
	msg := "llama-server 已停止（" + reason
	if port != 0 {
		msg += "，端口 " + strconv.Itoa(port)
	}
	return msg + "）"
}

func (l *LlamaServer) Status() map[string]any {
	models, _ := l.Models()
	l.mu.Lock()
	running := l.cmd != nil
	var port, ngl, model, last any
	if running {
		port = l.port
		ngl = l.ngl
		model = filepath.Base(l.model)
	}
	if !l.lastUsed.IsZero() {
		last = l.lastUsed.UTC().Format(time.RFC3339Nano)
	}
	l.mu.Unlock()

	return map[string]any{
		"running":    running,
		"port":       port,
		"gpuLayers":  ngl,
		"modelFile":  model,
		"binary":     l.BinaryExists(),
		"lastUsed":   last,
		"idleKillMs": int64(llamaIdleKill / time.Millisecond),
		"backend":    "llama.cpp b12547 vulkan（官方构建）",
		"models":     models,
	}
}

// ---------- HTTP 工具 ----------

func llamaHealth(port int, timeout time.Duration) bool {
	if port == 0 {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/health", port), nil)
	if err != nil {
		return false
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	var j struct {
		Status string `json:"status"`
	}
	if json.Unmarshal(data, &j) != nil {
		return false
	}
	return j.Status == "ok"
}

func findFreePort(start int) (int, error) {
	for p := start; p < start+50; p++ {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err == nil {
			_ = ln.Close()
			return p, nil
		}
	}
	return 0, errors.New("无可用端口")
}

// ---------- OpenAI 兼容客户端 ----------

// Chat 与 llm.chat 同签名：确保引擎就绪后发起一次补全。
func (l *LlamaServer) Chat(cfg LLMConfig, messages []Message, tools []map[string]any) (*LReply, error) {
	port, err := l.EnsureRunning(cfg)
	if err != nil {
		return nil, err
	}
	return openAIChat(port, cfg, messages, tools)
}

func openAIChat(port int, cfg LLMConfig, messages []Message, tools []map[string]any) (*LReply, error) {
	body := map[string]any{
		"model":                "default",
		"messages":             messages,
		"temperature":          cfg.Temperature,
		"stream":               false,
		"chat_template_kwargs": map[string]any{"enable_thinking": false}, // Qwen3 关闭思考模式
	}
	if len(tools) > 0 {
		body["tools"] = tools
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()
	url := fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", port)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, errors.New("模型响应超时")
		}
		return nil, fmt.Errorf("无法连接推理引擎（端口 %d）：%v", port, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		s := string(data)
		if len(s) > 300 {
			s = s[:300]
		}
		return nil, fmt.Errorf("推理引擎返回 %d: %s", resp.StatusCode, s)
	}

	var parsed struct {
		Choices []struct {
			Message struct {
				Content   string `json:"content"`
				ToolCalls []struct {
					ID       string `json:"id"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
		Usage any `json:"usage"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil, fmt.Errorf("推理引擎响应解析失败：%v", err)
	}
	if len(parsed.Choices) == 0 {
		return nil, errors.New("推理引擎返回了空响应")
	}

	msg := parsed.Choices[0].Message
	reply := &LReply{Content: msg.Content, Usage: parsed.Usage}
	for i, tc := range msg.ToolCalls {
		id := tc.ID
		if id == "" {
			id = fmt.Sprintf("call_%d_%d", time.Now().UnixNano(), i)
		}
		reply.ToolCalls = append(reply.ToolCalls, LToolCall{ID: id, Name: tc.Function.Name, Arguments: tc.Function.Arguments})
	}
	if len(reply.ToolCalls) == 0 && reply.Content != "" {
		if inline := ExtractInlineToolCalls(reply.Content); len(inline) > 0 {
			for i := range inline {
				inline[i].ID = fmt.Sprintf("inline_%d_%d", time.Now().UnixMilli(), i)
			}
			reply.ToolCalls = inline
		}
	}
	return reply, nil
}

// SortModelsBySizeDesc 供模型路由使用。
func SortModelsBySizeDesc(models []ModelInfo) []ModelInfo {
	out := make([]ModelInfo, len(models))
	copy(out, models)
	sort.Slice(out, func(i, j int) bool { return out[i].Size > out[j].Size })
	return out
}
