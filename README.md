# Tabby SSH 快传（tabby-ssh-transfer）

在 Tabby 的 SSH 标签页右侧加一个「SSH 快传」面板：**把文件或文件夹拖到面板上即可上传，点击文件即可下载，也可以多选文件批量下载；右键文件/文件夹或空白处可以使用重命名、复制/移动、删除、新建、权限、下载、复制路径等操作**，不用依赖 SFTP。对于容器 / Pod 场景，可以在面板里输入一条命令（支持 alias，例如 `k2 exec -it pod -- bash`）进入目标 shell，然后直接对容器内文件上传、下载。适用于 SSHD 只开放交互式 shell 的堡垒机，也适用于普通 SSH 主机。

- 版本：0.14.0
- 平台：macOS（暂不支持 Windows / Linux）
- 已验证：Tabby 1.0.238（macOS arm64）；交互式 shell 堡垒机模式；普通 SSH shell 直连模式；OpenWrt 25.12.6（BusyBox v1.37.0, ash）精简环境
- 不再需要系统里安装 Node.js：传输引擎已打包进插件

## 功能

- **点击下载**：默认单击文件行即下载到本地下载目录（默认 `~/Downloads`），完成后显示大小与耗时；同名文件会自动改名为 `name (1).ext`，不覆盖。下载后做 SHA-256 与大小校验。
- **下载正在写入的文件**：右键文件选择「下载当前内容（不校验）」，按点击时的文件长度做快照下载，跳过 SHA-256 与大小校验；适合日志等仍在追加的文件。普通「下载」会一直读到文件尾并做校验，文件持续增长时可能一直不结束或校验失败。
- **点击行为可配置**：在「设置 → SSH 快传 → 点击文件时」可选：`单击左键立即下载`（默认）、`双击下载`（单击只选中、双击下载）、`仅右键菜单下载`（左键不下载，用右键菜单或多选）；对应的 `config.yaml` 配置是 `sshTransfer.fileClickMode`（`single` / `double` / `none`）。用触控板容易点混左右键时建议改成双击或仅右键。多选模式、点击目录进入和右键菜单不受影响；设置修改后立即生效。
- **多选下载**：点标题栏「多选」进入多选模式，点击文件行勾选（可「全选」），再点「下载所选」把选中的文件逐个下载到本地下载目录；全部成功后自动退出多选，恢复原有的点击行为。如果部分文件失败，会保持多选并只重新勾选失败项，方便重试；取消时保留原选择。切换目录会清空已选项；目录行始终是点击进入。
- **拖拽上传**：把文件或文件夹拖到面板任意位置；也提供「上传本地文件」和「上传本地文件夹」两个按钮。单个文件上传到当前目录；文件夹会在当前目录下创建同名文件夹并保留相对目录结构（包括空目录）。上传完成后做 SHA-256 校验。
- **上传冲突处理**：上传前会检查目标位置是否存在同名文件；有冲突时弹出对话框列出冲突项，可选择「跳过冲突」「自动重命名」（如 `name (1).ext`）或「覆盖」；文件夹上传会逐文件检查并统一处理冲突。跳过符号链接、特殊文件与 `.DS_Store`；「上传本地文件夹」按钮选择的文件夹若内部没有任何文件（只有空目录），不会创建远端目录（可改用拖拽文件夹）。
- **进度与取消**：上传、下载、复制/移动、删除、权限修改、下载文件夹等操作会在底部显示进度（文件名、第几项/共几项或百分比），并可点「取消」中断当前操作；取消后界面恢复可操作状态（已经执行完成的部分可能已生效）。下载文件夹取消时会清理远端临时归档。
- **右键菜单（文件 / 文件夹）**：在文件或文件夹行上右键，菜单包括：
  - **下载**（文件）/ **下载文件夹**（目录，下载到本地下载目录下的同名文件夹，已存在时自动加 ` (1)` 等后缀）。下载文件夹会优先在远端用 `tar` 打包后经现有传输通道取回，在本地校验条目后解压（保留空目录、跳过符号链接/特殊文件）；远端没有 `tar` 或打包失败时自动退回逐个文件下载；取消或失败会清理临时归档；
  - **下载当前内容（不校验）**（仅文件）：按点击瞬间的远端文件大小做快照，只读取该长度下载；下载期间远端文件继续追加不会影响这次下载，但本地拿到的是点击时的内容，不做 SHA-256 / 大小校验。适合日志、导出中等仍在写入的文件；需要完整且可校验的文件时仍用「下载」；
  - **重命名…**：输入新名称后回车确认（或点「重命名」按钮；Esc / 点空白处取消）。不移动文件位置，目标名称已存在时拒绝覆盖并给出提示；目录也可以重命名；
  - **复制 / 移动…**：输入目标目录（默认当前目录，支持相对路径按当前目录解析，也可点「浏览…」从目录列表中选目标目录），点「复制」或「移动」；目标目录不存在/不是目录会报错；确认前会检查目标冲突（同名项），可选择「覆盖」「跳过冲突项」或「取消」；阻止源与目标相同或把文件夹复制/移动到自身子目录内；
  - **复制路径**：把该项的远端完整路径复制到剪贴板（多选模式下右键已选文件时复制全部选中项路径，每行一个）；
  - **权限…**：修改八进制权限（支持 3–4 位，如 `755`、`4755`）、rwx 勾选网格以及 Setuid / Setgid / Sticky 复选框；支持「递归应用到文件夹内的所有内容」；远端账号为 root 时还可修改所有者 / 属组（带名称下拉候选）；非 root 账号隐藏所有者/属组；
  - **删除**：弹出确认框列出待删除项，包含文件夹时提示「文件夹及其中所有内容会被永久删除，无法恢复」；确认后逐项删除（目录递归删除）并汇总结果。
  - 多选模式下，如果右键的是已选文件，则删除 / 复制移动 / 复制路径 / 权限作用于整个选区；重命名仅作用于被右键的那一项。默认左键单击文件下载的行为保持不变（多选模式下左键仍为勾选；点击行为可在设置中改为双击或仅右键，见上）。
