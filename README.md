# Tabby SSH 快传（tabby-ssh-transfer）

在 Tabby 的 SSH 标签页右侧加一个「SSH 快传」面板：**把文件或文件夹拖到面板上即可上传，点击文件即可下载，也可以多选文件批量下载**，不用依赖 SFTP。适用于 SSHD 只开放交互式 shell 的堡垒机，也适用于普通 SSH 主机。

- 版本：0.4.0
- 平台：macOS（暂不支持 Windows / Linux）
- 已验证：Tabby 1.0.238（macOS arm64）；交互式 shell 堡垒机模式；普通 SSH shell 直连模式
- 不再需要系统里安装 Node.js：传输引擎已打包进插件

## 功能

- **点击下载**：点文件行的文件名/行 → 下载到本地下载目录（默认 `~/Downloads`），完成后显示大小与耗时；同名文件会自动改名为 `name (1).ext`，不覆盖。下载后做 SHA-256 与大小校验。
- **多选下载**：点标题栏「多选」进入多选模式，点击文件行勾选（可「全选」），再点「下载所选」把选中的文件逐个下载到本地下载目录；下载完成后自动退出多选，恢复单击下载。切换目录会清空已选项；目录行始终是点击进入。
- **拖拽上传**：把文件或文件夹拖到面板任意位置；也提供「上传本地文件」和「上传本地文件夹」两个按钮。单个文件上传到当前目录；文件夹会在当前目录下创建同名文件夹并保留相对目录结构（包括空目录）。上传完成后做 SHA-256 校验。
- **多选与文件夹上传细节**：同名文件会被覆盖；跳过符号链接、特殊文件与 `.DS_Store`；「上传本地文件夹」按钮选择的文件夹若内部没有任何文件（只有空目录），不会创建远端目录（可改用拖拽文件夹）。
- **文件列表**：目录点击进入，支持 `↑`、刷新、输入路径跳转、`~` 主目录；显示大小与修改时间。
- **资源识别**：堡垒机模式下自动展开资源菜单并选择资源：优先从终端里已输入的「正在连接 xxx…」推断，其次用配置的默认资源，最后在面板下拉里切换（切换会重新连接）。
- **两种远端**：
  - **堡垒机**：SSH 连接到堡垒机后在「操作命令」菜单里自动选择资源并进入目标机 shell；
  - **普通 SSH 主机（直连）**：没有资源菜单时自动识别为直连 shell，直接在当前主机上列目录/传输。
- **密码来源**（按顺序）：profile 的 `options.password`（config.yaml 明文）→ Tabby 钥匙串 / vault（`PasswordStorageService`）→ 提示去 Tabby 里「Set password」。
- **配置方式**：`config.yaml` 的 `sshTransfer` 段，或 Tabby 设置页「SSH 快传」（两者读写同一份配置）。
- **钉住 / 收起**：标题栏最右的图钉按钮可取消钉住，把右侧面板收成一条窄把手（图钉 + 竖排「快传」）；点把手重新展开。收起时传输连接保持在后台，不会重连；状态保存在 `sshTransfer.pinned`（默认 `true`）。

## 安装

### 方式一：从 Tabby 插件市场安装（推荐，需要联网）

1. 打开 Tabby 的 **设置 → 插件**（Plugins）；
2. 搜索 `ssh-transfer`（或完整包名 `tabby-ssh-transfer`），在列表中找到本插件并点击安装；
3. 重启 Tabby，连接已列入配置的 SSH 主机，右侧会出现「SSH 快传」面板；
4. 首次使用请先到 **设置 → SSH 快传** 填写要启用的 SSH 主机。

插件市场安装由 Tabby 通过 npm 下载，不需要使用者安装 Node.js。发布到 npm 的包只包含 `dist/index.js`、`README.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md` 和 `package.json`，不包含源码、截图与离线安装脚本。

> 兼容性：当前在 macOS + Tabby 1.0.238 上验证；升级 Tabby 后如果面板没有出现，请先回退到离线包或旧版插件。

