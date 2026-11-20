package main

import "testing"

// 与 scripts/smoke-test.mjs 第 [1] 节的断言一一对应，确保 Go 移植没有改变语义。
func TestGuardParity(t *testing.T) {
	cases := []struct {
		name         string
		sql          string
		mode         string
		confirm      bool
		allowed      bool
		needsConfirm bool
		stmts        int
	}{
		{"只读放行 SELECT", "SELECT * FROM users", "readonly", true, true, false, 1},
		{"只读拦截 INSERT", "INSERT INTO logs VALUES ('a');", "readonly", true, false, false, 1},
		{"读写放行写语句但要求确认", "UPDATE t SET a=1; DELETE FROM t;", "readwrite", true, true, true, 2},
		{"DROP TABLE 需确认", "DROP TABLE users", "readwrite", true, true, true, 1},
		{"DROP DATABASE 始终拦截", "DROP DATABASE app", "readwrite", true, false, false, 1},
		{"GRANT 始终拦截", "GRANT ALL ON *.* TO x", "readwrite", true, false, false, 1},
		{"字符串内分号不切分", "SELECT * FROM t WHERE name = 'a;b'; DELETE FROM t", "readwrite", true, true, true, 2},
		{"CTE 查询放行", "WITH c AS (SELECT 1) SELECT * FROM c", "readonly", true, true, false, 1},
		{"CTE 写语句只读拦截", "WITH c AS (SELECT 1) DELETE FROM t", "readonly", true, false, false, 1},
		{"字符串内换行注入不切分", "SELECT '\n; DELETE FROM t' ", "readonly", true, true, false, 1},
		{"PRAGMA 读放行", "PRAGMA table_info(t)", "readonly", true, true, false, 1},
		{"PRAGMA 写只读拦截", "PRAGMA journal_mode = DELETE", "readonly", true, false, false, 1},
		{"ALTER DROP COLUMN 需确认", "ALTER TABLE t DROP COLUMN a", "readwrite", true, true, true, 1},
		{"前导注释语句放行", "-- comment\nSELECT 1", "readonly", true, true, false, 1},
		{"空 SQL 拒绝", "   ", "readonly", true, false, false, 0},
		{"未知语句拦截", "FOOBAR baz", "readonly", true, false, false, 1},
	}

	for _, c := range cases {
		got := GuardCheck(c.sql, c.mode, c.confirm)
		if got.Allowed != c.allowed {
			t.Errorf("%s: allowed = %v, want %v (%s)", c.name, got.Allowed, c.allowed, got.Reason)
		}
		if got.NeedsConfirm != c.needsConfirm {
			t.Errorf("%s: needsConfirm = %v, want %v", c.name, got.NeedsConfirm, c.needsConfirm)
		}
		if len(got.Statements) != c.stmts {
			t.Errorf("%s: statements = %d, want %d (%q)", c.name, len(got.Statements), c.stmts, got.Statements)
		}
	}
}

func TestSplitStatementsQuoting(t *testing.T) {
	cases := []struct {
		sql  string
		want []string
	}{
		{"SELECT 1; SELECT 2", []string{"SELECT 1", "SELECT 2"}},
		{"SELECT \"a;b\" FROM t", []string{"SELECT \"a;b\" FROM t"}},
		{"SELECT `a;b` FROM t", []string{"SELECT `a;b` FROM t"}},
		{"SELECT [a;b] FROM t", []string{"SELECT [a;b] FROM t"}},
		{"SELECT 1 /* ; */ ; SELECT 2", []string{"SELECT 1 /* ; */", "SELECT 2"}},
		{"SELECT 1 -- ;\n; SELECT 2", []string{"SELECT 1 -- ;", "SELECT 2"}},
		{"SELECT 'it''s; ok'", []string{"SELECT 'it''s; ok'"}},
	}
	for _, c := range cases {
		got := SplitStatements(c.sql)
		if len(got) != len(c.want) {
			t.Fatalf("%q: got %d statements %q, want %q", c.sql, len(got), got, c.want)
		}
		for i := range got {
			if got[i] != c.want[i] {
				t.Errorf("%q: statement %d = %q, want %q", c.sql, i, got[i], c.want[i])
			}
		}
	}
}