- **空白处右键**：在当前目录空白处右键，可「新建文件…」「新建文件夹…」「复制路径」「权限…」（新建时名称不能为空/`.`/`..`/含 `/`；目标已存在会报错；新建后自动刷新列表）。在文件行/文件夹行右键也提供「新建文件…」「新建文件夹…」入口。
- **快捷键**：焦点在面板上且不在输入框时，`F2` 重命名当前右键项（或多选中唯一选中的文件），`Delete` 打开当前右键项（或多选选中项）的删除确认框；`Esc` 关闭菜单/对话框。
- **右键尊重当前权限与类型**：重命名、新建、复制/移动、删除、权限、下载文件夹等操作都通过远端 shell 命令完成（`mv` / `cp -a` / `rm -rf` / `mkdir` / `chmod` / `chown` / `tar`），不依赖 SFTP。
- **文件列表**：目录点击进入，支持 `↑`、刷新、输入路径跳转、`~` 主目录；显示大小与修改时间。
- **资源识别**：堡垒机模式下自动展开资源菜单并选择资源：优先从终端里已输入的「正在连接 xxx…」推断，其次用配置的默认资源，最后在面板下拉里切换（切换会重新连接）。
- **两种远端**：
  - **堡垒机**：SSH 连接到堡垒机后在「操作命令」菜单里自动选择资源并进入目标机 shell；
  - **普通 SSH 主机（直连）**：没有资源菜单时自动识别为直连 shell，直接在当前主机上列目录/传输。
- **认证来源**：支持密码、私钥文件、SSH Agent 与 keyboard-interactive。按 SSH 配置的 `auth` 方式取凭据：密码取 profile 的 `options.password`（config.yaml 明文）→ Tabby 钥匙串 / vault（`PasswordStorageService`）；私钥取 `options.privateKeys` 中第一个可用文件（支持 `%h`/`%r` 占位符，跳过 `.pub`、PuTTY 格式与不存在的文件），私钥口令通过 Tabby 钥匙串按私钥内容哈希读取；Agent 使用 `SSH_AUTH_SOCK`。`auth` 为空时依次尝试密码 / 私钥 / Agent；都没有时会提示「没有可用的登录凭据」，请在 Tabby 该账号设置里保存密码、添加私钥，或确认 SSH Agent 正在运行，然后点「重试连接」。
- **默认远程路径**：连接成功（首次连接 / 重连 / 切换资源）后自动进入 `sshTransfer.remoteStartPath`（默认 `~`，即远端主目录）。支持 `~`、`~/子目录` 和绝对路径；留空表示保持远端登录后的默认目录。目录不存在或不是目录时会回退到默认目录并在底部提示原因；只在连接/重连/切换资源时应用，不会打断你手动浏览的目录。可在设置页「默认远程路径」或 `config.yaml` 修改。
- **快捷命令**：标题栏的闪电按钮打开快捷命令列表。可在设置页「快捷命令 → 执行方式」选择运行位置：
  - **面板内执行**（默认）：在**当前面板目录**通过传输引擎执行并弹出结果（命令、位置、退出码、耗时、输出），支持复制输出、取消（Ctrl-C）、超时（默认 60 秒，可在 `config.yaml` 为单条命令设置 `timeoutMs`）；输出上限 256 KB，超出会截断并提示；不支持交互式/TUI 命令，输出在命令结束后一次性显示（非流式）。
  - **当前终端执行**：把命令直接输入到当前 SSH 终端，由终端里的 shell 在终端当前目录执行，输出留在终端里，不弹出结果窗口；`confirm: true` 仍会先确认，`timeoutMs` 不生效（由终端控制）；焦点会自动交回终端。
  内置 5 条命令：查看磁盘（`df -h`）、查看内存（`free -h`）、查看进程（`ps aux --sort=-%cpu | head -20`）、目录大小（`du -sh * 2>/dev/null | sort -h`）、查看端口（`ss -lntp 2>/dev/null || netstat -lntp 2>/dev/null`）；可在设置页「快捷命令」按 `名称 | 命令` 每行一条增删改。对应配置项为 `sshTransfer.quickCommandTarget`（`panel` / `terminal`，默认 `panel`）。
- **进入容器 / Pod（命令进入目标）**：标题栏「多选」旁始终有「进入」按钮。点击后输入一条在**当前层**执行的命令（支持 `alias`，例如 `k2 exec -it pod_name -- bash`；命令只保存在当前面板内存中，不写入配置、不绑定主机），引擎把命令作为普通交互式命令发送到当前 shell，并自动探测是否已进入目标环境（比较进入前后的 PID 与主机名）。成功后面板标题显示「容器」（继续进入下一层后显示「容器 ×2」等），所有浏览、上传、下载、右键菜单与快捷命令都在当前目标 shell 内执行。**支持多层**：在容器里再次点「进入」可以继续进入下一层；点「返回」只退一层，并恢复进入该层前浏览的目录，直到回到登录机。如果进入命令出现 `password:`、`passphrase:` 或 `yes/no` 确认提示，会弹窗让你输入/确认（密码输入框为隐藏输入，内容只用于本次进入、不保存，报错中的回显会脱敏为 `******`）；取消会中止本次进入，不影响已有连接。**进入失败**（命令立即退出、没有切换环境、超时、语法错误等）时，对话框保留并显示原因，可以修改后重试；**进入后目标意外退出**（容器/Pod 被杀、目标命令自己执行了 `exit` 等，且不是点「返回」）时，面板停在错误状态并显示退出码，不会自动回到登录机继续传文件，需要重新连接后再进入。进入命令由快传面板自己的传输连接执行，不是 Tabby 终端，终端里不会显示执行过程；别名/函数需在当前 shell 的交互式配置（如 `~/.bashrc`）中可用。目标环境的常见 Linux 发行版自带的 shell 工具即可；OpenWrt/BusyBox 等精简环境会自动探测并用 `hexdump`/`awk`/`ls` 等回退方案（见上），只有 `sh` 和 `base64`/`hexdump` 都没有时才会报错。
- **精简环境兼容（OpenWrt / BusyBox 等）**：进入目标后会探测远端可用工具。即使目标环境没有 `base64`、`stat -c`、`find -printf`、`stty`、`sha256sum` 等常见 GNU 工具，也会自动改用 `hexdump`/`hexdump -R`、`ls -ld`、`ls` 循环、`awk` 等 BusyBox 可用方案完成列目录、下载、上传与快照下载（不校验）；所需的最小能力是 `sh` + `base64` 或 `hexdump`。提示符中的 OSC 终端标题序列（如 OpenWrt 的 `\e]0;...\a`）也已兼容，不会因此误判「等待目标提示符超时」。
- **版本更新检查**：「设置 → SSH 快传」中「启用面板」下方新增「版本更新」行。打开设置页时自动检查 npm 上的最新版本（最多每 6 小时一次），也可点「检查更新」手动检查（10 分钟内不会重复请求）。发现新版本时按钮变为「前往插件市场」，点击直接打开 Tabby 的 设置 → 插件 页，由 Tabby 插件管理器升级；插件不会自动下载或安装。检查失败只显示原因，不影响使用；结果缓存在 `localStorage`，重启 Tabby 不会立即重复请求。
- **通道保活**：针对服务器设置 OpenSSH `ChannelTimeout`（例如 `session=10m`）导致空闲通道被断开的情况，面板的传输通道空闲时每隔 `sshTransfer.channelKeepaliveInterval` 秒发送一个空回车（真实通道数据，不执行命令、不写历史记录、界面无感），从而重置服务器的通道空闲计时；默认 60 秒，设为 0 关闭，范围 0–3600。修改后下次连接 / 重连生效，可在设置页「通道保活间隔」或 `config.yaml` 修改。**仅保活快传面板自己的传输连接**；Tabby 终端是另一条独立的 SSH 连接，不会被这个机制保活（终端被 `ChannelTimeout` 断开时需要服务端放宽或豁免，或重新连接）。该间隔应明显小于服务器的 `ChannelTimeout`。在 `~/.ssh/config` 里的 `ChannelTimeout` 不会作用于本插件（插件不读取 OpenSSH 客户端配置）；只有服务端（sshd_config）的 `ChannelTimeout` 才会影响连接。
- **配置方式**：`config.yaml` 的 `sshTransfer` 段，或 Tabby 设置页「SSH 快传」（两者读写同一份配置）。
- **钉住 / 收起**：标题栏最右的图钉按钮可取消钉住，把右侧面板收成一条窄把手（图钉 + 竖排「快传」）；点把手重新展开。收起时传输连接保持在后台，不会重连；状态保存在 `sshTransfer.pinned`（默认 `true`）。

