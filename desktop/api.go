package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// REST API 层：server/index.js 的 Go 移植（骨架版：SQLite 驱动 + demo/llamaserver 两种模型模式）。

type App struct {
	root  string
	cfg   *ConfigStore
	llama *LlamaServer

	mu          sync.Mutex
	history     []Message
	sessionConn string
	turns       map[string]*chatTurn
	turnSeq     int64
	pending     map[string]pendingWrite
}

type pendingWrite struct {
	SQL     string
	Reason  string
	History []Message
}

type chatTurn struct {
	ID           string
	ConnectionID string
	Status       string
	StartedAt    time.Time
	FinishedAt   time.Time
	Result       *TurnResult
	Err          string
	Progress     *Progress
}

// resolveDataDir 返回运行时数据目录（配置、日志）：AI_DB_AGENT_DATA 优先，便于隔离测试/多实例。
func resolveDataDir(root string) string {
	if v := os.Getenv("AI_DB_AGENT_DATA"); v != "" {
		return v
	}
	return filepath.Join(root, "data")
}

func NewApp(root string) *App {
	dataDir := resolveDataDir(root)
	return &App{
		root:    root,
		cfg:     NewConfigStore(dataDir),
		llama:   NewLlamaServer(root),
		turns:   map[string]*chatTurn{},
		pending: map[string]pendingWrite{},
	}
}

// ---------- 驱动分发 ----------

func unsupportedType(t string) error {
	return fmt.Errorf("不支持的数据库类型: %s", t)
}

func (a *App) getSchema(conn Connection) (*SchemaResult, error) {
	switch conn.Type {
	case "sqlite":
		return sqliteGetSchema(conn)
	case "mysql", "postgresql", "mssql":
		return networkGetSchema(conn)
	}
	return nil, unsupportedType(conn.Type)
}

func (a *App) execute(conn Connection, sqlText string, forceReadOnly bool) (*QueryResult, error) {
	switch conn.Type {
	case "sqlite":
		return sqliteExecute(conn, sqlText, forceReadOnly)
	case "mysql", "postgresql", "mssql":
		return networkExecute(conn, sqlText, forceReadOnly)
	}
	return nil, unsupportedType(conn.Type)
}

func (a *App) testConnection(conn Connection) map[string]any {
	switch conn.Type {
	case "sqlite":
		return sqliteTestConnection(conn)
	case "mysql", "postgresql", "mssql":
		return networkTestConnection(conn)
	}
	return map[string]any{"ok": false, "error": unsupportedType(conn.Type).Error()}
}

// ---------- HTTP 工具 ----------

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]any{"error": msg})
}

func decodeJSON(r *http.Request, v any) error {
	defer r.Body.Close()
	return json.NewDecoder(r.Body).Decode(v)
}

// ---------- 路由 ----------

func (a *App) Handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /api/llm", a.handleGetLLM)
	mux.HandleFunc("PUT /api/llm", a.handlePutLLM)
	mux.HandleFunc("GET /api/security", a.handleGetSecurity)
	mux.HandleFunc("PUT /api/security", a.handlePutSecurity)

	mux.HandleFunc("GET /api/connections", a.handleListConnections)
	mux.HandleFunc("POST /api/connections", a.handleCreateConnection)
	mux.HandleFunc("POST /api/connections/test", a.handleTestConnection)
	mux.HandleFunc("PUT /api/connections/{id}", a.handleUpdateConnection)
	mux.HandleFunc("DELETE /api/connections/{id}", a.handleDeleteConnection)
	mux.HandleFunc("GET /api/connections/{id}/schema", a.handleSchema)
	mux.HandleFunc("POST /api/connections/{id}/query", a.handleQuery)

	mux.HandleFunc("POST /api/chat", a.handleChat)
	mux.HandleFunc("POST /api/chat/sync", a.handleChatSync)
	mux.HandleFunc("GET /api/chat/turn/{id}", a.handleChatTurn)
	mux.HandleFunc("POST /api/chat/confirm", a.handleChatConfirm)
	mux.HandleFunc("POST /api/chat/reset", a.handleChatReset)
	mux.HandleFunc("GET /api/chat/state", a.handleChatState)

	mux.HandleFunc("GET /api/engine/status", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, a.llama.Status())
	})
	mux.HandleFunc("GET /api/engine/models", a.handleEngineModels)
	mux.HandleFunc("DELETE /api/engine/models/{file}", a.handleDeleteModel)
	mux.HandleFunc("POST /api/engine/unload", a.handleUnload)
	mux.HandleFunc("GET /api/llamaserver/status", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, a.llama.Status())
	})
	mux.HandleFunc("POST /api/llamaserver/start", a.handleLlamaStart)
	mux.HandleFunc("POST /api/llamaserver/stop", a.handleUnload)

	// 静态前端（无构建步骤的单页）
	mux.Handle("/", http.FileServer(http.Dir(filepath.Join(a.root, "public"))))
	return mux
}

