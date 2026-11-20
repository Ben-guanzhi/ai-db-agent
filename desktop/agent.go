package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

// Agent 循环：server/llm/agent.js 的 Go 移植。
// Schema 前置注入 + 复杂度路由 + 工具调用托管 + 写操作确认流程。

const systemPrompt = `你是"AI 数据库管家"，一个以 AI 为主体的数据库操作助手。用户用自然语言提出需求，你负责理解意图并操作数据库。

表结构已在下方系统消息中给出——直接写 SQL，不要调用 get_schema，不要猜测列名，也不要反问用户表名。

工作规则：
1. 查询类需求：直接用 run_sql 执行 SELECT 并解读结果。用中文清晰回答（关键数字加粗、表格用 Markdown 表格）。
2. 【效率】多个统计指标尽量合并进一条 SQL（用多个聚合列或子查询），减少执行轮次。
3. 写操作（INSERT/UPDATE/DELETE/CREATE 等）仅当连接为读写模式时可用；执行前用 reason 字段说明你要做什么。
4. SQL 要规范：避免 SELECT *；模糊查询注意转义。
5. 只有当用户需求本身有歧义（比如"把那个人的工资调一下"）才追问用户；表结构信息永远以系统消息为准。
6. 当前连接信息与权限模式会在系统消息中给出，请遵守权限约束，只读模式绝不尝试写操作。
7. 调用工具必须通过 API 的 tool_calls 机制完成，绝对不要在回答正文里写 JSON 代码块来表示工具调用。
8. 【简洁】回答控制在 200 字以内：结论 + 关键数据表格即可，不要复述 SQL、不要客套话。`

const deepSuffix = `

【深度分析模式】本次任务较复杂，请：
- 优先用一条合并了多个维度的 SQL 完成主要分析
- 若结果需要二次加工（对比/排名/占比），可再执行 1-2 条后续 SQL
- 回答给出结构化结论：总体结论 → 数据表格 → 一句话洞察`

const toolsJSON = `[
  {
    "type": "function",
    "function": {
      "name": "run_sql",
      "description": "在当前数据库连接上执行 SQL。只读连接只能执行 SELECT 等查询；读写连接可执行 INSERT/UPDATE/DELETE/CREATE 等，破坏性操作需要用户确认。表结构已在系统消息中给出，无需再获取。",
      "parameters": {
        "type": "object",
        "properties": {
          "sql": { "type": "string", "description": "要执行的 SQL 语句（可以多条，用分号分隔）" },
          "reason": { "type": "string", "description": "执行这条 SQL 的简短理由（中文），会在界面上展示给用户" }
        },
        "required": ["sql"]
      }
    }
  }
]`

const schemaToolJSON = `{
  "type": "function",
  "function": {
    "name": "get_schema",
    "description": "（通常不需要）重新获取表结构。表结构已在系统消息给出，仅在系统消息缺失时使用。",
    "parameters": { "type": "object", "properties": {}, "required": [] }
  }
}`

var (
	tools     = mustParseTools(toolsJSON)
	schemaTool = mustParseTool(schemaToolJSON)
)

func mustParseTools(raw string) []map[string]any {
	var out []map[string]any
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		panic(err)
	}
	return out
}

func mustParseTool(raw string) map[string]any {
	var out map[string]any
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		panic(err)
	}
	return out
}

var complexPatterns = []*regexp.Regexp{
	regexp.MustCompile(`分析|洞察|对比|比较|排名|趋势|占比|贡献|相关性|异常|画像|报告|总结|评估|诊断`),
	regexp.MustCompile(`每个.{0,6}(和|与|及).{0,6}(每个|各)|多维度|以及|同时|还要|并且`),
	regexp.MustCompile(`各\w{1,6}的\w{1,8}(和|与|及)\w{1,8}`),
	regexp.MustCompile(`(人数|数量|总和|合计|均值|平均|最大|最小|最高|最低|计数|分布)\w{0,8}(和|与|及|、)\w{0,4}(人数|数量|总和|合计|均值|平均|最大|最小|最高|最低|薪资|工资|计数|分布|占比)`),
}

// assessComplexity 决定模型档位：复杂任务走深度模型。
func assessComplexity(text string) string {
	for _, re := range complexPatterns {
		if re.MatchString(text) {
			return "deep"
		}
	}
	return "fast"
}

type TraceItem struct {
	Type    string   `json:"type"`
	Title   string   `json:"title"`
	SQL     string   `json:"sql,omitempty"`
	Reason  string   `json:"reason,omitempty"`
	Payload any      `json:"payload,omitempty"`
	Verbs   []string `json:"verbs,omitempty"`
}