## 安装

### 方式一：从 Tabby 插件市场安装（推荐，需要联网）

1. 打开 Tabby 的 **设置 → 插件**（Plugins）；
2. 搜索 `ssh-transfer`（或完整包名 `tabby-ssh-transfer`），在列表中找到本插件并点击安装；
3. 重启 Tabby，连接已列入配置的 SSH 主机，右侧会出现「SSH 快传」面板；
4. 首次使用请先到 **设置 → SSH 快传** 填写要启用的 SSH 主机。

插件市场安装由 Tabby 通过 npm 下载，不需要使用者安装 Node.js。发布到 npm 的包只包含 `dist/index.js`、`README.md`、`CHANGELOG.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md` 和 `package.json`，不包含源码、截图与离线安装脚本。

> 兼容性：当前在 macOS + Tabby 1.0.238 上验证；升级 Tabby 后如果面板没有出现，请先回退到离线包或旧版插件。

### 方式二：离线包安装（无需联网）

使用者拿到 `tabby-ssh-transfer-0.14.0.zip`：

```bash
unzip tabby-ssh-transfer-0.14.0.zip
cd tabby-ssh-transfer-0.14.0
./install.sh
```

安装脚本做这几件事：

1. 检查 macOS 与 Tabby 目录；
2. 如果检测到旧版快传插件已安装，把它移动到
   `~/Library/Application Support/tabby/plugin-backups/<旧插件名>-<时间戳>/`，
   并把备份路径写到 `plugin-backups/last-backup.txt`；
3. 把新插件复制到 `~/Library/Application Support/tabby/plugins/node_modules/tabby-ssh-transfer/`；
4. 把回退脚本放到 `~/Library/Application Support/tabby/tabby-ssh-transfer-rollback.sh`；
5. 提示重新启动 Tabby。

安装前请先完全退出 Tabby（⌘Q）；如果没退出，脚本会提示并退出。也可 `./install.sh --force` 让脚本结束 Tabby 进程后再安装。

> 同一时间只应启用一个快传插件：`install.sh` 会把旧版快传插件移走并备份。
>
> 安装后默认**不启用任何主机**（`sshTransfer.hosts` 为空）：首次使用时请打开 Tabby 的 **设置 → SSH 快传**，在「生效的 SSH 主机」里填入目标主机（每行一个，如 `bastion.example.com:2222`），或直接编辑 `config.yaml`。保存后面板会立即挂载，无需重启。

## 使用

1. 启动 Tabby，连接目标 SSH 主机（需已列入 `sshTransfer.hosts`）；
2. 右侧出现「SSH 快传」面板，标题旁显示 `资源 2` 或 `直连 host:port`；
3. 等状态变为已连接后会列出当前目录（默认进入 `~` 主目录，可在设置里改默认远程路径；留空则保持登录后的默认目录）；
4. 点击文件下载（默认单击；可在设置 → SSH 快传 → 点击文件时改为双击或仅右键菜单）/ 点「多选」勾选多个文件后点「下载所选」/ 拖文件或文件夹到面板上传（或点上传按钮）；右键文件或文件夹可下载/下载文件夹、新建文件/文件夹、重命名、复制/移动（可点「浏览…」选目录）、复制路径、改权限、删除；在列表空白处右键可新建文件/文件夹；上传遇到同名文件会弹出冲突处理；底部进度条显示进度并带「取消」按钮，出错时会显示原因和「重试连接」。如果文件仍在被写入（如日志），普通下载可能一直不结束或最后校验失败，改用右键「下载当前内容（不校验）」按点击时的大小快照下载。
5. 要把文件传进容器 / Pod：点标题栏「进入」，输入在当前层执行的命令（支持 alias，如 `k2 exec -it pod_name -- bash`）并回车。进入成功后面板标题显示「容器」，之后的浏览、上传、下载、右键与快捷命令都在容器内生效；在容器里可以再次点「进入」进入下一层（显示「容器 ×2」等），点「返回」只退一层并恢复上一层的浏览目录。进入失败时对话框会保留并显示原因，可以修改命令后重试；密码 / passphrase / yes-no 确认提示会弹窗；目标意外退出（例如容器/Pod 被杀）时面板会停在错误提示，不会自动回落登录机，需要重新连接后再进入。
6. 点标题栏的闪电按钮打开快捷命令列表，选择一条命令即可执行：默认在面板内当前目录执行并弹出结果窗口；如果希望命令直接在当前 SSH 终端里运行，可在 设置 → SSH 快传 → 快捷命令 → 「执行方式」选择「当前终端执行」。可在同一处修改命令列表。
7. 如果服务器配置了 OpenSSH `ChannelTimeout` 且面板连接在空闲时会被断开，可在 设置 → SSH 快传 → 「通道保活间隔」调整心跳秒数（默认 60，设为 0 关闭，需明显小于服务器的超时值）；修改后点一次「重连」或重开标签页生效。此机制只保活快传面板自己的传输连接，Tabby 终端是独立连接，不会被它保活。
8. 点标题栏最右的图钉按钮可把面板收起为右侧窄条，再点窄条重新展开（不会重新连接）。
9. 需要检查插件更新时，打开 设置 → SSH 快传 → 「版本更新」：打开设置页会自动检查（最多每 6 小时一次），有新版本时点「前往插件市场」跳到 Tabby 的 设置 → 插件 页升级。

