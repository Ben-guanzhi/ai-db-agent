package main

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/go-sql-driver/mysql"
	_ "github.com/jackc/pgx/v5/stdlib"  // 注册 "pgx" 驱动（纯 Go）
	_ "github.com/microsoft/go-mssqldb" // 注册 "sqlserver" 驱动
)

// MySQL / PostgreSQL / SQL Server 驱动（server/db/drivers/*.js 的 Go 移植）。
// 全部为纯 Go 实现，Windows 上不需要 cgo。

const (
	netDialTimeout   = 8 * time.Second
	netSchemaTimeout = 30 * time.Second
)

func networkDriverName(t string) string {
	switch t {
	case "mysql":
		return "mysql"
	case "postgresql":
		return "pgx"
	case "mssql":
		return "sqlserver"
	}
	return ""
}

func netHost(c Connection) string {
	if c.Host != "" {
		return c.Host
	}
	return "127.0.0.1"
}

func netPort(c Connection) string {
	if c.Port != "" {
		return c.Port
	}
	switch c.Type {
	case "mysql":
		return "3306"
	case "postgresql":
		return "5432"
	case "mssql":
		return "1433"
	}
	return ""
}

// networkDSN 拼出各驱动的连接串。用驱动的结构化配置 / URL 而非手写字符串，
// 这样含 @ : / ? 或空格的密码不会把 DSN 拆坏。
func networkDSN(c Connection) (string, error) {
	addr := net.JoinHostPort(netHost(c), netPort(c))
	switch c.Type {
	case "mysql":
		mc := mysql.NewConfig()
		mc.User = c.User
		mc.Passwd = c.Password
		mc.Net = "tcp"
		mc.Addr = addr
		mc.DBName = c.Database
		mc.Timeout = netDialTimeout
		mc.MultiStatements = false
		// 服务端 character_set_client 可能是 latin1（MySQL 镜像常见配置），不显式协商
		// 字符集会把中文读成乱码；与 JS 版 mysql2 的默认 utf8mb4 保持一致。
		mc.Params = map[string]string{"charset": "utf8mb4"}
		return mc.FormatDSN(), nil
	case "postgresql":
		u := url.URL{
			Scheme: "postgres",
			User:   url.UserPassword(c.User, c.Password),
			Host:   addr,
			Path:   "/" + c.Database,
		}
		q := u.Query()
		q.Set("sslmode", "prefer")
		q.Set("connect_timeout", strconv.Itoa(int(netDialTimeout.Seconds())))
		u.RawQuery = q.Encode()
		return u.String(), nil
	case "mssql":
		u := url.URL{
			Scheme: "sqlserver",
			User:   url.UserPassword(c.User, c.Password),
			Host:   addr,
		}
		q := u.Query()
		db := c.Database
		if db == "" {
			db = "master"
		}
		q.Set("database", db)
		// 与 JS 版一致：本地/内网实例多为自签证书，默认不强制加密。
		q.Set("encrypt", "disable")
		q.Set("dial timeout", strconv.Itoa(int(netDialTimeout.Seconds())))
		u.RawQuery = q.Encode()
		return u.String(), nil
	}
	return "", fmt.Errorf("不支持的数据库类型: %s", c.Type)
}

func openNetwork(c Connection) (*sql.DB, error) {
	name := networkDriverName(c.Type)
	if name == "" {
		return nil, fmt.Errorf("不支持的数据库类型: %s", c.Type)
	}
	dsn, err := networkDSN(c)
	if err != nil {
		return nil, err
	}
	db, err := sql.Open(name, dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(2)
	db.SetConnMaxLifetime(5 * time.Minute)
	return db, nil
}

// enforceReadOnlySession 在连接会话上开启只读，作为语句守卫（guard.go）之外的纵深防御。
// SQLite 用 PRAGMA query_only，MySQL/PG 有会话级开关，SQL Server 没有等价物。
func enforceReadOnlySession(ctx context.Context, conn *sql.Conn, typ string) error {
	var stmt string
	switch typ {
	case "mysql":
		stmt = "SET SESSION TRANSACTION READ ONLY"
	case "postgresql":
		stmt = "SET default_transaction_read_only = on"
	default:
		return nil
	}
	_, err := conn.ExecContext(ctx, stmt)
	return err
}

func networkTestConnection(conn Connection) map[string]any {
	db, err := openNetwork(conn)
	if err != nil {
		return map[string]any{"ok": false, "error": err.Error()}
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), netDialTimeout)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		return map[string]any{"ok": false, "error": err.Error()}
	}
	info := map[string]any{
		"driver":   networkDriverName(conn.Type),
		"host":     netHost(conn),
		"port":     netPort(conn),
		"database": conn.Database,
	}
	var versionSQL string
	switch conn.Type {
	case "mysql":
		versionSQL = "SELECT VERSION()"
	case "postgresql":
		versionSQL = "SELECT version()"
	case "mssql":
		versionSQL = "SELECT @@VERSION"
	}
	var version string
	if versionSQL != "" {
		if err := db.QueryRowContext(ctx, versionSQL).Scan(&version); err == nil {
			info["version"] = version
		}
	}
	return map[string]any{"ok": true, "info": info}
}

