<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cover-dark.svg">
  <img src="docs/assets/cover-light.svg" alt="Pro Tools 编辑窗口示意：AMB 1 被改名为 AMB_Street_01，并标注读回一致" width="100%">
</picture>

# Pro Tools MCP Control

做声音后期，很多活其实不难，就是碎。几十条轨道挨个改名，一条条查哪条忘了挂主输出，拿着新版 EDL 对比到底改了哪几刀。这些事都说得清楚，可是自己动手做，耗神，还容易漏。

这是一个跑在你自己 Mac 上的 MCP 服务。把它接到 Claude、Codex 这类 AI 客户端以后，你直接说想做什么就行。AI 会去读 Pro Tools 工程，想好怎么做，再替你一步步做完。

它有个改不掉的习惯：动手之前先确认你开着的是哪个工程，改完再把结果读回来核对一遍。对不上，它就停下来告诉你，不会自己闷头再试一次。

**[快速上手](docs/quickstart.md)** · [接口参考](docs/reference.md) · [能力表](docs/capabilities.md) · [验证记录](docs/validation.md) · [更新记录](CHANGELOG.md)

<sub>macOS · Node.js 24+ · Pro Tools 26.4.1 实机验证，26.11.1 做过只读核对 · 58 个工具 · 服务只在本机运行</sub>

## 用起来大概是这样

```text
你    把 AMB 开头的轨道统一改成 AMB_场景_序号，先给我看方案，别急着改。

AI   当前工程是 EP03_Mix_v12，读到 4 条 AMB 轨道，建议这样改：
       AMB 1       →  AMB_Street_01
       AMB 2       →  AMB_Street_02
       AMB room    →  AMB_Room_01
       AMB rain    →  AMB_Rain_01
     确认的话我逐条改，改完重新读一遍轨道列表。

你    可以。

AI   4 条都改好了。读回的名字和方案一致，其他轨道没有变化。
```

自然语言转成工具调用，是 AI 客户端的事。这个服务负责的是：工具调用之前核对工程和目标，调用之后读回结果。

## 能帮你做什么

| 能做的事 | 现在的把握 |
| :--- | :--- |
| **看工程**<br>工程信息、轨道、Clip List、时间线片段、标记、选区、走带状态；一份工程报告，列出在线/离线文件和用到的插件 | 实机只读验证过 |
| **整理轨道**<br>新建、改名、删除、选择、颜色、高度，静音、独奏等 13 种状态 | 新建、改名、删除、选择实机验证过；静音这类状态会被编组带着走，见下文 |
| **标记与选区**<br>新建、修改、删除标记；按时间码或样本精确设选区 | 实机验证过 |
| **路由**<br>查看和修改轨道的主输出分配 | 读写都能读回；实际扬声器顺序和听感还得你自己听 |
| **剪辑与媒体**<br>剪辑、spot、导入、导出 | 有带保护的封装，没在正式素材上验证过；`spot_clips` 实机失败过一次 |
| **界面命令**<br>通过辅助功能发送固定命令表里的 129 条菜单、窗口、AudioSuite 命令，包括 RX Connect 的发送和渲染 | 读界面状态、开关 RX Connect 实机通过；不支持任意点击，也碰不到插件参数 |
| **虚拟 HUI**<br>推子，通道条上的选择、静音、独奏，翻 bank；播放时实时写音量自动化 | 还没在实机上用过 |
| **交付检查**<br>响度、true peak、静音、格式 QC；EDL 解析和 conform 变更清单；交付清单 | 离线工具，不用开 Pro Tools |

“现在的把握”一栏的出处、日期和限制，都写在[验证记录](docs/validation.md)里。

## 动手前先知道这几件事