注意：

- 在堡垒机标签页里**不要点 Tabby 自带的 SFTP 按钮**（以及其它自动打开 SFTP 的插件）：该堡垒机收到 SFTP 通道请求会直接断开整条 SSH 连接。本插件只走交互式 shell 通道，不打开 SFTP。
- 如果使用者也装了 `tabby-sftp-panel`，它在堡垒机上自动打开 SFTP 会导致「session closed / Press any key to reconnect」；请在它的配置里排除堡垒机主机，或卸载它。仅想用本插件时不需要它。

## 配置

配置文件：`~/Library/Application Support/tabby/config.yaml`（资源库）。在顶层加 `sshTransfer`，例如：

```yaml
sshTransfer:
  enabled: true
  hosts:
    - bastion.example.com:2222   # 换成你要启用面板的主机
  width: 340
  pinned: true
  defaultResource: '2'
  downloadDir: ~/Downloads
  fileClickMode: single
  remoteStartPath: '~'          # 默认远程路径：~ 主目录 / ~/子目录 / 绝对路径；留空保持登录默认目录
  quickCommandTarget: panel     # 快捷命令执行方式：panel 面板内执行（结果弹窗）/ terminal 当前终端执行
  channelKeepaliveInterval: 60  # 通道保活：空闲时每隔多少秒发送空回车重置服务器 ChannelTimeout；0 关闭
  # quickCommands:              # 快捷命令（不写则使用内置 5 条）
  #   - name: 查看磁盘
  #     command: df -h
  #   - name: 清理日志（确认后执行）
  #     command: find /var/log -name '*.log' -delete
  #     confirm: true
  #     timeoutMs: 120000
```

| 键 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。`false` 时不挂载任何面板。 |
| `hosts` | `[]`（默认不显示任何面板） | 在哪些 SSH 主机上显示面板。`host:port` 精确匹配；`host` 匹配该主机任意端口；`*` 匹配所有 SSH 主机；`host:*` 同 `host`。空数组表示全部不显示。 |
| `width` | `340` | 右侧面板宽度（240–560）。 |
| `pinned` | `true` | 是否钉住面板。`false` 时面板收起为右侧约 28px 的窄把手（点把手可重新展开并写回 `true`）；也可在面板标题栏点图钉按钮切换。 |
| `defaultResource` | `'2'` | 堡垒机资源菜单默认选择项：序号、IP 或名称片段。终端里识别到「正在连接 …」时以识别结果为准；直连模式忽略。 |
| `downloadDir` | `'~/Downloads'` | 点击下载的本地保存目录，支持 `~`。 |
| `fileClickMode` | `'single'` | 点击文件的默认行为：`single` 单击左键立即下载；`double` 单击只选中、双击下载；`none` 左键不下载，仅右键菜单 / 多选下载。非 `double` / `none` 的值按 `single` 处理。 |
| `remoteStartPath` | `'~'` | 连接/重连/切换资源成功后自动进入的远端目录。`~` 表示远端主目录，`~/子目录` 表示主目录下的子目录，绝对路径按原样使用（相对路径按远端主目录解析；不支持 `~用户名`）；留空则保持登录后的默认目录。目录不存在或不是目录时回退到默认目录并提示。 |
| `quickCommandTarget` | `'panel'` | 快捷命令执行方式：`panel` 在面板内通过传输引擎在当前面板目录执行并弹出结果窗口；`terminal` 把命令直接输入到当前 SSH 终端，由终端里的 shell 执行，输出留在终端里（`confirm` 仍生效，`timeoutMs` 不生效）。设置页「快捷命令 → 执行方式」可切换。 |
| `channelKeepaliveInterval` | `60` | 通道保活间隔（秒，0–3600）：面板传输通道就绪且无进行中请求时，若空闲达到该间隔就发送一个空回车作为真实通道数据，重置服务器 OpenSSH `ChannelTimeout` 的通道空闲计时；`0` 关闭。应明显小于服务器的 `ChannelTimeout`。修改后下次连接 / 重连生效，设置页「通道保活间隔」可改。只保活快传面板自己的连接，不能保活 Tabby 终端连接。 |
| `quickCommands` | 5 条内置命令 | 快捷命令列表，数组项 `{ name, command, confirm?, timeoutMs? }`：`name` 显示名称，`command` 在远端 shell 执行（可含管道），`confirm: true` 执行前弹确认框，`timeoutMs` 为该命令的超时毫秒数（默认 60000，范围 1000–3600000）。设置页里按 `名称 | 命令` 每行一条编辑（只按第一个 `|` 分割）；不写或空数组时使用内置 5 条命令；输出上限 256 KB。 |

也可在 Tabby 的 **设置 → SSH 快传** 里修改上述项（改完立即保存到 config.yaml）。设置页的修改会立即生效：关闭开关或主机不再匹配时面板会卸载，重新打开/匹配时自动挂载并重连；修改宽度会实时调整面板宽度。

进入容器 / Pod 的命令在面板标题栏的「进入」对话框中临时输入，只保存在当前面板内存中，不写入 `config.yaml`，也不绑定主机。