// ---------- LLM 配置 ----------

func (a *App) llmView() map[string]any {
	cfg := a.cfg.Load()
	return map[string]any{
		"provider":    cfg.LLM.Provider,
		"modelFile":   cfg.LLM.ModelFile,
		"temperature": cfg.LLM.Temperature,
		"maxSteps":    cfg.LLM.MaxSteps,
		"hasApiKey":   cfg.LLM.APIKey != "",
	}
}

func (a *App) handleGetLLM(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, a.llmView())
}

func (a *App) handlePutLLM(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Provider    *string  `json:"provider"`
		ModelFile   *string  `json:"modelFile"`
		Temperature *float64 `json:"temperature"`
		MaxSteps    *int     `json:"maxSteps"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "请求体解析失败")
		return
	}
	a.cfg.Update(func(c *Config) {
		if body.Provider != nil {
			c.LLM.Provider = *body.Provider
		}
		if body.ModelFile != nil {
			c.LLM.ModelFile = *body.ModelFile
		}
		if body.Temperature != nil {
			c.LLM.Temperature = *body.Temperature
		}
		if body.MaxSteps != nil {
			c.LLM.MaxSteps = *body.MaxSteps
		}
		if c.LLM.Provider != "demo" && c.LLM.Provider != "llamaserver" {
			c.LLM.Provider = "llamaserver"
		}
	})
	writeJSON(w, 200, a.llmView())
}

func (a *App) handleGetSecurity(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, a.cfg.Load().Security)
}

func (a *App) handlePutSecurity(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConfirmWrites *bool `json:"confirmWrites"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "请求体解析失败")
		return
	}
	cfg := a.cfg.Update(func(c *Config) {
		if body.ConfirmWrites != nil {
			c.Security.ConfirmWrites = *body.ConfirmWrites
		}
	})
	writeJSON(w, 200, cfg.Security)
}

// ---------- 连接 CRUD ----------

var dbTypeSpec = map[string]struct {
	Label  string
	Fields []string
}{
	"sqlite":     {"SQLite", []string{"database"}},
	"mysql":      {"MySQL / MariaDB", []string{"host", "port", "user", "password", "database"}},
	"postgresql": {"PostgreSQL", []string{"host", "port", "user", "password", "database"}},
	"mssql":      {"SQL Server", []string{"host", "port", "user", "password", "database"}},
}

func connectionField(c Connection, f string) string {
	switch f {
	case "host":
		return c.Host
	case "port":
		return c.Port
	case "user":
		return c.User
	case "password":
		return c.Password
	case "database":
		return c.Database
	}
	return ""
}

func validateConnection(c Connection, skipName bool) []string {
	errs := []string{}
	if !skipName && c.Name == "" {
		errs = append(errs, "连接名称必填")
	}
	if c.Type == "" {
		return append(errs, "数据库类型必填")
	}
	spec, ok := dbTypeSpec[c.Type]
	if !ok {
		return append(errs, "不支持的类型: "+c.Type)
	}
	for _, f := range spec.Fields {
		if f == "password" {
			continue
		}
		if f == "port" && c.Port == "" {
			continue
		}
		if connectionField(c, f) == "" {
			errs = append(errs, fmt.Sprintf("%s 需要填写 %s", spec.Label, f))
		}
	}
	if c.Mode != "" && c.Mode != "readonly" && c.Mode != "readwrite" {
		errs = append(errs, "权限模式只能是 readonly 或 readwrite")
	}
	return errs
}