### 方式二：离线包安装（无需联网）

使用者拿到 `tabby-ssh-transfer-0.4.0.zip`：

```bash
unzip tabby-ssh-transfer-0.4.0.zip
cd tabby-ssh-transfer-0.4.0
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
3. 等状态变为已连接后会列出当前目录（目标机 `~`/`/root` 或堡垒机目标机默认目录）；
4. 点击文件下载 / 点「多选」勾选多个文件后点「下载所选」/ 拖文件或文件夹到面板上传（或点上传按钮）；底部进度条显示进度，出错时会显示原因和「重试连接」。
5. 点标题栏最右的图钉按钮可把面板收起为右侧窄条，再点窄条重新展开（不会重新连接）。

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
```

| 键 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。`false` 时不挂载任何面板。 |
| `hosts` | `[]`（默认不显示任何面板） | 在哪些 SSH 主机上显示面板。`host:port` 精确匹配；`host` 匹配该主机任意端口；`*` 匹配所有 SSH 主机；`host:*` 同 `host`。空数组表示全部不显示。 |
| `width` | `340` | 右侧面板宽度（240–560）。 |
| `pinned` | `true` | 是否钉住面板。`false` 时面板收起为右侧约 28px 的窄把手（点把手可重新展开并写回 `true`）；也可在面板标题栏点图钉按钮切换。 |
| `defaultResource` | `'2'` | 堡垒机资源菜单默认选择项：序号、IP 或名称片段。终端里识别到「正在连接 …」时以识别结果为准；直连模式忽略。 |
| `downloadDir` | `'~/Downloads'` | 点击下载的本地保存目录，支持 `~`。 |

也可在 Tabby 的 **设置 → SSH 快传** 里修改上述项（改完立即保存到 config.yaml）。设置页的修改会立即生效：关闭开关或主机不再匹配时面板会卸载，重新打开/匹配时自动挂载并重连；修改宽度会实时调整面板宽度。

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

- 插件渲染进程内直接建立独立的 `ssh2` 连接（密码认证，`keyboard-interactive` 兜底），打开交互式 shell（PTY 200x44）；
- **不调用 SFTP/SCP/direct-tcpip/exec**；列目录、下载、上传全部通过在远端 shell 里执行 `pwd` / `find` / `gzip | base64` / `base64 -d` 等命令完成；
- 下载：远端 `gzip -1 -c -- file | base64 -w0`，用随机标记包住输出；本地流式 base64 解码 → gunzip → 写 `.part`，同时算 SHA-256，校验后重命名；
- 上传：本地 base64 流式发送，远端 `stty -icanon -echo; head -c N | base64 -d > tmp; mv tmp dest`，完成后对比远端 `sha256sum` 与本地哈希；上传文件夹时先 `mkdir -p` 创建远端目录，再逐个文件上传；
- 传输数据走 SSH 的 shell channel，不是 stdio；文件大小不受限制，受会话时长/磁盘空间/网络速度限制（实测约 2–3 MB/s，10MB 上传约 4s、下载约 6s）；
- 不支持断点续传、并行传输、整目录下载（可多选文件批量下载；目录请先打包成 tar）；文件夹上传跳过符号链接与特殊文件，不保留文件权限/时间戳；只支持密码 / keyboard-interactive 认证，暂不支持私钥文件认证；
- 引擎里对输出缓冲和背压做了处理（`pause`/`resume`、`write` 回调），内存占用与文件大小无关。

## 故障排查