挂载规则：

- 只有 SSH 标签页、且 `enabled` 为真、且 `host:port` 命中 `hosts` 时才挂载；未列入 `hosts` 的 SSH 标签页不会显示面板，也不会启动连接；
- 分屏（Split）标签页按**当前聚焦的子标签**判断：聚焦到未配置的主机时面板会隐藏/卸载，切回匹配的主机后再出现并重新连接；
- 挂载与 `hosts` 的判断在标签页出现/变化/配置保存后刷新，无需重开标签；
- 直连主机只要写进 `hosts`（或用 `*`）就能用，上传/下载/列表方式相同。

## 回退到旧版快传插件

新插件安装时，旧插件会被自动备份。回退：

```bash
# 先完全退出 Tabby（⌘Q）
~/Library/Application\ Support/tabby/tabby-ssh-transfer-rollback.sh
# 或：./install.sh 同级目录里的 rollback.sh（在解压目录里执行，若它仍指向同一 Tabby 数据目录）
```

回退脚本会：

1. 删除 `plugins/node_modules/tabby-ssh-transfer/`；
2. 从 `plugin-backups/last-backup.txt` 指向的目录恢复旧版快传插件；
3. 提示重新启动 Tabby。

如果备份不存在，脚本只会删除新插件并给出提示。回退后按旧插件的用法即可（旧插件仍需要系统 Node.js）。

再切回新插件时，重新执行 `./install.sh` 即可（它会再次备份当前的旧插件）。

## 工作原理

- 插件渲染进程内直接建立独立的 `ssh2` 连接（支持密码、私钥文件、SSH Agent 与 `keyboard-interactive`），打开交互式 shell（PTY 200x44）；
- **不调用 SFTP/SCP/direct-tcpip/exec**；列目录、下载、上传全部通过在远端 shell 里执行 `pwd` / `find` / `gzip | base64` / `base64 -d` 等命令完成；
- 下载：远端 `gzip -1 -c -- file | base64 -w0`，用随机标记包住输出；本地流式 base64 解码 → gunzip → 写 `.part`，同时算 SHA-256，校验后重命名；
- 下载正在写入的文件：右键「下载当前内容（不校验）」先用 `stat -c %s` 取长度快照，再用 `head -c <快照大小> -- 文件 | gzip -1 -c | base64 -w0` 只读取快照范围；本地仍走流式解码/解压与 `.part` 重命名，但跳过 SHA-256 与大小校验，进度以快照大小为分母。普通下载会一直读到文件尾；远端文件持续追加时可能永远不结束，且内容变化后 SHA-256 / 大小校验必然失败；
- 上传：本地 base64 流式发送，远端 `stty -icanon -echo; head -c N | base64 -d > tmp; mv tmp dest`，完成后对比远端 `sha256sum` 与本地哈希；上传文件夹时先 `mkdir -p` 创建远端目录，再逐个文件上传；
- 重命名：远端 shell 执行 `[ -e 目标 ]` 检查后用 `mv -- 旧 新` 完成，不覆盖已存在的目标；右键菜单其他操作：新建用 `: > 文件` / `mkdir`；删除用 `rm -rf`；复制/移动用 `cp -a` / `mv`（冲突确认后先删目标）；权限用 `chmod -- 八进制` / `chown -- 用户:组`（可选 `-R` 递归）；
- 下载文件夹：远端 `tar -czf /tmp/qft-dl-<随机>.tgz -C 父目录 ./文件夹`，通过现有下载通道取回后在本地用 `tar -tzf` 校验全部条目（拒绝绝对路径与 `..`）再解压，并移除符号链接；最后清理本地与远端归档；
- 长任务通过引擎的 `cancel()` 向远端 shell 写 Ctrl-C 并拒绝等待中的请求，进度由 engine 事件驱动底部进度条；
- 认证：密码、私钥（读取首个可用私钥文件，私钥口令经 Tabby 钥匙串按内容哈希读取）或 SSH Agent 通过 ssh2 连接参数完成；`keyboard-interactive` 用密码/口令兜底；
- 默认远程路径：连接进入目标机 shell 后，先用 `home` 取远端主目录并解析配置，再用 `stat` 校验目标目录存在且是目录，通过后 `cd` 进入；失败则回退到登录默认目录并提示；
- 快捷命令：面板内执行时通过引擎的 `exec` 在远端 shell 里执行 `( cd -- <当前面板目录> && eval <命令>; echo "<随机标记>$?" ) 2>&1 | head -c 262144`，从输出中提取退出码并去掉标记；超过 256 KB 时截断并提示；取消时向远端发送 Ctrl-C，超时后同样取消并显示「命令执行超时」；当前终端执行时通过终端的 `sendInput` 把 `命令 + 回车` 直接送入当前 SSH 会话，然后焦点交回终端，不经过引擎的 `exec`；
- 精简环境：进入目标或首次操作前先探测远端工具（`ensureCaps`，结果按当前层缓存，进出目标会清空）；`find` 不支持 `-printf` 时改用 shell 循环 + `ls -ld` + `date -r` 生成同样的 NUL 分隔记录；`base64` 缺失时用 `hexdump -v -e '1/1 "%02x"'` 编码/用 `hexdump -R` 或 `awk` 解码；`stat -c`、`stty` 缺失时分别回退到 `ls -ld` 解析和十六进制上传（`head -c N | hexdump -R`/`awk` 解码）；`sha256sum` 缺失的快照下载会跳过校验。
- 进入目标：建立连接并进入登录机 shell 后，`enterTarget` 把用户输入的命令包成 `M=<标记>; echo ${M}_RUN; <命令>; echo ${M}_EXIT:$?` 写入**当前层的交互式 shell**（因此 `alias`、shell 函数、脚本都可以用）；引擎维护一个目标栈（每层记录标记、命令、PID/主机与入口目录），支持多层进入：在目标内再次 `enterTarget` 会压入新层，检测到 `_EXIT:<状态码>` 或新目标提示符后，在当前 shell 里执行 `pwd; echo <标记>_T:$$:<hostname>` 探测 PID 与主机名，并与进入前身份比较，只有明显不同才认为已进入目标；随后把引擎标记为 `targeted`，之后所有 list / upload / download / 右键命令 / 快捷命令都在当前目标 shell 里执行。进入期间检测 `password:` / `passphrase:` / `yes/no` 提示并派发 `target-prompt` 事件，由面板弹窗收集输入后通过 `supplyTargetPassword` 写入当前 shell；输入只保存在内存中，错误信息中的敏感回显会脱敏。失败（命令立即退出、未切换环境、超时、语法错误）会回滚该层并把原因作为普通错误返回，面板保留输入框供修改。点「返回」时引擎只在当前目标 shell 写入 `exit` 并等待该层 `_EXIT` 标记，弹出该层、用 `pwd` 刷新上一层目录并派发 `expected: true` 的 `target` 事件（面板会恢复进入该层前浏览的目录）；如果目标命令自己退出/被杀导致在非用户返回状态下看到 `_EXIT`，引擎清空目标栈并派发 `expected: false` 的 `target` 事件，面板停止传输引擎并停在错误提示，不会自动回落登录机继续传文件；
- 通道保活：引擎记录 `lastActivity`（收到数据、发送数据、进入就绪状态后更新），仅在面板通道已就绪且没有等待中的请求时，空闲达到 `channelKeepaliveInterval` 秒就向远端 shell 发送一个 `\r` 空回车；这是真正的通道数据，会重置 sshd 的 `ChannelTimeout` 计时（OpenSSH 只按通道 I/O 刷新；连接级 `keepalive@openssh.com` 全局请求不算通道 I/O）。上传/下载/列目录等有数据读写的操作本身就会刷新计时，不会额外发送心跳；长时间没有输出的静默命令执行期间仍可能触发服务器超时。引擎原有的 ssh2 连接级 keepalive（15 秒）继续保留；
- 版本更新检查：`src/update.ts` 通过 HTTPS 读取 npm registry 的 `tabby-ssh-transfer` 最新版本（失败时回退 npmmirror），结果缓存到 `localStorage`；自动检查间隔 6 小时，手动检查间隔 10 分钟；不下载、不安装，发现新版本时只提示并打开 Tabby 的 设置 → 插件 页。
- 传输数据走 SSH 的 shell channel，不是 stdio；文件大小不受限制，受会话时长/磁盘空间/网络速度限制（实测约 2–3 MB/s，10MB 上传约 4s、下载约 6s）；
- 不支持断点续传、并行传输与「暂停/续传」；下载正在写入的文件需用右键「下载当前内容（不校验）」，该模式不做完整性校验、可能拿到不完整的内容；取消会向远端命令发送 Ctrl-C，已经完成的部分不会回滚（复制/移动/删除可能部分生效）；不支持本地标签页面板、不支持「打开 / 用默认应用打开」；下载文件夹依赖本地 `tar`（macOS 自带），远端缺少 `tar` 或打包失败时退回逐个文件下载；右键菜单 / 空白处新建等操作需要远端具备 `mv`/`cp`/`rm`/`mkdir`/`chmod`/`chown`/`tar` 等命令（常见 Linux 发行版均有）；`chown` 需要远端为 root；`hexdump` 回退模式对 `hexdump` 的 `-R`/`awk` 支持有要求（BusyBox 默认可用）；复制冲突时「覆盖」会先删除目标同名文件/文件夹再复制/移动；文件夹上传跳过符号链接与特殊文件，不保留文件权限/时间戳；只使用第一个可用的私钥文件（`options.privateKeys` 顺序），不支持 PuTTY `.ppk` 格式；私钥口令只从 Tabby 钥匙串读取，若未保存则无法解密带口令的私钥；
- 引擎里对输出缓冲和背压做了处理（`pause`/`resume`、`write` 回调），内存占用与文件大小无关。