func (a *App) findConnection(id string) (*Connection, bool) {
	cfg := a.cfg.Load()
	for i := range cfg.Connections {
		if cfg.Connections[i].ID == id {
			c := cfg.Connections[i]
			return &c, true
		}
	}
	return nil, false
}

func (a *App) handleListConnections(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, sanitizeConnections(a.cfg.Load().Connections))
}

func (a *App) handleCreateConnection(w http.ResponseWriter, r *http.Request) {
	var body Connection
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "请求体解析失败")
		return
	}
	if errs := validateConnection(body, false); len(errs) > 0 {
		writeErr(w, 400, strings.Join(errs, "；"))
		return
	}
	mode := "readonly"
	if body.Mode == "readwrite" {
		mode = "readwrite"
	}
	conn := Connection{
		ID:        NewID(),
		Type:      body.Type,
		Name:      body.Name,
		Host:      body.Host,
		Port:      body.Port,
		User:      body.User,
		Password:  body.Password,
		Database:  body.Database,
		Mode:      mode,
		CreatedAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	a.cfg.Update(func(c *Config) { c.Connections = append(c.Connections, conn) })
	writeJSON(w, 200, SanitizeConnection(conn))
}

func (a *App) handleUpdateConnection(w http.ResponseWriter, r *http.Request) {
	var patch Connection
	if err := decodeJSON(r, &patch); err != nil {
		writeErr(w, 400, "请求体解析失败")
		return
	}
	id := r.PathValue("id")
	var updated *Connection
	a.cfg.Update(func(c *Config) {
		for i := range c.Connections {
			if c.Connections[i].ID == id {
				c.Connections[i] = MergeConnectionPatch(c.Connections[i], patch)
				u := c.Connections[i]
				updated = &u
				return
			}
		}
	})
	if updated == nil {
		writeErr(w, 404, "连接不存在")
		return
	}
	writeJSON(w, 200, SanitizeConnection(*updated))
}

func (a *App) handleDeleteConnection(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	before := len(a.cfg.Load().Connections)
	a.cfg.Update(func(c *Config) {
		kept := make([]Connection, 0, len(c.Connections))
		for _, x := range c.Connections {
			if x.ID != id {
				kept = append(kept, x)
			}
		}
		c.Connections = kept
	})
	writeJSON(w, 200, map[string]any{"deleted": len(a.cfg.Load().Connections) < before})
}

func (a *App) handleTestConnection(w http.ResponseWriter, r *http.Request) {
	var body Connection
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "请求体解析失败")
		return
	}
	if errs := validateConnection(body, true); len(errs) > 0 {
		writeJSON(w, 400, map[string]any{"ok": false, "error": strings.Join(errs, "；")})
		return
	}
	writeJSON(w, 200, a.testConnection(body))
}

// ---------- 表结构 / SQL 执行 ----------

func (a *App) handleSchema(w http.ResponseWriter, r *http.Request) {
	conn, ok := a.findConnection(r.PathValue("id"))
	if !ok {
		writeErr(w, 404, "连接不存在")
		return
	}
	schema, err := a.getSchema(*conn)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, schema)
}

func (a *App) handleQuery(w http.ResponseWriter, r *http.Request) {
	conn, ok := a.findConnection(r.PathValue("id"))
	if !ok {
		writeErr(w, 404, "连接不存在")
		return
	}
	var body struct {
		SQL string `json:"sql"`
	}
	_ = decodeJSON(r, &body)

	mode := conn.Mode
	if mode == "" {
		mode = "readonly"
	}
	// 控制台手动执行不弹确认，直接按守卫规则
	verdict := GuardCheck(body.SQL, mode, false)
	if !verdict.Allowed {
		writeJSON(w, 403, map[string]any{"error": verdict.Reason, "verdict": verdict})
		return
	}
	result, err := a.execute(*conn, body.SQL, mode == "readonly")
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	res := map[string]any{
		"rows":     result.Rows,
		"rowCount": result.RowCount,
		"fields":   result.Fields,
		"verbs":    verdict.Verbs,
		"kind":     verdict.Kind,
	}
	if result.Changes != nil {
		res["changes"] = *result.Changes
	}
	if result.Truncated {
		res["truncated"] = true
	}
	writeJSON(w, 200, res)
}