- **面板不出现**：检查 `config.yaml` 里 `sshTransfer.enabled` 是否为 true、`hosts` 是否包含当前 `host:port`（默认 `hosts` 为空，需要在设置页或 `config.yaml` 里自行添加目标主机）；保存配置后稍等或重开标签页；查看 `~/Library/Application Support/tabby/log.txt` 是否出现 `[ssh-transfer] mounted panel` 和加载错误。
- **提示没有密码**：在 Tabby 里编辑该 SSH 配置并保存密码（或先连一次终端并输入密码/保存到钥匙串），再点面板「重试连接」；密码顺序见上。
- **连接超时/菜单识别失败**：本插件对堡垒机菜单的识别基于 `操作命令` 或 `[n] user@IP (name)` 行与提示符；如果堡垒机菜单改版，请反馈实际菜单文本。直连模式下目标机提示符需以 `#` 或 `$` 结尾。
- **改密码后连不上**：面板每次连接都会读取当前 config.yaml / 钥匙串里的最新密码；改完密码重开 SSH 标签页或重启 Tabby 即可。
- **拖拽没反应**：确认拖的是本地文件或文件夹（不是从压缩包/网盘虚拟目录里拖出的项）；Electron 拖拽路径通过 `webUtils.getPathForFile` 获取。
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
│   └── typings.d.ts         # tabby-core / tabby-settings 最小类型声明
├── test/                    # 引擎 harness 与直连 mock 测试
├── webpack/                 # 构建配置（ssh2 打包进 bundle）
├── scripts/package-offline.sh
├── install.sh / rollback.sh
└── README.md
```

## 构建与打包（开发者）

以下命令都在源码工程根目录（即包含 `package.json` 的 `tabby-ssh-transfer/` 目录）执行，`$PWD` 就是该目录。只是给使用者安装插件时不需要这些命令，直接用离线包里的 `install.sh` 即可。

```bash
cd tabby-ssh-transfer
npm install --cache "$PWD/.npmcache" --no-audit --no-fund
npm run typecheck
npm run build          # dist/index.js
npm run package        # 生成 dist-offline/tabby-ssh-transfer-0.4.0.zip（含安装/回退脚本）
```

测试：

```bash
# 直连模式（本地 mock SSH 服务器，不需要真实环境；会先把 src/engine.ts 编译到 test/build/）
npm run test:direct
# 真实堡垒机（先编译引擎，再设置密码运行；会创建目标机 /tmp 下的临时文件并在结束时清理，需自行确认）
npm run test:prepare
TABBY_TRANSFER_PASSWORD=... node test/engine.harness.js --host <主机> --user <用户名> --resource 2 --size 2097152
# 也可以用环境变量 TABBY_TRANSFER_HOST / TABBY_TRANSFER_USER 代替 --host / --user
```

### 发布到 npm（维护者）

首次发布前先登录 npmjs.com 账号（需完成邮箱验证；如开启 2FA，发布时会要求 OTP）。`tabby-ssh-transfer` 包名需保持无 scope。

```bash
npm run typecheck
npm run build
npm pack --dry-run   # 确认只包含 dist/index.js、THIRD_PARTY_NOTICES.md、README.md、LICENSE、package.json
npm publish --access public
```

`prepublishOnly` 已配置为自动执行 `typecheck + build`；`files` 字段只发布 `dist/index.js` 与 `THIRD_PARTY_NOTICES.md`（README、LICENSE、package.json 由 npm 自动附带），源码、截图和离线 zip 不会进入 npm 包。之后发新版需先更新 `package.json` 的 `version` 再 `npm publish`；同一版本号不能重复发布。

发布后可用 Tabby 插件管理器同款接口确认索引：
`https://registry.npmjs.com/-/v1/search?text=keywords%3Atabby-plugin%20ssh-transfer&size=250`。

## 安全说明

- 插件只使用当前 SSH 配置的密码（或 Tabby 钥匙串中的密码）去连接同一个 SSH 服务器，不额外外发任何数据；
- 密码只保存在插件进程内存中，不写入磁盘、不打印到日志，也不通过子进程环境变量传递；
- 传输仍通过该 SSH 服务器的会话进行，受其审计和策略约束；请只在你被允许的主机上使用。

## 许可证

本插件以 MIT 许可证发布，版权归 wangyiming 所有，详见 [LICENSE](LICENSE)。

`dist/index.js` 打包了 ssh2 及其依赖（asn1、bcrypt-pbkdf、safer-buffer、tweetnacl）等第三方代码，各自的许可证与版权声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