## 故障排查

- **面板不出现**：检查 `config.yaml` 里 `sshTransfer.enabled` 是否为 true、`hosts` 是否包含当前 `host:port`（默认 `hosts` 为空，需要在设置页或 `config.yaml` 里自行添加目标主机）；保存配置后稍等或重开标签页；查看 `~/Library/Application Support/tabby/log.txt` 是否出现 `[ssh-transfer] mounted panel` 和加载错误。
- **提示没有可用的登录凭据**：在 Tabby 里编辑该 SSH 配置并保存密码、添加私钥（Set password / 关联私钥文件），或确认 SSH Agent 正在运行；然后点面板「重试连接」。认证来源见上。
- **连接超时/菜单识别失败**：本插件对堡垒机菜单的识别基于 `操作命令` 或 `[n] user@IP (name)` 行与提示符；如果堡垒机菜单改版，请反馈实际菜单文本。直连模式下目标机提示符需以 `#` 或 `$` 结尾。
- **改密码 / 换私钥后连不上**：面板每次连接都会读取当前 config.yaml / 钥匙串里的最新凭据；改完密码、换私钥或更新私钥口令后重开 SSH 标签页或重启 Tabby 即可。
- **拖拽没反应**：确认拖的是本地文件或文件夹（不是从压缩包/网盘虚拟目录里拖出的项）；Electron 拖拽路径通过 `webUtils.getPathForFile` 获取。
- **上传时出现「目标已存在」**：选择「覆盖」「跳过冲突」或「自动重命名」；文件夹上传会统一处理所有冲突文件。
- **F2 / Delete 没反应**：先点一下面板（让焦点不在输入框/终端里），或直接用右键菜单；F2 重命名右键项或多选中唯一选中的文件，Delete 打开删除确认框。
- **下载文件夹失败 / 很慢**：先确认远端有 `tar`；失败会自动退回逐文件下载。大目录打包需要时间，可点「取消」。
- **下载日志 / 正在写入的文件一直不结束、进度很慢或校验失败**：普通「下载」执行 `gzip -1 -c -- 文件`，需要读到文件尾（EOF）才能结束；远端文件持续追加时可能永远读不到 EOF，且文件内容变了导致 SHA-256 / 大小校验必然失败（实测一个持续增长的日志用普通下载 12 秒仍未结束，进度超过了快照大小）。右键文件选择「下载当前内容（不校验）」，按点击时的大小快照下载并跳过校验；下载过程中文件继续增长不影响这次下载。该模式可能拿到不完整的内容；需要完整文件时请先停止写入再用普通「下载」。
- **取消后长时间停在「正在取消...」**：取消会向远端命令发送 Ctrl-C 并拒绝等待中的请求，正常情况下界面会立即恢复（实测 0% / 5% / 66% 的下载与增长文件取消均在 1 秒内恢复）。若仍卡住，点「重新连接」恢复连接，并查看 `~/Library/Application Support/tabby/log.txt` 中的 `[ssh-transfer]` 日志；如果下载的是正在写入的文件，普通下载本身可能永远不会正常结束，请改用「下载当前内容（不校验）」。
- **取消后部分操作仍生效**：取消是发送 Ctrl-C 中断远端命令，已经完成的复制/移动/删除不会回滚。
- **默认远程路径没有生效 / 提示「默认路径不可用」**：确认路径在远端存在且是目录（`~`、`~/子目录` 或绝对路径）；默认路径只在连接/重连/切换资源时应用，手动切换目录后不会自动跳回；修改配置后点一次「重连」或重开标签页。`~用户名` 形式不支持，请写绝对路径。
- **快捷命令超时 / 输出被截断**：默认超时 60 秒，可在 `config.yaml` 的对应命令项设置 `timeoutMs`（毫秒）；输出超过 256 KB 会被截断（结果框会提示）；交互式 / TUI 命令（如 `top`、`vim`、需要输入的命令）不支持，请改用非交互命令（如 `top -b -n 1 | head`）。
- **快捷命令执行失败**：结果框会显示退出码与错误输出；检查命令是否依赖交互式终端、当前目录是否正确（面板内执行时在面板当前目录执行），以及远端是否存在对应命令（如 `ss`/`netstat`）。
- **当前终端执行时命令没反应或打进了别的程序**：terminal 模式直接把命令输入到当前终端，请确认终端处于 shell 提示符（不要在 `vim`、`top`、`less` 等交互程序里触发）；此模式下没有结果弹窗、退出码与超时控制，输出直接留在终端里；`confirm: true` 仍会先弹确认框。
- **服务器配了 `ChannelTimeout`（如 `session=10m`），面板通道空闲后被断开**：确认 `sshTransfer.channelKeepaliveInterval` 小于服务器的 `ChannelTimeout`（默认 60 秒，设为 0 则关闭）；修改后点一次「重连」或重开标签页生效。可以用 `sshd -T | grep -i channeltimeout` 确认服务端实际生效的配置；`~/.ssh/config` 里的 `ChannelTimeout` 不会作用于本插件（插件不读取 OpenSSH 客户端配置）。另外，OpenSSH 9.7 等版本中仅写 `session=5m` 可能匹配不到交互 shell（会话通道内部类型为 `session:shell`），实测需写 `session*=5m` 之类的通配模式才生效；不同服务端版本行为可能不同，以服务端实际生效为准。
- **配了通道保活，但 Tabby 终端空闲后仍被断开**：该机制只保活快传面板自己的传输连接。Tabby 终端使用另一条独立的 SSH 连接，插件无法向它发送通道数据，需要服务端放宽/豁免该连接的 `ChannelTimeout`，或接受断开后重连。
- **面板内执行长静默命令期间通道被断开**：上传/下载/列表等有 I/O 的操作会刷新通道计时，但长时间无输出的命令执行期间不会发送心跳；可缩短命令、分步执行，或把执行方式改为「当前终端执行」（终端通道的保活由终端自身决定）。
- **OpenWrt / BusyBox 环境进入目标或列表为空**：0.14.0 起兼容 OSC/标题序列与 BusyBox 工具差异；确认使用 0.14.0 或更高版本，并在目标内用 `command -v base64 hexdump awk ls date cut` 确认至少具备 `sh` + `base64`/`hexdump`。如果仍提示「等待目标提示符超时」，把该环境实际提示符（含 `\e]0;...` 序列）反馈给我们。
- **进入多层 / 密码提示**：进入命令出现 `password:`、`passphrase:` 或 `yes/no` 确认提示时会弹窗；密码框是隐藏输入，输入只用于本次进入、不保存，错误信息里的回显会脱敏。`返回` 只退一层并恢复上一层的浏览目录；`进入` 在任意层都可用，可继续进入下一层。如果进入命令只在本机（不在快照/容器内）提供 alias，需先进入对应环境或用绝对路径/脚本。
- **版本更新按钮显示的版本不是最新**：打开设置页会自动检查（最多每 6 小时一次），手动检查 10 分钟内不会重复请求；可等待缓存过期、重启 Tabby 或直接到 设置 → 插件 页搜索 `ssh-transfer` 手动升级。按钮显示「已是最新版本」时，当前版本已经与 registry 返回结果一致；检查失败会显示原因（网络不可用不影响面板传输）。
- **「进入」失败 / 提示命令已退出或仍在登录机上**：确认输入的命令可以在引擎的登录 shell 里正常执行（例如先在面板的快捷命令里执行 `type k2` 或在终端里测试），命令执行完并回到登录提示符即会被判定为「没有进入目标」。进入命令由快传面板自己的交互式 SSH shell 执行，Tabby 终端里临时定义的 alias/函数、`cd` 后的目录不会带过去；`alias` 应在 `~/.bashrc` 等交互式配置里定义。语法错误时输入框会保留，修改后重试即可，不需要重连。
- **进入容器后上传/下载/列表失败**：目标容器需要具备 `sh`、`base64`、`sha256sum`、`find`、`stat`、`gzip`、`tar`、`stty` 等命令（精简镜像可能缺少其中一些）；可用 `k2 exec -it pod -- bash` 进入容器后执行 `command -v sh base64 sha256sum find stat gzip tar stty` 确认，缺工具时相关操作会报错，补齐镜像或改用含这些工具的目标环境。
- **进入容器后目标意外退出**：面板会显示「目标会话已退出（退出码 X），快传已停止」，这是为了避免容器退出后静默地把文件传到登录机上；此时点「重新连接」回到登录机，再点「进入」重新进入即可。点「返回」或目标 shell 正常执行 `exit` 属于预期退出，会正常回到登录机。
- **容器里的命令提示符不是 `#` / `$` 结尾**：进入检测依赖标准交互式 shell 提示符（最后一行以 `#` 或 `$` 结尾）；如果目标环境使用特殊提示符，可能需要调整镜像的 shell 提示符后才能进入。
- **和 tabby-sftp-panel 冲突/断线**：见上文「使用」里的提醒。
- **回退**：见上节。

