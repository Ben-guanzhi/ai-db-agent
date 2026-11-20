package main

import (
	"encoding/json"
	"regexp"
	"strings"
)

// 从模型正文中提取内联 JSON 工具调用的兜底逻辑（server/llm/tool-parse.js 移植）。

var (
	reFence   = regexp.MustCompile("(?s)```(?:json)?\\s*(.*?)```")
	reNameKey = regexp.MustCompile(`["']name["']\s*:`)
)

var knownTools = map[string]bool{"get_schema": true, "run_sql": true}

// ExtractInlineToolCalls 只在 name 与已知工具名匹配时才认定为工具调用，避免误伤普通回答。
func ExtractInlineToolCalls(content string) []LToolCall {
	found := make([]LToolCall, 0, 2)
	seen := map[string]bool{}

	pushSingle := func(v any) {
		obj, ok := v.(map[string]any)
		if !ok {
			return
		}
		name, _ := obj["name"].(string)
		var args any
		if fn, ok := obj["function"].(map[string]any); ok {
			if n, _ := fn["name"].(string); n != "" {
				name = n
			}
			args = fn["arguments"]
		}
		if args == nil {
			args = obj["arguments"]
		}
		if args == nil {
			args = obj["parameters"]
		}
		if name == "" || !knownTools[name] || args == nil {
			return
		}
		var argStr string
		if s, ok := args.(string); ok {
			argStr = s
		} else {
			b, _ := json.Marshal(args)
			argStr = string(b)
		}
		key := name + "::" + argStr
		if seen[key] {
			return
		}
		seen[key] = true
		found = append(found, LToolCall{Name: name, Arguments: argStr})
	}

	var pushParsed func(v any)
	pushParsed = func(v any) {
		switch t := v.(type) {
		case []any:
			for _, x := range t {
				pushSingle(x)
			}
		case map[string]any:
			pushSingle(t)
			if arr, ok := t["tool_calls"].([]any); ok {
				for _, tc := range arr {
					pushSingle(tc)
				}
			}
		}
	}

	candidates := []string{}
	for _, m := range reFence.FindAllStringSubmatch(content, -1) {
		if len(m) > 1 {
			candidates = append(candidates, strings.TrimSpace(m[1]))
		}
	}
	for _, loc := range reNameKey.FindAllStringIndex(content, -1) {
		brace := strings.LastIndex(content[:loc[0]], "{")
		if brace == -1 {
			continue
		}
		if raw, end, ok := balancedSlice(content, brace); ok && strings.Contains(raw, `"name"`) {
			candidates = append(candidates, raw)
			_ = end
		}
	}

	for _, c := range candidates {
		var parsed any
		if err := json.Unmarshal([]byte(c), &parsed); err != nil {
			continue
		}
		pushParsed(parsed)
	}
	return found
}

// balancedSlice 从 start 处的 { 开始做括号配对扫描（感知字符串转义）。
func balancedSlice(s string, start int) (string, int, bool) {
	depth := 0
	inStr := false
	esc := false
	for i := start; i < len(s); i++ {
		c := s[i]
		if inStr {
			if esc {
				esc = false
			} else if c == '\\' {
				esc = true
			} else if c == '"' {
				inStr = false
			}
			continue
		}
		if c == '"' {
			inStr = true
			continue
		}
		if c == '{' {
			depth++
		} else if c == '}' {
			depth--
			if depth == 0 {
				return s[start : i+1], i + 1, true
			}
		}
	}
	return "", 0, false
}
