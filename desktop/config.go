package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
)

// LLMConfig 对应 server/config.js 的 llm 段（字段名必须与 data/config.json 一致）。
type LLMConfig struct {
	Provider    string  `json:"provider"` // demo | llamaserver
	BaseURL     string  `json:"baseUrl"`
	Model       string  `json:"model"`
	ModelFile   string  `json:"modelFile"`
	APIKey      string  `json:"apiKey"`
	Temperature float64 `json:"temperature"`
	MaxSteps    int     `json:"maxSteps"`
}

type SecurityConfig struct {
	ConfirmWrites bool `json:"confirmWrites"`
}

type Connection struct {
	ID        string `json:"id"`
	Type      string `json:"type"`
	Name      string `json:"name"`
	Host      string `json:"host"`
	Port      string `json:"port"`
	User      string `json:"user"`
	Password  string `json:"password"`
	Database  string `json:"database"`
	Mode      string `json:"mode"`
	CreatedAt string `json:"createdAt"`
}

type Config struct {
	LLM         LLMConfig      `json:"llm"`
	Security    SecurityConfig `json:"security"`
	Connections []Connection   `json:"connections"`
}

// ConnectionView 是返回给前端的连接对象：密码剔除，只暴露 hasPassword。
type ConnectionView struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	Name        string `json:"name"`
	Host        string `json:"host"`
	Port        string `json:"port"`
	User        string `json:"user"`
	Database    string `json:"database"`
	Mode        string `json:"mode"`
	CreatedAt   string `json:"createdAt"`
	HasPassword bool   `json:"hasPassword"`
}

func SanitizeConnection(c Connection) ConnectionView {
	return ConnectionView{
		ID: c.ID, Type: c.Type, Name: c.Name, Host: c.Host, Port: c.Port,
		User: c.User, Database: c.Database, Mode: c.Mode, CreatedAt: c.CreatedAt,
		HasPassword: c.Password != "",
	}
}

func sanitizeConnections(list []Connection) []ConnectionView {
	out := make([]ConnectionView, 0, len(list))
	for _, c := range list {
		out = append(out, SanitizeConnection(c))
	}
	return out
}

func defaultConfig() Config {
	return Config{
		LLM: LLMConfig{
			Provider:    "demo",
			BaseURL:     "http://127.0.0.1:11434/v1",
			Temperature: 0.2,
			MaxSteps:    8,
		},
		Security:    SecurityConfig{ConfirmWrites: true},
		Connections: []Connection{},
	}
}

type ConfigStore struct {
	path string
	mu   sync.Mutex
}

func NewConfigStore(dataDir string) *ConfigStore {
	return &ConfigStore{path: filepath.Join(dataDir, "config.json")}
}

func (s *ConfigStore) Path() string { return s.path }

// Load 读取配置；缺失字段用默认值补齐（等价于 JS 的浅合并）。
func (s *ConfigStore) Load() Config {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadLocked()
}

func (s *ConfigStore) loadLocked() Config {
	cfg := defaultConfig()
	if data, err := os.ReadFile(s.path); err == nil {
		_ = json.Unmarshal(data, &cfg) // 坏文件按默认值处理，与 JS 行为一致
	}
	if cfg.Connections == nil {
		cfg.Connections = []Connection{}
	}
	if cfg.LLM.MaxSteps == 0 {
		cfg.LLM.MaxSteps = 8
	}
	if cfg.LLM.Provider == "" {
		cfg.LLM.Provider = "demo"
	}
	return cfg
}

// Update 加锁读改写；回调内修改后立即落盘。
func (s *ConfigStore) Update(fn func(*Config)) Config {
	s.mu.Lock()
	defer s.mu.Unlock()
	cfg := s.loadLocked()
	fn(&cfg)
	if cfg.Connections == nil {
		cfg.Connections = []Connection{}
	}
	_ = s.writeLocked(cfg)
	return cfg
}

func (s *ConfigStore) Save(cfg Config) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.writeLocked(cfg)
}

func (s *ConfigStore) writeLocked(cfg Config) error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

// MergeConnectionPatch：空密码表示保留原密码。
func MergeConnectionPatch(existing Connection, patch Connection) Connection {
	next := existing
	if patch.Type != "" {
		next.Type = patch.Type
	}
	if patch.Name != "" {
		next.Name = patch.Name
	}
	if patch.Host != "" {
		next.Host = patch.Host
	}
	if patch.Port != "" {
		next.Port = patch.Port
	}
	if patch.User != "" {
		next.User = patch.User
	}
	if patch.Database != "" {
		next.Database = patch.Database
	}
	if patch.Mode != "" {
		next.Mode = patch.Mode
	}
	if patch.Password != "" {
		next.Password = patch.Password
	}
	return next
}

// NewID 生成 UUID v4（与 crypto.randomUUID 等价）。
func NewID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return hex.EncodeToString(b[:])
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}
