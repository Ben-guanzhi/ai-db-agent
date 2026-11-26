package main

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite" // 纯 Go SQLite 驱动，无需 cgo
)

type QueryResult struct {
	Rows     []map[string]any `json:"rows"`
	RowCount int              `json:"rowCount"`
	Fields   []string         `json:"fields"`
	Changes  *int64           `json:"changes,omitempty"`
	// Truncated 表示结果超过 maxResultRows 被截断（RowCount 是实际返回行数）。
	Truncated bool `json:"truncated,omitempty"`
}

type ColumnDef struct {
	Name     string `json:"name"`
	Type     string `json:"type"`
	Nullable bool   `json:"nullable"`
	PK       bool   `json:"pk"`
	Default  any    `json:"default"`
}

type TableDef struct {
	Name     string      `json:"name"`
	Type     string      `json:"type"`
	Columns  []ColumnDef `json:"columns"`
	RowCount *int64      `json:"rowCount"`
	DDL      string      `json:"ddl"`
}

type SchemaResult struct {
	Tables []TableDef `json:"tables"`
	Views  []string   `json:"views"`
}

func sqliteDSN(path string, readonly bool) string {
	if path == ":memory:" {
		return "file::memory:"
	}
	dsn := "file:" + filepath.ToSlash(path)
	if readonly {
		dsn += "?mode=ro"
	}
	return dsn
}

func openSQLite(path string, readonly bool) (*sql.DB, error) {
	if path == "" {
		return nil, fmt.Errorf("SQLite 数据库文件路径为空")
	}
	db, err := sql.Open("sqlite", sqliteDSN(path, readonly))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // 单连接：PRAGMA 会话设置才可靠
	return db, nil
}

func sqliteTestConnection(conn Connection) map[string]any {
	file := conn.Database
	if file == "" {
		return map[string]any{"ok": false, "error": "请填写 SQLite 数据库文件路径"}
	}
	if file != ":memory:" {
		if _, err := os.Stat(file); err != nil {
			return map[string]any{"ok": false, "error": "数据库文件不存在: " + file}
		}
	}
	db, err := openSQLite(file, true)
	if err != nil {
		return map[string]any{"ok": false, "error": err.Error()}
	}
	defer db.Close()
	if err := db.Ping(); err != nil {
		return map[string]any{"ok": false, "error": err.Error()}
	}
	return map[string]any{"ok": true, "info": map[string]any{"file": file}}
}

func isQuerySQL(trimmed string) bool {
	upper := strings.ToUpper(trimmed)
	for _, kw := range []string{"SELECT", "WITH", "EXPLAIN", "PRAGMA", "SHOW", "VALUES", "TABLE"} {
		if strings.HasPrefix(upper, kw) {
			return true
		}
	}
	return false
}

// sqliteExecute 执行 SQL；只读连接额外设置会话级 PRAGMA query_only（纵深防御）。
func sqliteExecute(conn Connection, sqlText string, forceReadOnly bool) (*QueryResult, error) {
	readonly := forceReadOnly || conn.Mode == "readonly"
	db, err := openSQLite(conn.Database, readonly)
	if err != nil {
		return nil, err
	}
	defer db.Close()

	ctx, cancel := queryContext()
	defer cancel()
	c, err := db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer c.Close()

	if readonly {
		if _, err := c.ExecContext(ctx, "PRAGMA query_only = ON"); err != nil {
			return nil, err
		}
	}

	trimmed := strings.TrimSpace(sqlText)
	if isQuerySQL(trimmed) {
		res, err := queryRows(ctx, c, trimmed)
		return res, queryErrText(err, ctx)
	}

	var before, after int64
	_ = c.QueryRowContext(ctx, "SELECT total_changes() AS n").Scan(&before)
	if _, err := c.ExecContext(ctx, trimmed); err != nil {
		return nil, queryErrText(err, ctx)
	}
	_ = c.QueryRowContext(ctx, "SELECT total_changes() AS n").Scan(&after)
	changes := after - before
	return &QueryResult{Rows: []map[string]any{}, RowCount: int(changes), Fields: []string{}, Changes: &changes}, nil
}

func queryRows(ctx context.Context, c *sql.Conn, sqlText string) (*QueryResult, error) {
	rows, err := c.QueryContext(ctx, sqlText)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, 16)
	truncated := false
	for rows.Next() {
		// rows.Next() 已经说明还有行，不再扫描：读到上限即认定为截断。
		if len(out) >= maxResultRows {
			truncated = true
			break
		}
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		m := make(map[string]any, len(cols))
		for i, v := range vals {
			if b, ok := v.([]byte); ok {
				m[cols[i]] = string(b)
			} else {
				m[cols[i]] = v
			}
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	fields := cols
	if len(out) == 0 {
		fields = []string{}
	}
	return &QueryResult{Rows: out, RowCount: len(out), Fields: fields, Truncated: truncated}, nil
}

func quoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

func sqliteGetSchema(conn Connection) (*SchemaResult, error) {
	db, err := openSQLite(conn.Database, false)
	if err != nil {
		return nil, err
	}
	defer db.Close()

	ctx := context.Background()
	c, err := db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer c.Close()

	rows, err := c.QueryContext(ctx,
		`SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name`)
	if err != nil {
		return nil, err
	}
	type rawTable struct{ name, typ string }
	raw := []rawTable{}
	for rows.Next() {
		var rt rawTable
		if err := rows.Scan(&rt.name, &rt.typ); err != nil {
			rows.Close()
			return nil, err
		}
		raw = append(raw, rt)
	}
	rows.Close()

	result := &SchemaResult{Tables: make([]TableDef, 0, len(raw)), Views: []string{}}
	for _, rt := range raw {
		cols := []ColumnDef{}
		crows, err := c.QueryContext(ctx, "PRAGMA table_info("+quoteIdent(rt.name)+")")
		if err != nil {
			return nil, err
		}
		for crows.Next() {
			var (
				cid        int
				name, typ  string
				notNull    int
				dflt       sql.NullString
				pk         int
			)
			if err := crows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
				crows.Close()
				return nil, err
			}
			var def any
			if dflt.Valid {
				def = dflt.String
			}
			cols = append(cols, ColumnDef{Name: name, Type: typ, Nullable: notNull == 0, PK: pk != 0, Default: def})
		}
		crows.Close()

		var ddl sql.NullString
		_ = c.QueryRowContext(ctx, `SELECT sql FROM sqlite_master WHERE name = ?`, rt.name).Scan(&ddl)

		var count int64
		rowCount := (*int64)(nil)
		if err := c.QueryRowContext(ctx, "SELECT COUNT(*) AS n FROM "+quoteIdent(rt.name)).Scan(&count); err == nil {
			rowCount = &count
		}

		result.Tables = append(result.Tables, TableDef{
			Name: rt.name, Type: rt.typ, Columns: cols, RowCount: rowCount, DDL: ddl.String,
		})
		if rt.typ == "view" {
			result.Views = append(result.Views, rt.name)
		}
	}
	return result, nil
}