func networkExecute(c Connection, sqlText string, forceReadOnly bool) (*QueryResult, error) {
	readonly := forceReadOnly || c.Mode == "readonly"
	db, err := openNetwork(c)
	if err != nil {
		return nil, err
	}
	defer db.Close()

	ctx, cancel := queryContext()
	defer cancel()
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()

	if readonly {
		if err := enforceReadOnlySession(ctx, conn, c.Type); err != nil {
			// 老版本服务端可能不认这条语句：记录后继续，语句守卫仍然生效。
			log.Printf("只读会话设置失败（%s / %s）: %v", c.Type, c.Name, err)
		}
	}

	trimmed := strings.TrimSpace(sqlText)
	if isQuerySQL(trimmed) {
		res, err := queryRows(ctx, conn, trimmed)
		return res, queryErrText(err, ctx)
	}

	res, err := conn.ExecContext(ctx, trimmed)
	if err != nil {
		return nil, queryErrText(err, ctx)
	}
	changes, _ := res.RowsAffected()
	return &QueryResult{Rows: []map[string]any{}, RowCount: int(changes), Fields: []string{}, Changes: &changes}, nil
}

// ---------- 表结构 ----------

func networkGetSchema(c Connection) (*SchemaResult, error) {
	db, err := openNetwork(c)
	if err != nil {
		return nil, err
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), netSchemaTimeout)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		return nil, err
	}

	switch c.Type {
	case "mysql":
		return mysqlSchema(ctx, db, c.Database)
	case "postgresql":
		return postgresSchema(ctx, db)
	case "mssql":
		return mssqlSchema(ctx, db)
	}
	return nil, fmt.Errorf("不支持的数据库类型: %s", c.Type)
}

func newSchemaResult() *SchemaResult {
	return &SchemaResult{Tables: []TableDef{}, Views: []string{}}
}

func (r *SchemaResult) add(t TableDef) {
	r.Tables = append(r.Tables, t)
	if t.Type == "view" {
		r.Views = append(r.Views, t.Name)
	}
}

func approxRows(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	n := v.Int64
	return &n
}

