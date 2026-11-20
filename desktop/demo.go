package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// 演示模式"模型"：server/llm/demo-agent.js 的 Go 移植。
// 无需本地大模型即可演示完整 Agent 工具调用流程（确定性规则引擎）。

var (
	usersTableHints = []string{"员工", "职员", "人员", "工资", "薪资", "薪"}
	projTableHints  = []string{"项目"}
	deptTableHints  = []string{"部门"}
)

type compactColumn struct {
	Name string `json:"name"`
	Type string `json:"type"`
	PK   bool   `json:"pk,omitempty"`
}

type compactTable struct {
	Name    string          `json:"name"`
	Type    string          `json:"type,omitempty"`
	Columns []compactColumn `json:"columns"`
}

type compactSchema struct {
	Tables []compactTable `json:"tables"`
	Error  string         `json:"error,omitempty"`
}

type resultSummary struct {
	RowCount    int              `json:"rowCount"`
	Changes     *int64           `json:"changes,omitempty"`
	Fields      []string         `json:"fields"`
	RowsPreview []map[string]any `json:"rowsPreview"`
	Truncated   bool             `json:"truncated"`
}

var (
	reAvgSalary  = regexp.MustCompile(`平均.*(薪|工资|薪)|薪资.*平均|工资.*平均`)
	reCount      = regexp.MustCompile(`(人数|多少|数量|几个|几名)`)
	rePerDept    = regexp.MustCompile(`(部门|每个|各)`)
	reTopSalary  = regexp.MustCompile(`(?i)(最高|排名|top|前三|前3)`)
	reSalaryWord = regexp.MustCompile(`(薪|工资)`)
	reListTables = regexp.MustCompile(`(哪些表|有什么表|所有表|表列表)`)
	reInsert     = regexp.MustCompile(`(插入|新增|添加|录入)`)
	reUpdate     = regexp.MustCompile(`(涨薪|调整.*薪|更新|修改)`)
	reDelete     = regexp.MustCompile(`(删除|清空|移除)`)
)

func lastRealUser(messages []Message) string {
	for i := len(messages) - 1; i >= 0; i-- {
		m := messages[i]
		if m.Role == "user" && !strings.HasPrefix(m.Content, "[系统]") {
			return m.Content
		}
	}
	return ""
}

func tableExists(s *compactSchema, name string) bool {
	for _, t := range s.Tables {
		if t.Name == name {
			return true
		}
	}
	return false
}

func pickTable(s *compactSchema, text string) (compactTable, bool) {
	lower := strings.ToLower(text)
	for _, t := range s.Tables {
		if strings.Contains(lower, strings.ToLower(t.Name)) {
			return t, true
		}
	}
	find := func(name string) (compactTable, bool) {
		for _, t := range s.Tables {
			if t.Name == name {
				return t, true
			}
		}
		return compactTable{}, false
	}
	containsAny := func(hints []string) bool {
		for _, k := range hints {
			if strings.Contains(text, k) {
				return true
			}
		}
		return false
	}
	if containsAny(usersTableHints) {
		if t, ok := find("employees"); ok {
			return t, true
		}
	}
	if containsAny(projTableHints) {
		if t, ok := find("projects"); ok {
			return t, true
		}
	}
	if containsAny(deptTableHints) {
		if t, ok := find("departments"); ok {
			return t, true
		}
	}
	if t, ok := find("employees"); ok {
		return t, true
	}
	if len(s.Tables) > 0 {
		return s.Tables[0], true
	}
	return compactTable{}, false
}

// genSQLFor 返回 (sql, reason, ok)；ok=false 表示直接用表结构回答。
func genSQLFor(text string, s *compactSchema) (string, string, bool) {
	t, ok := pickTable(s, text)
	table := "employees"
	if ok {
		table = t.Name
	}

	if reAvgSalary.MatchString(text) {
		if tableExists(s, "employees") && tableExists(s, "departments") {
			return "SELECT d.name AS 部门, COUNT(*) AS 人数, ROUND(AVG(e.salary), 2) AS 平均薪资\n" +
				"FROM employees e JOIN departments d ON d.id = e.department_id\n" +
				"GROUP BY d.name ORDER BY 平均薪资 DESC;", "统计各部门平均薪资", true
		}
		return fmt.Sprintf("SELECT ROUND(AVG(salary), 2) AS 平均薪资 FROM %s;", table), "统计平均薪资", true
	}
	if reCount.MatchString(text) {
		if rePerDept.MatchString(text) && tableExists(s, "employees") {
			return "SELECT d.name AS 部门, COUNT(*) AS 人数 FROM employees e JOIN departments d ON d.id = e.department_id GROUP BY d.name ORDER BY 人数 DESC;", "统计各部门人数", true
		}
		return fmt.Sprintf("SELECT COUNT(*) AS 总数 FROM %s;", table), fmt.Sprintf("统计 %s 行数", table), true
	}
	if reTopSalary.MatchString(text) && reSalaryWord.MatchString(text) {
		return fmt.Sprintf("SELECT name AS 姓名, title AS 职位, salary AS 薪资 FROM %s ORDER BY salary DESC LIMIT 5;", table), "查询薪资最高的员工", true
	}
	if reListTables.MatchString(text) {
		return "", "", false
	}
	if reInsert.MatchString(text) {
		return "INSERT INTO departments (id, name, location) VALUES (5, '客服部', '广州');", "演示：新增一个部门", true
	}
	if reUpdate.MatchString(text) {
		return "UPDATE employees SET salary = salary * 1.1 WHERE department_id = 1;", "演示：研发部全员涨薪 10%", true
	}
	if reDelete.MatchString(text) {
		return "DELETE FROM employee_projects WHERE project_id = 5;", "演示：删除已取消项目的关联", true
	}
	return fmt.Sprintf("SELECT * FROM %s LIMIT 10;", table), fmt.Sprintf("浏览 %s 数据", table), true
}

