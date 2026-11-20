package main

import (
	"regexp"
	"strings"
	"unicode"
)

// SQL 权限守卫：server/db/guard.js 的 Go 移植，行为必须与 JS 版逐条一致。

const (
	kindQuery   = "query"
	kindWrite   = "write"
	kindDDL     = "ddl"
	kindSession = "session"
	kindBlocked = "blocked"
	kindUnknown = "unknown"
)

// SplitStatements 把 SQL 文本切成单条语句：感知引号（' " ` [ ]）与注释（-- # /* */）。
func SplitStatements(sql string) []string {
	stmts := make([]string, 0, 4)
	var cur strings.Builder
	state := "normal"
	push := func() {
		s := strings.TrimSpace(cur.String())
		if s != "" {
			stmts = append(stmts, s)
		}
		cur.Reset()
	}

	for i := 0; i < len(sql); i++ {
		c := sql[i]
		var n byte
		if i+1 < len(sql) {
			n = sql[i+1]
		}
		switch state {
		case "normal":
			switch {
			case c == '-' && n == '-':
				state = "line"
				cur.WriteByte(c)
				cur.WriteByte(n)
				i++
			case c == '#':
				state = "line"
				cur.WriteByte(c)
			case c == '/' && n == '*':
				state = "block"
				cur.WriteByte(c)
				cur.WriteByte(n)
				i++
			case c == '\'':
				state = "squote"
				cur.WriteByte(c)
			case c == '"':
				state = "dquote"
				cur.WriteByte(c)
			case c == '`':
				state = "backtick"
				cur.WriteByte(c)
			case c == '[':
				state = "bracket"
				cur.WriteByte(c)
			case c == ';':
				push()
			default:
				cur.WriteByte(c)
			}
		case "line":
			if c == '\n' {
				state = "normal"
			}
			cur.WriteByte(c)
		case "block":
			if c == '*' && n == '/' {
				state = "normal"
				cur.WriteByte(c)
				cur.WriteByte(n)
				i++
			} else {
				cur.WriteByte(c)
			}
		case "squote":
			if c == '\'' && n == '\'' {
				cur.WriteString("''")
				i++
			} else if c == '\\' {
				cur.WriteByte(c)
				if i+1 < len(sql) {
					cur.WriteByte(n)
					i++
				}
			} else if c == '\'' {
				state = "normal"
				cur.WriteByte(c)
			} else {
				cur.WriteByte(c)
			}
		case "dquote":
			if c == '"' && n == '"' {
				cur.WriteString(`""`)
				i++
			} else if c == '"' {
				state = "normal"
				cur.WriteByte(c)
			} else {
				cur.WriteByte(c)
			}
		case "backtick":
			if c == '`' {
				state = "normal"
			}
			cur.WriteByte(c)
		case "bracket":
			if c == ']' {
				state = "normal"
			}
			cur.WriteByte(c)
		}
	}
	push()
	return stmts
}

// StripLeadingComments 去掉语句开头所有注释，返回裸语句。
func StripLeadingComments(stmt string) string {
	s := strings.TrimLeftFunc(stmt, unicode.IsSpace)
	for {
		switch {
		case strings.HasPrefix(s, "--"), strings.HasPrefix(s, "#"):
			if i := strings.IndexByte(s, '\n'); i >= 0 {
				s = s[i+1:]
			} else {
				s = ""
			}
		case strings.HasPrefix(s, "/*"):
			if i := strings.Index(s, "*/"); i >= 0 {
				s = s[i+2:]
			} else {
				s = ""
			}
		default:
			return s
		}
		s = strings.TrimLeftFunc(s, unicode.IsSpace)
	}
}