- **默认是可读可写的。** 11 类权限默认全开。想先只看不改，在 `.env.local` 里写一行 `PT_MCP_PERMISSIONS=`（等号后留空），重连客户端就是只读。
- **每次写入都要带工程路径。** 路径来自 `get_session_info` 刚刚返回的结果，跟当前打开的工程对不上就直接拒绝。
- **失败了不会自动重试。** 碰到超时或断连，先去看 Pro Tools 和任务状态，确认刚才那一步到底做没做。
- **编组会把改动传开。** 实测时工程里开着覆盖全部轨道的编组，给一条轨静音，结果所有轨道一起静音了。改静音、独奏这类状态之前，先挂起编组。
- **“读回一致”只说明查过的那几项对上了。** 音质、物理输出、所有隐藏状态它都没法替你担保。
- **自动化曲线目前做不了。** 读写自动化走的是 Avid 没有开放的私有接口。
- **服务在本机，模型不一定在。** 这个服务本身不联网，但它读到的轨道名、标记、路径会交给你的 AI 客户端，再由客户端发给它用的模型。
- 这是独立实现，不是 Avid 官方产品，也不是哪个仓库的 fork。

## 装起来

需要 Node.js 24+、Python 3，以及装在同一台 Mac 上的 Pro Tools。

```sh
git clone https://github.com/Serein-Zhang/ProTools-MCP.git
cd ProTools-MCP
npm ci --ignore-scripts
npm run build
```

从本机 Pro Tools 里提取命令目录。这一步只读安装包里的描述文件，不碰工程：

```sh
python3 -m venv .local/catalog-venv
.local/catalog-venv/bin/python -m pip install protobuf
.local/catalog-venv/bin/python scripts/discover-ptsl.py
```

先离线自检一遍，这一步不会连接 Pro Tools：

```sh
npm run doctor -- --offline
```

### 接到 AI 客户端

Claude Code：

```sh
claude mcp add protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
```

Codex：

```sh
codex mcp add protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
```

其他支持本机 stdio 的客户端也一样：command 填 Node 的绝对路径，参数填 `scripts/launch.mjs` 的绝对路径。

### 第一条查询

在 Pro Tools 里打开一个保存过的工程，然后：

```sh
npm run doctor
npm run call -- get_session_info
```

能看到工程名和采样率，就算接通了。接下来可以直接对 AI 说：

> 读一下当前工程的轨道、标记和走带状态，给我一份概览，先别改任何东西。

更完整的步骤、权限怎么按需开、常见报错怎么查，都在[快速上手](docs/quickstart.md)里。

## 界面命令和虚拟 HUI

这两组工具需要先编译原生组件：

```sh
zsh native/build.sh
```

界面桥的源码在 `native/plugin-src/`，是 Stream Deck 插件原生桥和命令表的副本，两边共用一份实现。插件那边改了之后，把新文件复制过来再重新编译；也可以用 `PT_MCP_PLUGIN_NATIVE`、`PT_MCP_PLUGIN_CATALOG` 直接指向插件目录。配好本地签名证书（`PT_MCP_SIGN_KEYCHAIN`、`PT_MCP_SIGN_IDENTITY`、`PT_MCP_SIGN_PASSWORD_FILE`）的话，重新编译后不用再授权辅助功能。

虚拟 HUI 的 MIDI 端口跟着 MCP 进程走，客户端一退出端口就没了。在找到常驻方案之前，先别在 Pro Tools 的 Peripherals 里添加这个控制器，免得做正式工程时弹出“无法与 HUI 通讯”。

## 改代码

```sh
npm run check     # 类型检查 + 离线测试
npm run build     # 客户端跑的是 dist/，改了 src 要重新构建，再重连客户端
```

PTSL 的连接参数以 `contract/ptsl-contract.json` 为准，`npm test` 会检查实现和它是否一致。Pro Tools 在线、开着保存过的工程时，`npm run smoke` 会做一遍完整的只读检查。

工程文件、音频、`.env.local` 和 `.local/` 下的报告都不进 Git。提 issue 时可以附上 `npm run --silent doctor -- --json` 的输出，记得先删掉里面的工程名、路径和素材信息。

接下来打算做什么，见[改进路线](docs/roadmap.md)。

---

<sub>[Avid 开发者网站](https://developer.avid.com/) · [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) · 功能评估时参考过 [skrul/protools-mcp-server](https://github.com/skrul/protools-mcp-server)</sub>
