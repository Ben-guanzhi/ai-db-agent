package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 超过上限的结果必须截断，并如实告诉调用方「还有更多行」。
func TestQueryRowsCapsResult(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cap.sqlite")
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	conn := Connection{Type: "sqlite", Database: path, Mode: "readonly"}
	sqlText := fmt.Sprintf(
		"WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x < %d) SELECT x FROM seq",
		maxResultRows+500,
	)
	res, err := sqliteExecute(conn, sqlText, true)
	if err != nil {
		t.Fatalf("查询失败: %v", err)
	}
	if len(res.Rows) != maxResultRows || res.RowCount != maxResultRows {
		t.Fatalf("结果未被截断: rows=%d rowCount=%d", len(res.Rows), res.RowCount)
	}
	if !res.Truncated {
		t.Fatal("被截断的结果必须带 truncated 标记")
	}

	small, err := sqliteExecute(conn, "SELECT 1 AS n", true)
	if err != nil {
		t.Fatalf("查询失败: %v", err)
	}
	if len(small.Rows) != 1 || small.Truncated {
		t.Fatalf("小结果不应标记截断: rows=%d truncated=%v", len(small.Rows), small.Truncated)
	}
}

func TestQueryErrTextTimeout(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
	defer cancel()
	<-ctx.Done()

	for _, err := range []error{context.DeadlineExceeded, context.Canceled} {
		// 有的驱动把超时包成 Canceled，ctx 已经过期时同样要翻译。
		if got := queryErrText(err, ctx); got == nil || !strings.Contains(got.Error(), "超时") {
			t.Fatalf("超时错误应翻译成中文提示（%v）: %v", err, got)
		}
	}

	// 非超时错误保持原文，避免把驱动细节吞掉。
	raw := fmt.Errorf("Error 1146 (42S02): Table 'x.y' doesn't exist")
	if got := queryErrText(raw, context.Background()); got == nil || got.Error() != raw.Error() {
		t.Fatalf("普通错误被改写: %v", got)
	}
}