// ---------- AI 对话（异步任务模式） ----------

func (a *App) hasRunningTurn() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, t := range a.turns {
		if t.Status == "running" {
			return true
		}
	}
	return false
}

// sessionFor 返回该连接的历史（切换连接时重置上下文）。
func (a *App) sessionFor(connectionID string) []Message {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.sessionConn != connectionID {
		a.history = nil
		a.sessionConn = connectionID
	}
	out := make([]Message, len(a.history))
	copy(out, a.history)
	return out
}

func (a *App) startChatTurn(connectionID, message string, pc *PendingConfirm, history []Message) string {
	turn := &chatTurn{
		ConnectionID: connectionID,
		Status:       "running",
		StartedAt:    time.Now(),
		Progress:     &Progress{phase: "queued"},
	}
	a.mu.Lock()
	a.turnSeq++
	turn.ID = fmt.Sprintf("turn_%d_%d", time.Now().UnixMilli(), a.turnSeq)
	a.turns[turn.ID] = turn
	// 清理旧任务，保留最近 20 个已完成
	finished := make([]*chatTurn, 0, len(a.turns))
	for _, t := range a.turns {
		if t.Status != "running" {
			finished = append(finished, t)
		}
	}
	sort.Slice(finished, func(i, j int) bool { return finished[i].StartedAt.After(finished[j].StartedAt) })
	for i := 20; i < len(finished); i++ {
		delete(a.turns, finished[i].ID)
	}
	a.mu.Unlock()

	go func() {
		result, err := a.runAgentTurn(turnInput{
			ConnectionID:   connectionID,
			History:        history,
			UserMessage:    message,
			PendingConfirm: pc,
			Progress:       turn.Progress,
		})
		a.mu.Lock()
		defer a.mu.Unlock()
		turn.FinishedAt = time.Now()
		if err != nil {
			turn.Err = err.Error()
			turn.Status = "error"
			return
		}
		if result.Status == "done" {
			a.history = result.History
		}
		if result.Status == "needs_confirmation" {
			a.pending[connectionID] = pendingWrite{SQL: result.SQL, Reason: result.Reason, History: result.History}
		}
		turn.Result = result
		turn.Status = "finished"
	}()
	return turn.ID
}