日志：`~/Library/Application Support/tabby/log.txt`（渲染层 `console.log` 会写入其中；搜索 `ssh-transfer` 过滤）。

## 目录结构

```
tabby-ssh-transfer/
├── src/
│   ├── index.ts             # Angular 模块，注册配置 / 设置页 / 挂载引导
│   ├── config.ts            # sshTransfer 配置默认值与接口
│   ├── settings.ts          # 设置 → SSH 快传 页面
│   ├── toolbar.ts           # 引导挂载服务实例化
│   ├── mount.service.ts     # 挂载/卸载面板，匹配主机，轮询标签变化
│   ├── panel.component.ts   # 右侧面板 UI 与拖拽/点击逻辑
│   ├── engine.ts            # 传输引擎（ssh2、shell 协议、校验）
│   ├── engine-client.ts     # 面板 ↔ 引擎的进程内接口
│   ├── update.ts            # 版本更新检查（npm registry + localStorage 缓存）
│   └── typings.d.ts         # tabby-core / tabby-settings 最小类型声明
├── test/                    # 引擎 harness 与直连 mock 测试
├── webpack/                 # 构建配置（ssh2 打包进 bundle）
├── scripts/package-offline.sh
├── .github/workflows/ci.yml # GitHub Actions：typecheck / build / 直连测试
├── install.sh / rollback.sh
├── CHANGELOG.md
└── README.md
```