var (
	reFirstWord    = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*`)
	rePragmaHead   = regexp.MustCompile(`(?i)^(\s*PRAGMA\s+\w+)`)
	reDropDBSchema = regexp.MustCompile(`(?i)\bDROP\s+(DATABASE|SCHEMA)\b`)
	reAlterDrop    = regexp.MustCompile(`(?i)\bDROP\s+(COLUMN|CONSTRAINT|INDEX|KEY)\b`)
)

var (
	queryKeywords = map[string]bool{"SELECT": true, "TABLE": true, "VALUES": true}
	dmlKeywords   = map[string]bool{
		"INSERT": true, "UPDATE": true, "DELETE": true, "MERGE": true, "REPLACE": true,
		"LOAD": true, "CALL": true, "EXEC": true, "EXECUTE": true,
	}
	ddlKeywords = map[string]bool{
		"CREATE": true, "ALTER": true, "DROP": true, "TRUNCATE": true,
		"RENAME": true, "COMMENT": true, "VACUUM": true, "ANALYZE": true,
	}
	alwaysBlocked = map[string]bool{"GRANT": true, "REVOKE": true}
)

func isWordByte(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_'
}

// ClassifyOne 对单条（裸）语句分类，返回 verb、kind、destructive。
func ClassifyOne(stmt string) (verb string, kind string, destructive bool) {
	bare := StripLeadingComments(stmt)
	first := strings.ToUpper(reFirstWord.FindString(bare))

	// WITH (CTE)：扫描最外层的主操作关键字
	if first == "WITH" {
		verbs := []string{}
		depth := 0
		var word strings.Builder
		flush := func() {
			w := word.String()
			word.Reset()
			if w != "" && (queryKeywords[w] || dmlKeywords[w]) {
				verbs = append(verbs, w)
			}
		}
		for i := 0; i < len(bare); i++ {
			c := bare[i]
			switch {
			case c == '(':
				depth++
			case c == ')':
				depth--
			case depth > 0:
			case isWordByte(c):
				if c >= 'a' && c <= 'z' {
					c -= 32
				}
				word.WriteByte(c)
			default:
				flush()
			}
		}
		flush()
		v := "WITH"
		if len(verbs) > 0 {
			v = verbs[len(verbs)-1]
		}
		if queryKeywords[v] {
			return v, kindQuery, false
		}
		return v, kindWrite, false
	}

	// PRAGMA：带 = 或写值的是写操作
	if first == "PRAGMA" {
		rest := rePragmaHead.ReplaceAllString(bare, "")
		if strings.Contains(rest, "=") {
			return "PRAGMA", kindWrite, false
		}
		return "PRAGMA", kindQuery, false
	}

	if alwaysBlocked[first] {
		return first, kindBlocked, true
	}

	if first == "DROP" {
		if reDropDBSchema.MatchString(bare) {
			return "DROP", kindBlocked, true
		}
		return "DROP", kindDDL, true
	}
	if first == "TRUNCATE" {
		return "TRUNCATE", kindDDL, true
	}
	if first == "ALTER" && reAlterDrop.MatchString(bare) {
		return "ALTER", kindDDL, true
	}

	if queryKeywords[first] {
		return first, kindQuery, false
	}
	switch first {
	case "SHOW", "DESCRIBE", "DESC", "EXPLAIN":
		return first, kindQuery, false
	case "USE", "SET":
		return first, kindSession, false
	}
	if dmlKeywords[first] {
		return first, kindWrite, false
	}
	if ddlKeywords[first] {
		return first, kindDDL, false
	}
	if first == "" {
		return "?", kindUnknown, false
	}
	return first, kindUnknown, false
}

type CheckResult struct {
	Allowed      bool     `json:"allowed"`
	NeedsConfirm bool     `json:"needsConfirm"`
	Kind         string   `json:"kind"`
	Verbs        []string `json:"verbs"`
	Reason       string   `json:"reason"`
	Statements   []string `json:"statements"`
}

// GuardCheck 对整个 SQL 文本做守卫检查。
// mode: readonly | readwrite；confirmWrites: 读写模式下写操作是否需要用户确认。
func GuardCheck(sql, mode string, confirmWrites bool) CheckResult {
	statements := SplitStatements(sql)
	if len(statements) == 0 {
		return CheckResult{Kind: kindUnknown, Verbs: []string{}, Reason: "SQL 为空", Statements: statements}
	}

	verbs := make([]string, 0, len(statements))
	kind := kindQuery
	needsConfirm := false

	for _, stmt := range statements {
		verb, k, destructive := ClassifyOne(stmt)
		verbs = append(verbs, verb)

		switch k {
		case kindBlocked:
			return CheckResult{Kind: kindBlocked, Verbs: verbs, Statements: statements,
				Reason: "语句被安全策略禁止：" + verb + "（GRANT/REVOKE/DROP DATABASE 等始终拦截）"}
		case kindUnknown:
			return CheckResult{Kind: kindUnknown, Verbs: verbs, Statements: statements,
				Reason: "无法识别的语句类型：" + verb + "，为安全起见已拦截"}
		}

		if mode == "readonly" && k != kindQuery && k != kindSession {
			return CheckResult{Kind: k, Verbs: verbs, Statements: statements,
				Reason: "只读模式禁止执行 " + verb + " 语句"}
		}

		if destructive {
			needsConfirm = true
		}
		if k != kindQuery {
			if kind == kindQuery {
				kind = k
			}
			if confirmWrites {
				needsConfirm = needsConfirm || k != kindSession
			}
		}
	}

	return CheckResult{Allowed: true, NeedsConfirm: needsConfirm, Kind: kind, Verbs: verbs, Statements: statements}
}
