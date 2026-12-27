# Orca 能力与现有插件调研

调研日期是 2026-12-27，Orca 版本是 v1.4.323。结论来自官方插件文档、命令行实测和各插件的源码与说明，现有插件没有逐个安装验证。

## Orca 能提供什么

- **关联的 PR 与 issue**：
  - Orca 按工作区记录关联条目，每条标明来自哪个对话，因此可以按 thread 或按工作区区分。
  - 记录里只有类型、编号和链接，标题、状态和评论数需要另外从 GitHub 获取。
  - 对话中只是提到的 PR 也可能被记为关联。
  - 已配对的远程机器可以查询同一字段，但测试时远程机器上还没有关联条目，自动记录是否生效待验证。
- **当前 thread**：插件接口只提供当前工作区，不提供当前打开的是哪个 thread，见 [跟随当前 thread](#跟随当前-thread)。
- **额度**：账号额度只能在登录该账号的机器上查询，不能通过配对连接读取远程机器的账号。
- **状态栏**：每个状态栏条目最多 64 个字符，悬停提示最多 256 个字符。
- **插件运行方式**：
  - 插件只在安装它的机器上运行，不会同步到其他机器。
  - 每个需要运行代码的插件有一个后台进程，不按工作区增加。
  - 没有桌面界面的 Orca 服务端不能安装插件。
  - 需要后台进程的插件以用户身份运行，没有沙箱。

## 跟随当前 thread

- 可行的办法是只读 Orca 的本机数据库 `profile-state.db`，它记录每个工作区当前打开的标签页，但不是公开接口，升级后可能失效。
- 本机工作区：Thread Card 作者在 Windows 上的 Orca 1.4.302 实测，切换约 1.3 秒后才写入。
- 远程工作区：同一作者在 1.4.304 实测，本机的记录可能晚一天，不能用来跟随。
- 官方接口：
  - 需求见 [Issue #55425](https://github.com/stablyai/orca/issues/55425)，三位主要维护者没有回复。
  - 社区实现有 [PR #56974](https://github.com/stablyai/orca/pull/56974) 和 [PR #64859](https://github.com/stablyai/orca/pull/64859)，后者包含远程工作区，都没有合并。
- 以上时间由插件作者提供，没有在 macOS 上复测。

## 官方进展

- 没有搜到完整摘要卡片的需求提议或官方说明。
- [Issue #42016](https://github.com/stablyai/orca/issues/42016) 请求让插件读取工作区关联的 issue 和 PR，已分配负责人，没有结论。
- [PR #65220](https://github.com/stablyai/orca/pull/65220) 由官方维护者提交，在 Source Control 中加入当前分支的 PR 摘要，没有合并。

## 现有插件

没有找到能覆盖全部卡片内容的插件。

- **[Session Cockpit](https://github.com/Sorasukiawa/orca-session-cockpit)**：
  - 单个面板里包含上下文、用量、额度、Git 改动和待办。
  - 只读取本机的会话记录。
  - 按工作区挑选正在运行或最近更新的对话，所以在同一工作区切换 thread 时内容不变。
- **[Thread Card](https://github.com/TheS1ngularity/thread-card)**：
  - 显示当前 thread 的状态、计划步骤、最新回复、分支和改动，内容大多来自对话。
  - 能跟随本机工作区的 thread 切换，远程工作区不跟随。
  - 计划步骤只识别 Agent 在回复中写的 Markdown 清单。
  - 没有关联的 issue 与 PR、额度和机器状态。
- **[Changes and PR](https://github.com/andypeters/orca-changes-and-pr)**：显示当前工作区分支对应的 PR 和检查结果，支持 macOS 与 Linux 远程主机，不显示 thread 关联的其他 PR。
- **[Git Workspace](https://github.com/ShawNova/orca-git-workspace)**：并列显示多个仓库的分支和改动，只跟随本机工作区。
- **[OS Vitals](https://github.com/pblobp/orca-plugins)**：显示系统状态，说明中没有提到远程机器。
- **[Vitals](https://github.com/uiuing/orca-device-monitor)**：显示多台机器的状态，默认通过 Orca 配对连接获取基础数据，绑定 SSH 后获取完整数据。
- **[Fleet Monitor](https://github.com/mswdev/orca-fleet-monitor)**：显示多台机器的状态，只走 Orca 配对连接，远程机器也安装后才有完整数据。

## 来源

- [Orca 插件接口文档](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-host-api.md)
- [Orca 插件开发文档](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md)