type TurnResult struct {
	Status         string      `json:"status"`
	Answer         string      `json:"answer,omitempty"`
	SQL            string      `json:"sql,omitempty"`
	Reason         string      `json:"reason,omitempty"`
	Verbs          []string    `json:"verbs,omitempty"`
	Trace          []TraceItem `json:"trace"`
	ExecutedWrites []string    `json:"executedWrites,omitempty"`
	History        []Message   `json:"history,omitempty"`
	Meta           any         `json:"meta,omitempty"`
}

type PendingConfirm struct {
	Decision string
	SQL      string
}

type turnInput struct {
	ConnectionID   string
	History        []Message
	UserMessage    string
	PendingConfirm *PendingConfirm
	Progress       *Progress
}

// Progress 实时进度（前端轮询展示"AI 正在做什么"）。
type Progress struct {
	mu    sync.Mutex
	phase string
	text  string
}

func (p *Progress) SetPhase(v string) {
	p.mu.Lock()
	p.phase = v
	p.mu.Unlock()
}

func (p *Progress) SetText(v string) {
	p.mu.Lock()
	p.text = v
	p.mu.Unlock()
}

func (p *Progress) Snapshot() map[string]string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return map[string]string{"phase": p.phase, "text": p.text}
}

func describeTarget(conn Connection) string {
	switch conn.Type {
	case "sqlite":
		return "文件: " + conn.Database
	case "mysql", "postgresql", "mssql":
		return fmt.Sprintf("%s:%s 库: %s 用户: %s", conn.Host, conn.Port, orDash(conn.Database), conn.User)
	}
	return ""
}

func orDash(s string) string {
	if s == "" {
		return "(未指定)"
	}
	return s
}

func summarizeResult(r *QueryResult) resultSummary {
	preview := r.Rows
	if len(preview) > 20 {
		preview = preview[:20]
	}
	if preview == nil {
		preview = []map[string]any{}
	}
	return resultSummary{
		RowCount:    r.RowCount,
		Changes:     r.Changes,
		Fields:      r.Fields,
		RowsPreview: preview,
		Truncated:   len(r.Rows) > 20,
	}
}

// buildHistory 压缩历史：只保留用户问题与最终回答，去掉中间工具消息。
func buildHistory(messages, prev []Message) []Message {
	out := make([]Message, len(prev))
	copy(out, prev)

	var lastUser *Message
	for i := len(messages) - 1; i >= 0; i-- {
		m := &messages[i]
		if m.Role == "user" && !strings.HasPrefix(m.Content, "[系统]") && strings.TrimSpace(m.Content) != "" {
			lastUser = m
			break
		}
	}
	var finalAssistant *Message
	for i := len(messages) - 1; i >= 0; i-- {
		m := &messages[i]
		if m.Role == "assistant" && len(m.ToolCalls) == 0 && m.Content != "" {
			finalAssistant = m
			break
		}
	}
	lastContent := ""
	if len(out) > 0 {
		lastContent = out[len(out)-1].Content
	}
	if lastUser != nil && finalAssistant != nil && lastContent != finalAssistant.Content {
		out = append(out, *lastUser, *finalAssistant)
	}
	if len(out) > 20 {
		out = out[len(out)-20:]
	}
	return out
}

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

// pickModelFile 按档位挑模型：深度档优先 7B+，快速档优先 qwen3 > 4b > 3b。
func (a *App) pickModelFile(cfg LLMConfig, tier string) string {
	models, err := a.llama.Models()
	if err != nil || len(models) == 0 {
		return cfg.ModelFile
	}
	bySize := SortModelsBySizeDesc(models)
	big := ""
	for _, m := range bySize {
		l := strings.ToLower(m.File)
		if strings.Contains(l, "7b") || strings.Contains(l, "8b") || strings.Contains(l, "14b") || strings.Contains(l, "32b") {
			big = m.File
			break
		}
	}
	if big == "" {
		big = bySize[0].File
	}
	notBig := func(f string) bool { return f != big }

	small := ""
	for _, m := range models {
		if strings.Contains(strings.ToLower(m.File), "qwen3") && notBig(m.File) {
			small = m.File
			break
		}
	}
	if small == "" {
		for _, m := range models {
			if strings.Contains(strings.ToLower(m.File), "4b") && notBig(m.File) {
				small = m.File
				break
			}
		}
	}
	if small == "" {
		for _, m := range models {
			l := strings.ToLower(m.File)
			if (strings.Contains(l, "3b") || strings.Contains(l, "1.5b") || strings.Contains(l, "1b")) && notBig(m.File) {
				small = m.File
				break
			}
		}
	}
	if small == "" {
		small = bySize[len(bySize)-1].File
	}

	if tier == "deep" {
		return big
	}
	return small
}

