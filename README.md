# TAPD 需求会话 (`tapd-sessions`)

[Orca](https://github.com/stablyai/orca) 插件：在 Orca 右侧边栏直接管理 TAPD 需求，将需求与 Orca 工作区及 Agent 会话双向关联，以**卡片视图**集中查看、跳转、拖拽排序、派发会话与流转 TAPD 单状态。

## 核心能力

- **我的待办 & 多维度筛选排序**
  - 默认展示 **「我的待办」**（自动识别当前 `TAPD_TOKEN` 对应账号，过滤我负责的非终态需求），并支持切换到 **「全部需求」** 按标题 / ID / 负责人 / 状态检索。
  - **状态颜色标识**：根据需求所处阶段（规划、评审、开发中、测试、验收、发布、已完成、挂起等）自动赋予语义色标与卡片左侧色条。
  - **按发布时间排序**：自动识别项目的「计划发布时间」自定义字段（无则回退至预计结束时间 `due`），默认按发布时间临近优先排序，并对已超期 / 3 天内到期需求进行高亮提示。
- **关联会话卡片视图与自由拖拽排序**
  - 独立的 **「关联会话卡片」** 看板（按需求分组展示正在使用的活跃会话卡片），需求列表内联展示迷你卡片，详情页展示响应式卡片网格。
  - 每张卡片实时展示运行状态灯、Agent 徽标、工作区与分支信息、消息数 / Token / 最近活跃时间，支持一键聚焦会话、打开工作区或取消关联。
  - **自由拖拽排序**：支持拖动调整同一需求下关联会话卡片的顺序，以及看板中各需求分组的上下顺序，顺序自动持久化到本地。
- **双向关联与一键派发**
  - 从任意 TAPD 需求一键新建关联会话：可选 Claude Code / Codex / Antigravity / OpenCode / Gemini CLI / Cursor 或仅建工作区，通过 `workspace.create.before` Hook 自动规范分支为 `feature/ID{short_id}-{slug}` 并注入需求上下文。
  - 支持手动关联正在使用的活跃会话或工作区（搜索框完整支持中文输入法）；分支名或工作区名含 `ID{short_id}` 时自动识别关联；支持随时取消关联。
- **插件内流转 TAPD 需求状态**
  - 点击列表、详情页、卡片看板或顶部聚焦条中的任意状态标签即可打开流转弹窗。
  - 自动拉取项目真实工作流（`/workflows/all_transitions`）推荐合法下一步状态，也支持展开选择项目内全部合法状态（提交前严格按 `status_map` 校验）。
  - 支持同步修改处理人（带项目成员补全与「指派给我」）、选填工作流附加字段以及发布流转评论（支持一键填入 TAPD 默认流转模板）。
- **便捷鉴权**
  - 自动检测本地 `TAPD_TOKEN`（支持环境变量及 `~/.zshrc` / `~/.bashrc` 等常见 shell 配置文件），也支持在插件内通过 Orca 加密存储保存 Bearer Token，并支持管理多个 TAPD 项目（Workspace ID）。

## 安装使用

### 方式一：通过 Orca CLI 从 GitHub 安装（推荐）

```bash
orca plugin install AdminQAq678/orca-tapd-sessions
```

首次安装 `trusted-worker` 插件时，Orca 会展示所需权限列表与授权指纹，按提示加上 `--approve <fingerprint>` 确认即可。后续升级：

```bash
orca plugin update
```

### 方式二：通过 Orca 桌面端界面安装

1. 打开 Orca **设置（Settings）→ 插件（Plugins）**。
2. 点击 **Add plugin → From GitHub / Git URL**，填入：
   `AdminQAq678/orca-tapd-sessions`（或 `https://github.com/AdminQAq678/orca-tapd-sessions`）。
3. 审核权限并启用插件后，在右侧边栏点击 **TAPD 需求** 图标。
4. 点击右上角 ⚙ 配置 TAPD 项目的 **Workspace ID**（从 TAPD 项目 URL 获取）和 Token 即可使用。

## 本地开发调试

```bash
git clone https://github.com/AdminQAq678/orca-tapd-sessions.git
cd orca-tapd-sessions

# 校验插件清单
orca plugin validate .

# 以开发模式加载到正在运行的 Orca 中
orca plugin dev load .

# 修改代码后热重载
orca plugin dev reload .
```

## License

[MIT](./LICENSE)
