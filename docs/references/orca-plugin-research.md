# Orca 能力与现有插件调研

调研日期是 2026-12-27，Orca 版本是 v1.4.323。结论来自官方插件文档、命令行实测和各插件的源码与说明，现有插件没有逐个安装验证。

## Orca 能提供什么

- **关联的 PR 与 issue**：
  - Orca 按工作区记录关联条目，每条标明来自哪个对话，因此可以按 thread 或按工作区区分。
  - 记录里只有类型、编号和链接，标题、状态和评论数需要另外从 GitHub 获取。
  - 对话中只是提到的 PR 也可能被记为关联。
  - 已配对的远程机器可以查询同一字段，但测试时远程机器上还没有关联条目，自动记录是否生效待验证。
- **当前 thread**：
  - 插件接口只提供当前工作区，不提供当前打开的是哪个对话。
  - Orca 的本机数据库记录了每个工作区当前打开的标签页，包括远程工作区。
  - 这个数据库不是公开接口，切换后多久更新也没有测过。
- **额度**：账号额度只能在登录该账号的机器上查询，不能通过配对连接读取远程机器的账号。
- **状态栏**：每个状态栏条目最多 64 个字符，悬停提示最多 256 个字符。
- **插件运行方式**：
  - 插件只在安装它的机器上运行，不会同步到其他机器。
  - 每个需要运行代码的插件有一个后台进程，不按工作区增加。
  - 没有桌面界面的 Orca 服务端不能安装插件。
  - 需要后台进程的插件以用户身份运行，没有沙箱。

## 现有插件

没有找到能覆盖全部卡片内容的插件。

- **[Session Cockpit](https://github.com/Sorasukiawa/orca-session-cockpit)**：
  - 单个面板里包含上下文、用量、额度、Git 改动和待办。
  - 只读取本机的会话记录。
  - 按工作区挑选正在运行或最近更新的对话，所以在同一工作区切换 thread 时内容不变。
- **[Changes and PR](https://github.com/andypeters/orca-changes-and-pr)**：显示当前工作区分支对应的 PR 和检查结果，支持 macOS 与 Linux 远程主机，不显示 thread 关联的其他 PR。
- **[Git Workspace](https://github.com/ShawNova/orca-git-workspace)**：并列显示多个仓库的分支和改动，只跟随本机工作区。
- **[OS Vitals](https://github.com/pblobp/orca-plugins)**：显示系统状态，说明中没有提到远程机器。
- **[Vitals](https://github.com/uiuing/orca-device-monitor)**：显示多台机器的状态，默认通过 Orca 配对连接获取基础数据，绑定 SSH 后获取完整数据。
- **[Fleet Monitor](https://github.com/mswdev/orca-fleet-monitor)**：显示多台机器的状态，只走 Orca 配对连接，远程机器也安装后才有完整数据。

## 来源

- [Orca 插件接口文档](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-host-api.md)
- [Orca 插件开发文档](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md)