func (a *App) chat(cfg LLMConfig, messages []Message, tools []map[string]any) (*LReply, error) {
	switch cfg.Provider {
	case "demo":
		return DemoChat(messages), nil
	case "llamaserver", "":
		return a.llama.Chat(cfg, messages, tools)
	}
	return nil, fmt.Errorf("未知的模型 provider: %s", cfg.Provider)
}

func (a *App) runAgentTurn(in turnInput) (*TurnResult, error) {
	cfg := a.cfg.Load()
	var conn *Connection
	for i := range cfg.Connections {
		if cfg.Connections[i].ID == in.ConnectionID {
			conn = &cfg.Connections[i]
			break
		}
	}
	if conn == nil {
		return nil, errors.New("数据库连接不存在或已被删除")
	}
	mode := conn.Mode
	if mode == "" {
		mode = "readonly"
	}

	// ---------- 复杂度路由 ----------
	routeText := in.UserMessage
	if routeText == "" && in.PendingConfirm != nil {
		routeText = "继续"
	}
	tier := assessComplexity(routeText)
	routedModel := cfg.LLM.ModelFile
	if cfg.LLM.Provider == "llamaserver" {
		routedModel = a.pickModelFile(cfg.LLM, tier)
	}
	llmCfg := cfg.LLM
	llmCfg.ModelFile = routedModel

	// ---------- Schema 前置注入（服务端直取，不经过 LLM） ----------
	schemaCompact := compactSchema{Tables: []compactTable{}}
	if schema, err := a.getSchema(*conn); err == nil {
		for _, t := range schema.Tables {
			ct := compactTable{Name: t.Name, Type: t.Type, Columns: make([]compactColumn, 0, len(t.Columns))}
			for _, c := range t.Columns {
				ct.Columns = append(ct.Columns, compactColumn{Name: c.Name, Type: c.Type, PK: c.PK})
			}
			schemaCompact.Tables = append(schemaCompact.Tables, ct)
		}
	} else {
		schemaCompact.Error = err.Error()
	}
	schemaJSON, _ := json.Marshal(schemaCompact)

	modeLabel := "只读（仅允许查询）"
	if mode == "readwrite" {
		modeLabel = "读写（允许写操作）"
	}
	connInfo := fmt.Sprintf("【当前数据库连接】类型: %s | 名称: %s | 权限模式: %s | %s\n【数据库表结构】%s",
		conn.Type, conn.Name, modeLabel, describeTarget(*conn), string(schemaJSON))

	prefix := systemPrompt
	if tier == "deep" {
		prefix += deepSuffix
	}
	messages := []Message{
		{Role: "system", Content: prefix},
		{Role: "system", Content: connInfo},
	}
	messages = append(messages, in.History...)
	if in.UserMessage != "" {
		messages = append(messages, Message{Role: "user", Content: in.UserMessage})
	}

	tierLabel := "3B 快速"
	if tier == "deep" {
		tierLabel = "7B 深度分析"
	}
	trace := []TraceItem{{
		Type:  "info",
		Title: "Schema 前置注入",
		Payload: fmt.Sprintf("%d 张表（跳过 get_schema 轮次）· 模型路由: %s",
			len(schemaCompact.Tables), tierLabel),
	}}

	// ---------- 处理待确认的写操作 ----------
	if in.PendingConfirm != nil {
		sqlText := in.PendingConfirm.SQL
		verdict := GuardCheck(sqlText, mode, false)
		if in.PendingConfirm.Decision == "approve" && verdict.Allowed {
			trace = append(trace, TraceItem{Type: "sql", Title: "用户已确认，执行写操作", SQL: sqlText})
			result, err := a.execute(*conn, sqlText, mode == "readonly")
			if err == nil {
				trace = append(trace, TraceItem{Type: "result", Title: "执行成功", Payload: summarizeResult(result)})
				ack := fmt.Sprintf("用户已批准并成功执行了 SQL：\n```sql\n%s\n```\n受影响行数：%d。请向用户简要确认结果。", sqlText, result.RowCount)
				messages = append(messages, Message{Role: "user", Content: "[系统] " + ack})
			} else {
				trace = append(trace, TraceItem{Type: "error", Title: "执行失败", Payload: err.Error()})
				messages = append(messages, Message{Role: "user", Content: "[系统] 用户批准的 SQL 执行失败：" + err.Error()})
			}
		} else {
			trace = append(trace, TraceItem{Type: "info", Title: "用户拒绝", Payload: "已放弃执行：" + truncateRunes(sqlText, 120)})
			messages = append(messages, Message{Role: "user", Content: "[系统] 用户拒绝了这次写操作，请告知用户操作已取消，并询问是否调整方案。"})
		}
	}

	// ---------- Agent 主循环 ----------
	maxSteps := cfg.LLM.MaxSteps
	if maxSteps <= 0 {
		maxSteps = 8
	}
	activeTools := tools
	if tier != "deep" {
		activeTools = make([]map[string]any, 0, len(tools)+1)
		activeTools = append(activeTools, tools...)
		activeTools = append(activeTools, schemaTool)
	}

	var finalText *string
	executedWrites := []string{}
	// 单轮最长耗时保护：模型/客户端异常时不至于永久挂住任务
	for step := 1; step <= maxSteps; step++ {
		if in.Progress != nil {
			in.Progress.SetText("")
			in.Progress.SetPhase("thinking")
		}
		reply, err := a.chat(llmCfg, messages, activeTools)
		if err != nil {
			return nil, err
		}

		if len(reply.ToolCalls) > 0 {
			asst := Message{Role: "assistant", Content: reply.Content}
			for _, tc := range reply.ToolCalls {
				asst.ToolCalls = append(asst.ToolCalls, ToolCallOut{
					ID: tc.ID, Type: "function",
					Function: ToolCallFunction{Name: tc.Name, Arguments: tc.Arguments},
				})
			}
			messages = append(messages, asst)

			for _, call := range reply.ToolCalls {
				switch call.Name {
				case "get_schema":
					trace = append(trace, TraceItem{Type: "info", Title: "Schema 已前置注入（缓存返回）", Payload: "无需重复获取"})
					messages = append(messages, Message{Role: "tool", ToolCallID: call.ID, Content: string(schemaJSON)})

				case "run_sql":
					var args struct {
						SQL    string `json:"sql"`
						Reason string `json:"reason"`
					}
					_ = json.Unmarshal([]byte(call.Arguments), &args)

					verdict := GuardCheck(args.SQL, mode, cfg.Security.ConfirmWrites)
					if !verdict.Allowed {
						trace = append(trace, TraceItem{Type: "blocked", Title: "权限守卫拦截",
							Payload: map[string]any{"sql": args.SQL, "reason": verdict.Reason}})
						messages = append(messages, Message{Role: "tool", ToolCallID: call.ID,
							Content: "[守卫拦截] " + verdict.Reason + "。请调整 SQL 或告知用户权限不足。"})
						continue
					}
					if verdict.NeedsConfirm {
						trace = append(trace, TraceItem{Type: "confirm", Title: "等待用户确认",
							Payload: map[string]any{"sql": args.SQL, "reason": args.Reason, "verbs": verdict.Verbs}})
						return &TurnResult{
							Status:  "needs_confirmation",
							SQL:     args.SQL,
							Reason:  args.Reason,
							Verbs:   verdict.Verbs,
							Trace:   trace,
							History: buildHistory(messages, in.History),
						}, nil
					}

					trace = append(trace, TraceItem{Type: "sql", Title: "执行 SQL", SQL: args.SQL, Reason: args.Reason})
					if in.Progress != nil {
						in.Progress.SetPhase("run_sql")
					}
					result, err := a.execute(*conn, args.SQL, mode == "readonly")
					if err != nil {
						trace = append(trace, TraceItem{Type: "error", Title: "执行失败", Payload: err.Error()})
						messages = append(messages, Message{Role: "tool", ToolCallID: call.ID,
							Content: "[SQL 错误] " + err.Error() + "。请修正后重试或向用户说明。"})
						continue
					}
					summary := summarizeResult(result)
					trace = append(trace, TraceItem{Type: "result", Title: "执行成功", Payload: summary})
					if verdict.Kind != "query" {
						executedWrites = append(executedWrites, args.SQL)
					}
					payload, _ := json.Marshal(summary)
					messages = append(messages, Message{Role: "tool", ToolCallID: call.ID, Content: string(payload)})

				default:
					messages = append(messages, Message{Role: "tool", ToolCallID: call.ID, Content: "未知工具: " + call.Name})
				}
			}
			continue
		}

		text := reply.Content
		finalText = &text
		break
	}

	if finalText == nil {
		msg := "（达到单次任务最大步数限制，已停止。可以让我继续，或把需求拆小一些。）"
		finalText = &msg
	}

	modelName := routedModel
	if modelName != "" {
		modelName = filepath.Base(modelName)
	}
	return &TurnResult{
		Status:         "done",
		Answer:         *finalText,
		Trace:          trace,
		ExecutedWrites: executedWrites,
		History:        buildHistory(messages, in.History),
		Meta:           map[string]any{"tier": tier, "modelFile": modelName},
	}, nil
}