func (a *App) handleChat(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConnectionID   string `json:"connectionId"`
		Message        string `json:"message"`
		PendingConfirm *struct {
			Decision string `json:"decision"`
			SQL      string `json:"sql"`
		} `json:"pendingConfirm"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "请求体解析失败")
		return
	}
	if body.ConnectionID == "" {
		writeErr(w, 400, "请先选择数据库连接")
		return
	}
	if body.Message == "" && body.PendingConfirm == nil {
		writeErr(w, 400, "消息不能为空")
		return
	}
	if a.hasRunningTurn() {
		writeErr(w, 409, "AI 正在处理上一轮请求，请稍候（或等待其完成后再发新消息）")
		return
	}
	history := a.sessionFor(body.ConnectionID)
	var pc *PendingConfirm
	if body.PendingConfirm != nil {
		pc = &PendingConfirm{Decision: body.PendingConfirm.Decision, SQL: body.PendingConfirm.SQL}
	}
	id := a.startChatTurn(body.ConnectionID, body.Message, pc, history)
	writeJSON(w, 200, map[string]any{"turnId": id, "status": "running"})
}

func (a *App) handleChatTurn(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	a.mu.Lock()
	t := a.turns[id]
	if t == nil {
		a.mu.Unlock()
		writeErr(w, 404, "任务不存在或已过期")
		return
	}
	end := time.Now()
	if !t.FinishedAt.IsZero() {
		end = t.FinishedAt
	}
	var errVal any
	if t.Err != "" {
		errVal = t.Err
	}
	payload := map[string]any{
		"id":        t.ID,
		"status":    t.Status,
		"elapsedMs": end.Sub(t.StartedAt).Milliseconds(),
		"result":    t.Result,
		"error":     errVal,
	}
	if t.Status == "running" {
		payload["progress"] = t.Progress.Snapshot()
	}
	a.mu.Unlock()
	writeJSON(w, 200, payload)
}

// handleChatSync 同步兼容端点（测试脚本用）。
func (a *App) handleChatSync(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConnectionID   string `json:"connectionId"`
		Message        string `json:"message"`
		PendingConfirm *struct {
			Decision string `json:"decision"`
			SQL      string `json:"sql"`
		} `json:"pendingConfirm"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "请求体解析失败")
		return
	}
	if body.ConnectionID == "" {
		writeErr(w, 400, "请先选择数据库连接")
		return
	}
	if body.Message == "" && body.PendingConfirm == nil {
		writeErr(w, 400, "消息不能为空")
		return
	}
	if a.hasRunningTurn() {
		writeErr(w, 409, "AI 正在处理上一轮请求")
		return
	}
	history := a.sessionFor(body.ConnectionID)
	var pc *PendingConfirm
	if body.PendingConfirm != nil {
		pc = &PendingConfirm{Decision: body.PendingConfirm.Decision, SQL: body.PendingConfirm.SQL}
	}
	result, err := a.runAgentTurn(turnInput{
		ConnectionID:   body.ConnectionID,
		History:        history,
		UserMessage:    body.Message,
		PendingConfirm: pc,
	})
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	a.mu.Lock()
	if result.Status == "done" {
		a.history = result.History
	}
	if result.Status == "needs_confirmation" {
		a.pending[body.ConnectionID] = pendingWrite{SQL: result.SQL, Reason: result.Reason, History: result.History}
	}
	a.mu.Unlock()
	writeJSON(w, 200, result)
}

func (a *App) handleChatConfirm(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConnectionID string `json:"connectionId"`
		Decision     string `json:"decision"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "请求体解析失败")
		return
	}
	a.mu.Lock()
	pending, ok := a.pending[body.ConnectionID]
	delete(a.pending, body.ConnectionID)
	a.mu.Unlock()
	if !ok {
		writeErr(w, 404, "没有待确认的操作")
		return
	}
	result, err := a.runAgentTurn(turnInput{
		ConnectionID:   body.ConnectionID,
		History:        pending.History,
		PendingConfirm: &PendingConfirm{Decision: body.Decision, SQL: pending.SQL},
	})
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if result.Status == "done" {
		a.mu.Lock()
		a.history = result.History
		a.mu.Unlock()
	}
	writeJSON(w, 200, result)
}

func (a *App) handleChatReset(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	a.history = nil
	a.sessionConn = ""
	a.pending = map[string]pendingWrite{}
	a.mu.Unlock()
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (a *App) handleChatState(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	writeJSON(w, 200, map[string]any{"connectionId": a.sessionConn, "history": a.history})
}

// ---------- 引擎 / 模型管理 ----------

func (a *App) handleEngineModels(w http.ResponseWriter, r *http.Request) {
	status := a.llama.Status()
	models, _ := a.llama.Models()
	writeJSON(w, 200, map[string]any{
		"models":    models,
		"modelsDir": a.llama.ModelsDir(),
		"engine":    status,
	})
}

func (a *App) handleDeleteModel(w http.ResponseWriter, r *http.Request) {
	file := filepath.Base(r.PathValue("file")) // 防路径穿越
	target := filepath.Join(a.llama.ModelsDir(), file)
	if _, err := os.Stat(target); err != nil {
		writeErr(w, 404, "文件不存在")
		return
	}
	if status := a.llama.Status(); status["modelFile"] == file {
		a.llama.Stop("模型文件被删除")
	}
	if err := os.Remove(target); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (a *App) handleUnload(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"message": a.llama.Stop("手动")})
}

func (a *App) handleLlamaStart(w http.ResponseWriter, r *http.Request) {
	port, err := a.llama.EnsureRunning(a.cfg.Load().LLM)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "port": port})
}

// Shutdown 应用退出时清理子进程。
func (a *App) Shutdown() {
	a.llama.Stop("应用退出")
}
