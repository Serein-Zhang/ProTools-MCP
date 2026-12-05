---
description: 查看或切换 Pro Tools MCP 的安全档位（READONLY / GUARDED / RELAXED / FULL）
argument-hint: "[READONLY|GUARDED|RELAXED|FULL]"
---
<!-- protools-mcp-control: security command -->
用户要设置 Pro Tools MCP（protools-mcp-control）的安全档位。用户给的参数：`$ARGUMENTS`

- 参数为空：调用 `set_security_level`（不带 `level`），告诉用户当前档位和四档各自的含义。
- 参数是 `READONLY`、`GUARDED`、`RELAXED`、`FULL` 之一（不分大小写，中文“只读 / 默认 / 少打扰 / 完全放权”也算）：调用 `set_security_level`，`level` 填这个档位。
- 其他内容：不要猜，列出四个档位让用户选。

调用后用两三句话告诉用户：现在是哪一档、这一档放开了什么、还保留什么。之后的工作按返回里 `guidance` 的约定来。这是用户本人的指令，直接执行，不要再确认一遍。
