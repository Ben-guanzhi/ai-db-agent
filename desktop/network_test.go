package main

import (
	"database/sql"
	"net/url"
	"strings"
	"testing"

	"github.com/go-sql-driver/mysql"
)

func TestNetworkDriverNames(t *testing.T) {
	drivers := map[string]bool{}
	for _, d := range sql.Drivers() {
		drivers[d] = true
	}
	for _, name := range []string{"mysql", "pgx", "sqlserver"} {
		if !drivers[name] {
			t.Fatalf("驱动 %q 未注册，已注册: %v", name, sql.Drivers())
		}
	}
	if networkDriverName("oracle") != "" {
		t.Fatal("未知类型不应有驱动名")
	}
}

func TestNetworkDSNDefaultPorts(t *testing.T) {
	base := Connection{Name: "x", User: "u", Password: "p", Database: "app"}

	my := base
	my.Type = "mysql"
	my.Host = "db.local"
	dsn, err := networkDSN(my)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := mysql.ParseDSN(dsn)
	if err != nil {
		t.Fatalf("DSN 无法被驱动解析: %v (%s)", err, dsn)
	}
	if cfg.Addr != "db.local:3306" {
		t.Fatalf("MySQL 默认端口错误: %s", cfg.Addr)
	}
	if cfg.DBName != "app" || cfg.User != "u" || cfg.Passwd != "p" {
		t.Fatalf("MySQL DSN 字段错误: %+v", cfg)
	}
	if cfg.MultiStatements {
		t.Fatal("不应开启多语句")
	}
	// 服务端可能以 latin1 作为连接字符集，必须显式协商 utf8mb4，否则中文乱码。
	if !strings.Contains(dsn, "charset=utf8mb4") {
		t.Fatalf("MySQL DSN 缺少 charset=utf8mb4: %s", dsn)
	}

	pg := base
	pg.Type = "postgresql"
	pg.Host = "db.local"
	pdsn, err := networkDSN(pg)
	if err != nil {
		t.Fatal(err)
	}
	pu, err := url.Parse(pdsn)
	if err != nil {
		t.Fatal(err)
	}
	if pu.Scheme != "postgres" || pu.Host != "db.local:5432" || pu.Path != "/app" {
		t.Fatalf("PG DSN 错误: %s", pdsn)
	}
	if pu.Query().Get("sslmode") == "" {
		t.Fatalf("PG DSN 缺少 sslmode: %s", pdsn)
	}

	ms := base
	ms.Type = "mssql"
	ms.Host = "db.local"
	mdsn, err := networkDSN(ms)
	if err != nil {
		t.Fatal(err)
	}
	mu, err := url.Parse(mdsn)
	if err != nil {
		t.Fatal(err)
	}
	if mu.Scheme != "sqlserver" || mu.Port() != "1433" {
		t.Fatalf("MSSQL DSN 错误: %s", mdsn)
	}
	if mu.Query().Get("database") != "app" {
		t.Fatalf("MSSQL DSN 数据库名丢失: %s", mdsn)
	}
}

// 密码里的 @ : / ? 空格不能把 DSN 拆坏（手写字符串时最容易出错的地方）。
func TestNetworkDSNEscapesPassword(t *testing.T) {
	secret := "p@ss:w/rd?x y#1"
	conn := Connection{Type: "mysql", Host: "h", User: "u", Password: secret, Database: "d"}
	dsn, err := networkDSN(conn)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := mysql.ParseDSN(dsn)
	if err != nil {
		t.Fatalf("含特殊字符的密码破坏了 MySQL DSN: %v", err)
	}
	if cfg.Passwd != secret || cfg.Addr != "h:3306" {
		t.Fatalf("MySQL 密码/地址未还原: %+v", cfg)
	}

	for _, typ := range []string{"postgresql", "mssql"} {
		c := Connection{Type: typ, Host: "h", User: "u", Password: secret, Database: "d"}
		dsn, err := networkDSN(c)
		if err != nil {
			t.Fatal(err)
		}
		u, err := url.Parse(dsn)
		if err != nil {
			t.Fatal(err)
		}
		pw, _ := u.User.Password()
		if pw != secret {
			t.Fatalf("%s 密码未还原: %q", typ, pw)
		}
		if u.User.Username() != "u" {
			t.Fatalf("%s 用户名未还原", typ)
		}
	}
}

func TestNetworkTestConnectionUnreachable(t *testing.T) {
	// 127.0.0.1:1 必然拒绝连接：验证失败路径返回 ok=false 而不是 panic。
	got := networkTestConnection(Connection{
		Type: "mysql", Host: "127.0.0.1", Port: "1", User: "u", Password: "p", Database: "d",
	})
	if ok, _ := got["ok"].(bool); ok {
		t.Fatal("连接不存在的主机却返回 ok=true")
	}
	if msg, _ := got["error"].(string); msg == "" {
		t.Fatal("失败时必须带 error 文本")
	}
}

func TestUnsupportedTypeMessage(t *testing.T) {
	app := NewApp(t.TempDir())
	if _, err := app.execute(Connection{Type: "oracle"}, "SELECT 1", true); err == nil {
		t.Fatal("未知类型应报错")
	} else if got := err.Error(); got != "不支持的数据库类型: oracle" {
		t.Fatalf("错误文案不符: %s", got)
	}
	if got := app.testConnection(Connection{Type: "oracle"}); got["ok"] != false {
		t.Fatalf("未知类型的测试连接应失败: %v", got)
	}
}