func renderRows(rows []map[string]any, fields []string) string {
	if len(rows) == 0 {
		return "查询成功，但没有返回任何数据。"
	}
	header := "| " + strings.Join(fields, " | ") + " |"
	seps := make([]string, len(fields))
	for i := range seps {
		seps[i] = "---"
	}
	sep := "| " + strings.Join(seps, " | ") + " |"
	lines := make([]string, 0, len(rows))
	for _, r := range rows {
		cells := make([]string, len(fields))
		for i, f := range fields {
			v := r[f]
			if v == nil {
				cells[i] = ""
			} else {
				cells[i] = fmt.Sprint(v)
			}
		}
		lines = append(lines, "| "+strings.Join(cells, " | ")+" |")
	}
	return header + "\n" + sep + "\n" + strings.Join(lines, "\n")
}

// DemoChat 演示模式入口：与 Chat 同签名。
func DemoChat(messages []Message) *LReply {
	if len(messages) == 0 {
		return &LReply{Content: "请告诉我你想对数据库做什么，例如\"看看有哪些表\"、\"统计各部门平均薪资\"。"}
	}
	last := messages[len(messages)-1]

	// 阶段 1：收到用户消息
	if last.Role == "user" {
		if strings.HasPrefix(last.Content, "[系统]") {
			switch {
			case strings.Contains(last.Content, "执行失败"):
				return &LReply{Content: "很抱歉，这次写操作执行失败了。你可以检查一下 SQL 或表结构后让我重试。"}
			case strings.Contains(last.Content, "拒绝"):
				return &LReply{Content: "好的，这次写操作已按你的要求取消，数据没有任何改动。需要我调整方案再试，或者改用别的方式吗？"}
			}
			return &LReply{Content: "✅ 已按你的批准执行完成，数据已更新。还需要我做别的吗？"}
		}
		return &LReply{
			Content:   "好的，我先查看一下数据库结构。",
			ToolCalls: []LToolCall{{ID: fmt.Sprintf("demo_schema_%d", time.Now().UnixMilli()), Name: "get_schema", Arguments: "{}"}},
		}
	}

	// 阶段 2：收到工具结果
	if last.Role == "tool" {
		userText := lastRealUser(messages)

		if last.Name == "get_schema" || strings.Contains(last.ToolCallID, "schema") {
			if strings.Contains(last.Content, "[SQL 错误]") || strings.Contains(last.Content, "[守卫拦截]") {
				return &LReply{Content: "读取表结构时遇到问题：" + last.Content}
			}
			var schema compactSchema
			if err := json.Unmarshal([]byte(last.Content), &schema); err != nil {
				return &LReply{Content: "表结构解析失败，请检查数据库连接。"}
			}
			sqlText, reason, ok := genSQLFor(userText, &schema)
			if !ok {
				items := make([]string, 0, len(schema.Tables))
				for _, t := range schema.Tables {
					items = append(items, fmt.Sprintf("- **%s**（%d 列）", t.Name, len(t.Columns)))
				}
				return &LReply{Content: fmt.Sprintf("这个数据库共有 %d 张表/视图：\n\n%s\n\n需要我查哪张表的数据，直接说就行～", len(schema.Tables), strings.Join(items, "\n"))}
			}
			args, _ := json.Marshal(map[string]string{"sql": sqlText, "reason": reason})
			return &LReply{
				Content:   "已了解表结构，我来执行：" + reason,
				ToolCalls: []LToolCall{{ID: fmt.Sprintf("demo_sql_%d", time.Now().UnixMilli()), Name: "run_sql", Arguments: string(args)}},
			}
		}

		if last.Name == "run_sql" || strings.Contains(last.ToolCallID, "sql") {
			if strings.Contains(last.Content, "[SQL 错误]") || strings.Contains(last.Content, "[守卫拦截]") {
				return &LReply{Content: "执行遇到了问题：\n\n> " + last.Content + "\n\n你可以调整需求，或者检查连接权限设置后再试。"}
			}
			var r resultSummary
			if err := json.Unmarshal([]byte(last.Content), &r); err != nil {
				return &LReply{Content: "执行完成，但结果解析失败。"}
			}
			if len(r.Fields) > 0 && len(r.RowsPreview) > 0 {
				extra := ""
				if r.Truncated {
					extra = fmt.Sprintf("（结果较多，仅展示前 %d 条）", len(r.RowsPreview))
				}
				return &LReply{Content: fmt.Sprintf("查询完成，共 %d 条结果%s：\n\n%s\n\n需要我进一步分析或做其他操作吗？", r.RowCount, extra, renderRows(r.RowsPreview, r.Fields))}
			}
			changes := r.RowCount
			if r.Changes != nil {
				changes = int(*r.Changes)
			}
			return &LReply{Content: fmt.Sprintf("操作已执行成功，受影响行数：**%d**。还需要我做什么？", changes)}
		}
	}

	return &LReply{Content: "请告诉我你想对数据库做什么，例如\"看看有哪些表\"、\"统计各部门平均薪资\"。"}
}
