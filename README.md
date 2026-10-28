# @kevinfx/magpie-wps-lingxi

<div align="center">

<img src="./icon.png" width="100" height="100" alt="WPS 灵犀 Logo" />

### WPS 灵犀 (Lingxi / Lingxi Claw) Provider Plugin for Magpie & OpenCode

[![npm version](https://img.shields.io/npm/v/@kevinfx/magpie-wps-lingxi.svg?color=blue)](https://www.npmjs.com/package/@kevinfx/magpie-wps-lingxi)
[![Release](https://img.shields.io/github/v/release/KevinFX-code/magpie-wps-lingxi?color=green)](https://github.com/KevinFX-code/magpie-wps-lingxi/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**金山办公 WPS 灵犀（Lingxi / Lingxi Claw）专用的 Magpie 插件**<br>
一网打尽：**每日自动签到赚取智点、实时算力额度监控、官方模型表同步，以及与灵犀桌面客户端完全一致的多轮 Agent 调用**。

</div>

---

## 🚀 这次重构解决了什么

老版本把整段对话拍平成一段文本丢给灵犀**网页版问答接口**（`/api/aigc/v3/assistant/...`），
上游既看不到你客户端声明的工具、也不具备多轮上下文，所以模型永远只会"答一轮就收工"，
Agent 进程随即结束 —— 这正是「输出一轮就结束进程」的根因。

新版**逆向并复用了灵犀桌面客户端本体的调用逻辑**：直接驱动客户端自带的本地运行时
（`app_server_x.y.z/service/lingxi.exe`），拿到的是官方 Agent 的完整能力：

| 能力 | 老版本（网页问答接口） | 新版（官方本地运行时） |
| :--- | :--- | :--- |
| 多轮上下文 | ❌ 靠拍平文本硬凑 | ✅ 官方会话托管，上下文连续 |
| 工具执行 | ❌ 无 | ✅ bash / 文件读写 / 联网 / 技能，多轮自主执行 |
| 深度思考 | ⚠️ 字段存在但模型不产 | ✅ `reasoning_content` 真流式 |
| Token 计量 | ❌ 估算 | ✅ 官方 `token_usage` 真实值 |
| 模型表 | 网页版列表 | ✅ 运行时权威列表（含 reasoning 档位） |
| 工作目录 | 无 | ✅ 可指向你的项目目录 |

> 没有安装「WPS 灵犀」桌面端时，插件会自动回退到网页版问答接口，功能可用但没有工具执行能力。

---

## 🧩 架构

```
index.mjs            插件主体：签到 / 额度 / 模型表 / 登录方式
├─ lingxi-agent.mjs  官方本地运行时客户端（app-server JSON-RPC over stdio）
└─ lingxi-upstream.mjs
                     OpenAI 请求 → 灵犀官方调用 的翻译层
                     ├─ 官方运行时模式（优先）
                     └─ 网页助手回退模式
```

### 官方调用协议（逆向结论）

桌面客户端与 `app-server` 之间是 **stdin/stdout 上的换行分隔 JSON-RPC 2.0**，
完整时序如下：

```
→  initialize      { protocol_version:"2026-08-13", client_info, capabilities, device_id, device_name }
←  { protocol_version, server_info, capabilities:{ supported_api_formats:[chat_completions,responses,anthropic] } }
→  initialized     （通知，不带 id）
→  account/login/start  { auth_mode:"wps_sid", wps_sid }
→  model/list      官方模型表
→  session/start   { session_type:"cowork_client", workspace_dir? }
→  run/start       { session_id, model:{provider,model_name},
                     agent_input:{ text, permission_mode, expect_model, refs, client_ingress } }
→  session/subscribe { session_id, run_id }   ← 必须在 run/start 之后
←  session/subscription/event 事件流：
     user.input → stream.start → run.start
     → component.start{type:c_reasoning|c_text|c_tool_call|c_bash}
     → component.content{delta}          ← 文本 / 思考增量
     → component.end{full_content}
     → token_usage.updated{usage}        ← 真实 token 统计
     → run.end → stream.end
```

关键点：

- `agent_input` 必须放在 **`run/start` 顶层**（不是 `data.agent_input`）——放错位置会直接被上游以 `InvalidArgument` 拒绝。
- `session/subscribe` 要在 `run/start` **之后**带 `run_id` 订阅，否则会立刻收到 `reason:"not_running"` 的结束通知。
- 官方 `c_tool_call` 组件的载荷本身就是 OpenAI 格式：
  `{"type":"function","id":"call_00_…","index":0,"function":{"name":"bash","arguments":"…"}}`。
- 上游事件里的 `event:` 帧名（`execution` / `aigc` / `finish`）与 `data.type`（`text` / `reasoning` / `end` …）是两套独立字段，网页版协议需要分别处理。

---

## 📦 安装方式

### 方式 1：通过 Magpie CLI 一键安装（推荐）

```bash
# 从 npm 官方中心安装
magpie plugin add @kevinfx/magpie-wps-lingxi

# 或从 GitHub 源码安装
magpie plugin add github:KevinFX-code/magpie-wps-lingxi
```

### 方式 2：通过配置文件声明

在 Magpie 配置目录（`~/.config/magpie/plugins.json`）中直接加入声明：

```json
{
  "plugins": [
    {
      "spec": "@kevinfx/magpie-wps-lingxi@latest"
    }
  ]
}
```

### 方式 3：本地开发调试

```bash
cd ~/.config/magpie/plugins
npm install "/path/to/magpie-wps-lingxi"
```

> 想启用**官方多轮 Agent 能力**，需要本机安装过「WPS 灵犀」桌面客户端。
> 插件会自动查找 `%APPDATA%\WPS 灵犀\app_server_link\service\lingxi.exe`（或 `app_server_<版本>`）。

---

## 🚀 登录与使用指引

### 1. 登录授权

安装后在终端中运行：

```bash
magpie plugin login wps-lingxi
```

或直接在 **Magpie 桌面客户端** 的 Provider 管理面板中找到 **WPS 灵犀** 点击 **Login**：

1. **直接粘贴**：打开 [lingxi.kdocs.cn](https://lingxi.kdocs.cn/)，按 `F12` →【应用 / Application】→【Cookies】，复制 `wps_sid` 的值粘贴提交；
2. **网页授权**：点击后将自动弹出本地向导页面，按提示粘贴确认即可完成绑定。

### 2. 查看配额与签到

```bash
magpie quota wps-lingxi      # 查看剩余智点
magpie accounts checkin      # 手动触发签到自测
```

### 3. 在 Agent 工具中使用

在 **Claude Code**、**Codex**、**Cursor** 或任何支持 OpenAI 格式的客户端中：

- **Base URL**: `http://127.0.0.1:3425/v1`
- **Model**: 直接选用下方支持的任一模型标识（如 `wps-lingxi/deepseek-v4.1-flash`）即可开始对话！

---

## 📋 官方模型列表

插件在登录后通过**官方运行时**拉取权威模型表（下列为 `model/list` 实测结果）：

| 模型标识 (Model ID) | 模型名称 | 上下文 | 输出上限 | 多模态 | 深度思考档位 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `wps-lingxi/pro` | Pro 模式 | 1M | 128K | ✅ | — |
| `wps-lingxi/max` | Max 模式 | 1M | 128K | ✅ | — |
| `wps-lingxi/deepseek-v4.1-flash` | DeepSeek V4.1 Flash | 1M | 384K | ✅ | low / high / max |
| `wps-lingxi/deepseek-v4-pro-0813` | DeepSeek V4 Pro | 1M | 384K | ❌ | low / high / max |
| `wps-lingxi/qwen3.8_flash` | Qwen3.8-Flash | 1M | 128K | ✅ | low / high / max |
| `wps-lingxi/qwen3.8_max` | Qwen3.8-Max | 1M | 128K | ✅ | low / high / max |
| `wps-lingxi/GLM-5.3-Flash` | GLM-5.3-Flash | 1M | 128K | ✅ | low / high / max |
| `wps-lingxi/GLM-5.3` | GLM-5.3 | 1M | 128K | ❌ | low / high / max |
| `wps-lingxi/mimo-v2.6-pro` | Xiaomi MiMo-V2.6 Pro | 1M | 128K | ✅ | — |
| `wps-lingxi/minimax_m3` | MiniMax-M3 | 1M | 512K | ✅ | — |
| `wps-lingxi/doubao_seed_2_1_pro_260628` | Doubao-Seed-2.1 Pro | 256K | 256K | ✅ | low / high / max |
| `wps-lingxi/kimi-k3` | Kimi-K3 | 1M | 1M | ✅ | low / high / max |

> 兼容别名：`plan_pro` → `pro`，`plan_max` → `max`，`auto` → `deepseek-v4.1-flash`。

---

## ⚙️ 环境变量

| 变量 | 作用 | 默认 |
| :--- | :--- | :--- |
| `LINGXI_WORKSPACE` | 官方 Agent 的工作目录（决定 bash / 文件工具作用在哪） | 自动探测当前项目目录 |
| `LINGXI_TRANSPORT` | `auto`（默认）/ `official` / `web` | `auto` |
| `LINGXI_DEBUG` | 打印运行时诊断日志 | 关闭 |

> 工作目录自动探测规则：取插件宿主进程的 `cwd`，若其中存在 `.git` / `package.json` /
> `pyproject.toml` / `go.mod` / `Cargo.toml` 之一，则作为官方 Agent 的工作目录；
> 否则沿用官方默认工作区。**显式设置 `LINGXI_WORKSPACE` 优先级最高。**

---

## 🛠 开发与测试

```bash
# 单元 + 回归测试（不联网、不拉起本地 app-server）
npm test

# 独立连通性自测（需要真实 wps_sid）
node test_lingxi.mjs "你的wps_sid"
```

---

## 📄 开源许可证

本项目基于 [MIT 许可证](LICENSE) 开源发布。
