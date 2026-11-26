package main

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// 单条 SQL 的硬上限：慢查询不能把任务永久挂住，超大结果不能撑爆内存或模型上下文。
const (
	queryTimeout  = 60 * time.Second
	maxResultRows = 5000
)

// queryContext 给一次 SQL 执行套上超时，超时后由驱动中止语句。
func queryContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), queryTimeout)
}

// queryErrText 把执行超时翻译成能指导用户下一步动作的中文提示；
// 其它错误原样返回（驱动自己的报错信息更具体）。
// 同时看 ctx：驱动有的把超时包成 Canceled，直接查 ctx 的最终状态更稳也更简单。
func queryErrText(err error, ctx context.Context) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("SQL 执行超时（超过 %s）已中止，服务端可能仍在执行该语句；建议缩小范围或加 LIMIT 后重试（原始错误: %v）",
			queryTimeout, err)
	}
	return err
}