## 构建与打包（开发者）

以下命令都在源码工程根目录（即包含 `package.json` 的 `tabby-ssh-transfer/` 目录）执行，`$PWD` 就是该目录。只是给使用者安装插件时不需要这些命令，直接用离线包里的 `install.sh` 即可。

```bash
cd tabby-ssh-transfer
npm install --cache "$PWD/.npmcache" --no-audit --no-fund
npm run typecheck
npm run build          # dist/index.js
npm run package        # 生成 dist-offline/tabby-ssh-transfer-0.14.0.zip（含安装/回退脚本）
```

CI：`.github/workflows/ci.yml` 在 push 到 `main` 或 Pull Request 时自动执行 typecheck、build、直连模式测试（含多层进入目标与密码提示）、通道保活测试、版本更新检查单测与 npm 包内容检查。

测试：

```bash
# 直连模式（本地 mock SSH 服务器，不需要真实环境；会先把 src/engine.ts 编译到 test/build/）
# 覆盖密码认证 + 私钥认证、list/upload/download/rename、下载当前内容（快照、不校验）、多层 enterTarget/exitTarget（含目标内上传/下载、密码提示）、以及 stat/create/copy/move/remove/chmod/chown/identity/exec 等右键引擎命令
npm run test:direct
# 通道保活（本地 mock SSH 服务器模拟 ChannelTimeout；验证 0 关闭、1 秒心跳存活、默认 60 秒超时关闭）
npm run test:keepalive
# 版本更新检查（版本比较、缓存与节流逻辑；mock fetcher）
npm run test:update
# 真实堡垒机（先编译引擎，再设置密码运行；会创建目标机 /tmp 下的临时文件并在结束时清理，需自行确认）
npm run test:prepare
TABBY_TRANSFER_PASSWORD=... node test/engine.harness.js --host <主机> --user <用户名> --resource 2 --size 2097152
# 可选：加 --target 'bash --noprofile --norc' --target2 'bash --noprofile --norc'（或 'k2 exec -it pod -- bash'）在进入目标后做上传/下载/多层进入并逐层退出回登录机校验
# 右键菜单引擎命令（create/stat/chmod/chown/copy/move/remove 等；会在目标机 /tmp 下建临时目录并清理）
TABBY_TRANSFER_PASSWORD=... node test/context.harness.js --host <主机> --user <用户名> --resource 2
# 也可以用环境变量 TABBY_TRANSFER_HOST / TABBY_TRANSFER_USER 代替 --host / --user
```

### 发布到 npm（维护者）

首次发布前先登录 npmjs.com 账号（需完成邮箱验证；如开启 2FA，发布时会要求 OTP）。`tabby-ssh-transfer` 包名需保持无 scope。

```bash
npm run typecheck
npm run build
npm pack --dry-run   # 确认只包含 dist/index.js、THIRD_PARTY_NOTICES.md、CHANGELOG.md、README.md、LICENSE、package.json
npm publish --access public
```

`prepublishOnly` 已配置为自动执行 `typecheck + build`；`files` 字段只发布 `dist/index.js`、`THIRD_PARTY_NOTICES.md` 与 `CHANGELOG.md`（README、LICENSE、package.json 由 npm 自动附带），源码、截图和离线 zip 不会进入 npm 包。之后发新版需先更新 `package.json` 的 `version` 再 `npm publish`；同一版本号不能重复发布。

发布后可用 Tabby 插件管理器同款接口确认索引：
`https://registry.npmjs.com/-/v1/search?text=keywords%3Atabby-plugin%20ssh-transfer&size=250`。

## 安全说明

- 插件只使用当前 SSH 配置的凭据（密码、私钥或 SSH Agent）去连接同一个 SSH 服务器，不额外外发任何数据；
- 密码 / 私钥口令只保存在插件进程内存中，不写入磁盘、不打印到日志，也不通过子进程环境变量传递；
- 传输仍通过该 SSH 服务器的会话进行，受其审计和策略约束；请只在你被允许的主机上使用；
- 快捷命令由用户自行配置并在远端 shell 执行，效果等同于手动在远端输入该命令（「当前终端执行」模式会直接输入到终端）；请只保存可信的命令，危险命令建议加 `confirm: true`。
- 「进入」命令由用户在面板中临时输入（不写入配置），会作为一条普通命令发送到登录机 shell 并可能被远端 shell 历史或堡垒机审计记录；请只在被允许的环境中使用。
- 版本更新检查只向 npm registry / npmmirror 发起版本查询（携带当前版本作为 User-Agent），不上传任何主机、文件或使用信息，也不会自动下载/安装更新。

## 更新日志

见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

本插件以 MIT 许可证发布，版权归 wangyiming 所有，详见 [LICENSE](LICENSE)。

`dist/index.js` 打包了 ssh2 及其依赖（asn1、bcrypt-pbkdf、safer-buffer、tweetnacl）等第三方代码，各自的许可证与版权声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
