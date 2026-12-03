# 给 AI 助手的安装指引

用户对你说“帮我装一下 ProTools-MCP”时，照这份做。目标有两个：把本仓库装成用户**当前这个 AI 客户端**里的一个 MCP 服务；然后用大白话告诉用户，你现在能替他干什么。

安装全程不需要打开 Pro Tools，也不会碰任何工程。

## 先确认环境

- macOS
- `node -v` 不低于 24
- `python3` 可用
- 本机装了 Pro Tools

缺哪一样，停下来告诉用户缺什么，不要自己去装系统级软件。

## 步骤

每一步都在仓库目录里执行，上一步失败就不要往下走。

1. **克隆到一个长期保留的位置。** 用户有惯用的代码目录就放那里，没有就放 `~/ProTools-MCP`。已经克隆过就 `git pull`，不要再克隆一份。

   ```sh
   git clone https://github.com/Serein-Zhang/ProTools-MCP.git
   cd ProTools-MCP
   ```

2. **安装依赖并构建。**

   ```sh
   npm ci --ignore-scripts
   npm run build
   ```

3. **从本机 Pro Tools 提取命令目录。** 只读安装包里的描述文件，不连接 Pro Tools。

   ```sh
   python3 -m venv .local/catalog-venv
   .local/catalog-venv/bin/python -m pip install protobuf
   .local/catalog-venv/bin/python scripts/discover-ptsl.py
   ```

   找不到 Pro Tools 的库文件时，问用户 Pro Tools 装在哪，再用 `--library` 指定 `libPTSL.dylib` 的路径。

4. **离线自检。** 每一项都应是“通过”或“跳过”，MCP 工具数应为 70；离线模式不会连接 PTSL 或查询工程。

   ```sh
   npm run doctor -- --offline
   ```

5. **登记到用户正在用的客户端。** 只登记这一个，用户说“都装上”再登记别的。名字统一用 `protools-mcp-control`。已经有同名条目时，先把现有配置给用户看，不要直接覆盖。

   Claude Code（一定要带 `--scope user`，否则只在当前目录生效）：

   ```sh
   claude mcp add --scope user protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
   ```

   Codex：

   ```sh
   codex mcp add protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
   ```

   其他支持本机 stdio 的客户端，在它的 MCP 配置里加一条：

   ```json
   {
     "mcpServers": {
       "protools-mcp-control": {
         "command": "<node 的绝对路径>",
         "args": ["<仓库的绝对路径>/scripts/launch.mjs"]
       }
     }
   }
   ```

6. **把使用说明（Skill）装进同一个客户端。** 没有它，AI 只拿到工具清单，不知道 Pro Tools 的操作逻辑和调用顺序。`<客户端>` 填上一步登记的那个：`codex`、`claude`、`antigravity`、`omp`；客户端读 `~/.agents/skills` 的填 `agents`。

   ```sh
   node scripts/install-skill.mjs --client <客户端>
   ```

   它只往该客户端 skills 目录下的 `protools-control/` 里写。客户端没有技能机制时跳过这一步，改成在干活前直接读仓库里的 `skills/protools-control/SKILL.md`。

7. **可选：界面命令和虚拟 HUI。** 这两组工具要先编译原生组件（需要 Xcode 命令行工具）。服务启动时不申请系统权限，首次实际使用界面桥时才自动请求；虚拟 HUI 和纯离线工具不会触发。是否授权由 macOS 决定，用户必须在系统设置中手动授予。设置 `PT_MCP_REQUEST_PERMISSIONS=0` 或 `false` 可关闭自动请求；需要时手动调用 `ui_request_permission` 仍可重新打开授权入口。用户没提就先不做，装完告诉他有这回事就行。

   ```sh
   zsh native/build.sh
   ```

## 装完怎么跟用户说

用户要的是最直白、最简单、不绕弯子的说法。不要念工具清单，不要解释 MCP 是什么。用你自己的话，把下面的意思说到：

> 装好了。重启一下我（或者新开一个会话），打开你的 Pro Tools 工程，然后直接跟我说人话就行。比如：
>
> - “给这个工程做个体检”：我把轨道、片段、离线文件、用到的插件列给你。
> - “AMB 轨道统一成 AMB_场景_序号，先给我看方案”：我先出改名清单，你点头我再改，改完自己核对一遍。
> - “哪些轨道没挂主输出？”：我列出来，要改的话你说一声。
> - “对比这两版 EDL”：我告诉你哪段留着、哪段挪了、哪段没了。
> - “按 Netflix 标准把这个文件夹查一遍”：响度、true peak、头尾静音、文件名，一次查完，这个连 Pro Tools 都不用开。
>
> 两件事提前说：
>
> 1. 我现在默认能改你的工程。每次改之前我会先给你看方案。只想让我看、不想让我改，告诉我一声。
> 2. 我只能核对数据对不对。声音好不好听，还得你自己听。

只读模式的做法：在仓库目录的 `.env.local` 里写一行 `PT_MCP_PERMISSIONS=`（值留空），然后让用户重启客户端。

## 不要做的事

- 安装过程中，不要对已经打开的工程做任何写操作。
- 不要改动用户已有的 `.env.local`。
- 不要顺手把别的客户端也登记上。
- 装不上时，把报错原样告诉用户，不要反复重试，也不要绕过报错硬装。

装好之后要用这些工具干活，先读 [skills/protools-control/SKILL.md](../skills/protools-control/SKILL.md)（装成 Skill 后叫 `protools-control`）。要改这个仓库的代码，读仓库根目录的 [AGENTS.md](../AGENTS.md)。