func mysqlSchema(ctx context.Context, db *sql.DB, database string) (*SchemaResult, error) {
	if database == "" {
		return nil, fmt.Errorf("请在连接配置中指定数据库名")
	}
	rows, err := db.QueryContext(ctx,
		`SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS
		 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`, database)
	if err != nil {
		return nil, err
	}
	type entry struct {
		name string
		typ  string
		rows sql.NullInt64
	}
	list := []entry{}
	for rows.Next() {
		var e entry
		if err := rows.Scan(&e.name, &e.typ, &e.rows); err != nil {
			rows.Close()
			return nil, err
		}
		list = append(list, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	result := newSchemaResult()
	for _, e := range list {
		cols := []ColumnDef{}
		crows, err := db.QueryContext(ctx,
			`SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT
			 FROM information_schema.COLUMNS
			 WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, database, e.name)
		if err != nil {
			return nil, err
		}
		for crows.Next() {
			var (
				name, typ, nullable, key string
				dflt                     sql.NullString
			)
			if err := crows.Scan(&name, &typ, &nullable, &key, &dflt); err != nil {
				crows.Close()
				return nil, err
			}
			var def any
			if dflt.Valid {
				def = dflt.String
			}
			cols = append(cols, ColumnDef{
				Name: name, Type: typ, Nullable: nullable == "YES", PK: key == "PRI", Default: def,
			})
		}
		crows.Close()

		typ := "table"
		if strings.EqualFold(e.typ, "VIEW") {
			typ = "view"
		}
		result.add(TableDef{Name: e.name, Type: typ, Columns: cols, RowCount: approxRows(e.rows)})
	}
	return result, nil
}

func postgresSchema(ctx context.Context, db *sql.DB) (*SchemaResult, error) {
	rows, err := db.QueryContext(ctx,
		`SELECT c.relname, c.relkind::text, c.reltuples::bigint
		 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m') ORDER BY c.relname`)
	if err != nil {
		return nil, err
	}
	type entry struct {
		name string
		kind string
		rows sql.NullInt64
	}
	list := []entry{}
	for rows.Next() {
		var e entry
		if err := rows.Scan(&e.name, &e.kind, &e.rows); err != nil {
			rows.Close()
			return nil, err
		}
		list = append(list, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	result := newSchemaResult()
	for _, e := range list {
		pkSet := map[string]bool{}
		prows, err := db.QueryContext(ctx,
			`SELECT kcu.column_name
			 FROM information_schema.table_constraints tc
			 JOIN information_schema.key_column_usage kcu
			   ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
			 WHERE tc.constraint_type = 'PRIMARY KEY'
			   AND tc.table_schema = 'public' AND tc.table_name = $1`, e.name)
		if err != nil {
			return nil, err
		}
		for prows.Next() {
			var col string
			if err := prows.Scan(&col); err != nil {
				prows.Close()
				return nil, err
			}
			pkSet[col] = true
		}
		prows.Close()

		cols := []ColumnDef{}
		crows, err := db.QueryContext(ctx,
			`SELECT column_name, data_type, is_nullable, column_default
			 FROM information_schema.columns
			 WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, e.name)
		if err != nil {
			return nil, err
		}
		for crows.Next() {
			var (
				name, typ, nullable string
				dflt                sql.NullString
			)
			if err := crows.Scan(&name, &typ, &nullable, &dflt); err != nil {
				crows.Close()
				return nil, err
			}
			var def any
			if dflt.Valid {
				def = dflt.String
			}
			cols = append(cols, ColumnDef{
				Name: name, Type: typ, Nullable: nullable == "YES", PK: pkSet[name], Default: def,
			})
		}
		crows.Close()

		typ := "table"
		if e.kind == "v" || e.kind == "m" {
			typ = "view"
		}
		result.add(TableDef{Name: e.name, Type: typ, Columns: cols, RowCount: approxRows(e.rows)})
	}
	return result, nil
}

func mssqlSchema(ctx context.Context, db *sql.DB) (*SchemaResult, error) {
	rows, err := db.QueryContext(ctx,
		// 视图在 sys.partitions 里没有行，必须 LEFT JOIN，否则视图会被过滤掉。
		`SELECT t.name, t.type_desc, SUM(p.rows)
		 FROM sys.objects t LEFT JOIN sys.partitions p
		   ON p.object_id = t.object_id AND p.index_id IN (0,1)
		 WHERE t.type IN ('U','V') AND t.is_ms_shipped = 0
		 GROUP BY t.name, t.type_desc ORDER BY t.name`)
	if err != nil {
		return nil, err
	}
	type entry struct {
		name string
		kind string
		rows sql.NullInt64
	}
	list := []entry{}
	for rows.Next() {
		var e entry
		if err := rows.Scan(&e.name, &e.kind, &e.rows); err != nil {
			rows.Close()
			return nil, err
		}
		list = append(list, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	result := newSchemaResult()
	for _, e := range list {
		pkSet := map[string]bool{}
		prows, err := db.QueryContext(ctx,
			`SELECT col.name FROM sys.indexes i
			 JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
			 JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
			 WHERE i.object_id = OBJECT_ID(@tn) AND i.is_primary_key = 1`, sql.Named("tn", e.name))
		if err != nil {
			return nil, err
		}
		for prows.Next() {
			var col string
			if err := prows.Scan(&col); err != nil {
				prows.Close()
				return nil, err
			}
			pkSet[col] = true
		}
		prows.Close()

		cols := []ColumnDef{}
		crows, err := db.QueryContext(ctx,
			`SELECT c.name, ty.name, c.is_nullable, c.max_length
			 FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id
			 WHERE c.object_id = OBJECT_ID(@tn) ORDER BY c.column_id`, sql.Named("tn", e.name))
		if err != nil {
			return nil, err
		}
		for crows.Next() {
			var (
				name, typ string
				nullable  bool
				maxLen    int16
			)
			if err := crows.Scan(&name, &typ, &nullable, &maxLen); err != nil {
				crows.Close()
				return nil, err
			}
			cols = append(cols, ColumnDef{Name: name, Type: typ, Nullable: nullable, PK: pkSet[name]})
		}
		crows.Close()

		typ := "table"
		if strings.EqualFold(e.kind, "VIEW") {
			typ = "view"
		}
		result.add(TableDef{Name: e.name, Type: typ, Columns: cols, RowCount: approxRows(e.rows)})
	}
	return result, nil
}
