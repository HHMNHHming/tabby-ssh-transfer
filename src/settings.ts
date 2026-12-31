import { ChangeDetectorRef, Component, Inject, NgZone, OnInit } from '@angular/core'
import { AppService, ConfigService } from 'tabby-core'
import { SettingsTabComponent, SettingsTabProvider } from 'tabby-settings'
import { DEFAULT_QUICK_COMMANDS, QuickCommand } from './config'
import { checkForUpdate, CURRENT_VERSION, peekUpdateCache, UpdateInfo } from './update'

/**
 * Settings → SSH 快传.
 *
 * Self-contained styling based on Tabby's theme CSS variables, so it looks like
 * the rest of the settings pages in both light and dark themes.
 * Every change is saved immediately through ConfigService; the mount service
 * reacts to config.changed$ and the panel picks up the new values.
 */
@Component({
    selector: 'tabby-ssh-transfer-settings',
    template: `
    <div class="st-settings">
        <div class="st-intro">
            <div class="st-intro-icon"><i class="fas fa-exchange-alt"></i></div>
            <div class="st-intro-text">
                <div class="st-intro-title">SSH 快传</div>
                <div class="st-intro-desc">在 SSH 标签页右侧显示文件面板：点击文件下载，把文件拖到面板上即可上传。文件走 SSH 交互 shell 通道，不依赖 SFTP。</div>
            </div>
        </div>

        <div class="st-card">
            <div class="st-section-title">常规</div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">启用面板</div>
                    <div class="st-help">关闭后所有 SSH 标签页都不再显示右侧快传面板（主开关）。</div>
                </div>
                <div class="st-ctrl st-ctrl-switch">
                    <label class="st-switch">
                        <input type="checkbox" [checked]="enabled" (change)="onEnabledChange($event)">
                        <span class="st-slider"></span>
                    </label>
                    <span class="st-switch-state">{{ enabled ? '已启用' : '已关闭' }}</span>
                </div>
            </div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">版本更新</div>
                    <div class="st-help">
                        当前版本 <code>{{ currentVersion }}</code>。检查 npm 上是否有新版本；发现新版本后，点击按钮会打开
                        Tabby 的「设置 → 插件」页，在插件市场中更新。自动检查最多每 6 小时一次，手动检查 10 分钟内不会重复请求。
                    </div>
                </div>
                <div class="st-ctrl">
                    <div class="st-update-line">
                        <button class="st-update-btn" [class.st-update-new]="updateAvailable" [disabled]="updateChecking" (click)="onUpdateClick()">
                            <i class="fas" [class.fa-arrow-up]="updateAvailable" [class.fa-sync-alt]="!updateAvailable" [class.fa-spin]="updateChecking"></i>
                            {{ updateButtonLabel }}
                        </button>
                        <span class="st-update-status" [class.st-update-new]="updateAvailable">{{ updateStatusText }}</span>
                    </div>
                    <div class="st-hint">只检查 tabby-ssh-transfer 的 npm 版本，不会自动安装</div>
                </div>
            </div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">生效的 SSH 主机</div>
                    <div class="st-help">
                        每行一个，只对列出的会话显示面板；留空则全部不显示。支持
                        <code>host:port</code>（精确）、<code>host</code>（该主机任意端口）、
                        <code>*</code>（所有 SSH 主机，包括普通 SSH 服务器）。
                    </div>
                </div>
                <div class="st-ctrl">
                    <textarea class="st-input st-textarea" rows="4" spellcheck="false"
                              [value]="hostsText" (change)="onHostsChange($event)"
                              placeholder="bastion.example.com:2222"></textarea>
                    <div class="st-hint">修改后对新建 / 已连接的标签页立即生效</div>
                </div>
            </div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">下载保存目录</div>
                    <div class="st-help">点击文件下载到的本地目录，支持 <code>~</code> 开头。同名文件会自动改名，不会覆盖。</div>
                </div>
                <div class="st-ctrl">
                    <input class="st-input" type="text" spellcheck="false"
                           [value]="downloadDir" (change)="onDownloadDirChange($event)">
                </div>
            </div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">默认远程路径</div>
                    <div class="st-help">
                        连接成功后自动进入的远端目录。默认 <code>~</code>（远端主目录），支持
                        <code>~</code>、<code>~/子目录</code> 和绝对路径；留空则保持远端登录后的默认目录。
                        目录不存在或不是目录时会回到远端默认目录并给出提示。
                    </div>
                </div>
                <div class="st-ctrl">
                    <input class="st-input" type="text" spellcheck="false"
                           [value]="remoteStartPath" (change)="onRemoteStartPathChange($event)"
                           placeholder="~">
                    <div class="st-hint">仅在连接 / 重连 / 切换资源时生效，不会打断你手动浏览的目录</div>
                </div>
            </div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">通道保活间隔</div>
                    <div class="st-help">
                        快传面板的 SSH 通道空闲时，每隔多少秒发送一个空回车，重置服务器的
                        <code>ChannelTimeout</code>（例如 OpenSSH 的 <code>ChannelTimeout session=10m</code>）。
                        默认 <code>60</code> 秒；填 <code>0</code> 关闭。
                    </div>
                </div>
                <div class="st-ctrl">
                    <div class="st-ctrl-width">
                        <input class="st-input" type="number" min="0" max="3600"
                               [value]="channelKeepaliveInterval" (change)="onChannelKeepaliveIntervalChange($event)">
                        <span class="st-unit">秒</span>
                    </div>
                    <div class="st-hint">
                        应小于服务器的 ChannelTimeout；修改后下次连接 / 重连生效
                    </div>
                </div>
            </div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">点击文件时</div>
                    <div class="st-help">
                        用触控板时左键 / 右键容易点混，可以改成「双击下载」或「仅右键菜单下载」，避免单击误触直接下载。
                    </div>
                </div>
                <div class="st-ctrl">
                    <select class="st-input st-select" (change)="onFileClickModeChange($event)">
                        <option value="single" [selected]="fileClickMode === 'single'">单击左键立即下载（默认）</option>
                        <option value="double" [selected]="fileClickMode === 'double'">双击下载（单击只选中）</option>
                        <option value="none" [selected]="fileClickMode === 'none'">仅右键菜单下载</option>
                    </select>
                    <div class="st-hint">多选模式、进入目录和右键菜单不受影响</div>
                </div>
            </div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">面板宽度</div>
                    <div class="st-help">右侧停靠面板的宽度，范围 240 – 560 像素。</div>
                </div>
                <div class="st-ctrl st-ctrl-width">
                    <input class="st-input" type="number" min="240" max="560"
                           [value]="width" (change)="onWidthChange($event)">
                    <span class="st-unit">px</span>
                </div>
            </div>
        </div>

        <div class="st-card">
            <div class="st-section-title">堡垒机</div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">默认资源</div>
                    <div class="st-help">
                        堡垒机资源菜单里自动选择的资源（序号、IP 或名称片段）。如果终端里能识别到“正在连接…”的资源名，会优先使用识别到的资源。
                        直连普通 SSH 主机时此项被忽略。
                    </div>
                </div>
                <div class="st-ctrl">
                    <input class="st-input" type="text" spellcheck="false"
                           [value]="defaultResource" (change)="onDefaultResourceChange($event)">
                </div>
            </div>
        </div>

        <div class="st-card">
            <div class="st-section-title">快捷命令</div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">执行方式</div>
                    <div class="st-help">
                        选择点击快捷命令后在哪里执行：<br>
                        <b>面板内执行</b>：通过传输引擎在当前面板目录执行，结果显示在弹窗里，可查看退出码 / 耗时、复制输出，并支持超时与取消。<br>
                        <b>当前终端执行</b>：直接把命令输入到当前 SSH 终端，由终端里的 shell 在当前目录执行，输出留在终端里，不弹出结果窗口。
                    </div>
                </div>
                <div class="st-ctrl">
                    <select class="st-input st-select" (change)="onQuickCommandTargetChange($event)">
                        <option value="panel" [selected]="quickCommandTarget === 'panel'">面板内执行（结果弹窗）</option>
                        <option value="terminal" [selected]="quickCommandTarget === 'terminal'">当前终端执行（直接输入到终端）</option>
                    </select>
                    <div class="st-hint">当前终端执行时，<code>confirm</code> 仍会先确认，<code>timeoutMs</code> 不生效（由终端控制）</div>
                </div>
            </div>

            <div class="st-row">
                <div class="st-label">
                    <div class="st-name">命令列表</div>
                    <div class="st-help">
                        面板标题栏的闪电按钮会显示这些命令，点击后按上面的「执行方式」运行。<br>
                        每行一条：<code>名称 | 命令</code>。命令本身可以包含 <code>|</code> 管道，只按第一个
                        <code>|</code> 分割。内置命令已列出，可修改、删除或添加自己的命令；留空则没有快捷命令。<br>
                        高级选项（<code>confirm</code> 执行前确认、<code>timeoutMs</code> 超时毫秒）可在
                        <code>config.yaml</code> 的 <code>sshTransfer.quickCommands</code> 中设置。
                    </div>
                </div>
                <div class="st-ctrl">
                    <textarea class="st-input st-textarea" rows="9" spellcheck="false"
                              [value]="quickCommandsText" (change)="onQuickCommandsChange($event)"
                              placeholder="查看磁盘 | df -h&#10;查看进程 | ps aux | head -20"></textarea>
                    <div class="st-hint">修改后下次打开快捷命令列表即生效</div>
                </div>
            </div>
        </div>
    </div>
    `,
    styles: [`
        .st-settings {
            max-width: 860px;
            padding: 4px 0 32px;
            color: var(--theme-fg, #ddd);
        }
        .st-intro {
            display: flex;
            align-items: center;
            gap: 14px;
            padding: 16px 18px;
            margin-bottom: 16px;
            border: 1px solid var(--theme-bg-more-2, #333);
            border-radius: 12px;
            background: var(--theme-bg-more, #222);
        }
        .st-intro-icon {
            flex: none;
            display: flex;
            align-items: center;
            justify-content: center;
            width: 40px;
            height: 40px;
            font-size: 18px;
            border-radius: 10px;
            color: var(--theme-primary-fg, #fff);
            background: var(--theme-primary, #2f6feb);
        }
        .st-intro-title {
            font-size: 16px;
            font-weight: 600;
            margin-bottom: 3px;
        }
        .st-intro-desc {
            font-size: 12px;
            line-height: 1.55;
            opacity: .68;
        }
        .st-card {
            margin-bottom: 16px;
            padding: 6px 18px 4px;
            border: 1px solid var(--theme-bg-more-2, #333);
            border-radius: 12px;
            background: var(--theme-bg-more, #222);
        }
        .st-section-title {
            padding: 10px 0 4px;
            font-size: 11px;
            font-weight: 600;
            letter-spacing: .06em;
            text-transform: uppercase;
            opacity: .5;
        }
        .st-row {
            display: grid;
            grid-template-columns: minmax(0, 1fr) 260px;
            gap: 28px;
            align-items: start;
            padding: 15px 0;
            border-top: 1px solid var(--theme-bg-more-2, #333);
        }
        .st-section-title + .st-row { border-top: none; }
        .st-label { min-width: 0; }
        .st-name {
            font-size: 13px;
            font-weight: 600;
            margin-bottom: 4px;
        }
        .st-help {
            font-size: 12px;
            line-height: 1.6;
            opacity: .62;
        }
        .st-help code {
            padding: 1px 5px;
            border-radius: 4px;
            font-size: 11px;
            background: var(--theme-bg-more-2, #333);
            opacity: .95;
        }
        .st-ctrl { min-width: 0; }
        .st-input {
            display: block;
            box-sizing: border-box;
            width: 100%;
            padding: 7px 10px;
            font-size: 13px;
            font-family: inherit;
            line-height: 1.5;
            color: var(--theme-fg, #ddd);
            background: var(--theme-bg, #1d1f21);
            border: 1px solid var(--theme-bg-more-2, #333);
            border-radius: 7px;
            outline: none;
            transition: border-color .15s ease, box-shadow .15s ease;
        }
        .st-input:hover { border-color: var(--theme-fg-more, #666); }
        .st-input:focus {
            border-color: var(--theme-primary, #2f6feb);
            box-shadow: 0 0 0 2px rgba(47, 111, 235, .25);
        }
        .st-input::placeholder { opacity: .35; }
        .st-select { cursor: pointer; }
        .st-select option {
            color: var(--theme-fg, #ddd);
            background: var(--theme-bg, #1d1f21);
        }
        .st-textarea {
            min-height: 92px;
            resize: vertical;
            font-family: 'Source Code Pro', ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 12px;
            line-height: 1.6;
        }
        .st-hint {
            margin-top: 5px;
            font-size: 11px;
            opacity: .45;
        }
        .st-ctrl-switch {
            display: flex;
            align-items: center;
            gap: 10px;
            padding-top: 1px;
        }
        .st-switch {
            position: relative;
            display: inline-block;
            width: 42px;
            height: 24px;
            flex: none;
            margin: 0;
            cursor: pointer;
        }
        .st-switch input {
            position: absolute;
            opacity: 0;
            width: 0;
            height: 0;
        }
        .st-slider {
            position: absolute;
            inset: 0;
            border-radius: 999px;
            border: 1px solid var(--theme-bg-more-2, #333);
            background: var(--theme-bg, #1d1f21);
            transition: background .18s ease, border-color .18s ease;
        }
        .st-slider::before {
            content: '';
            position: absolute;
            left: 3px;
            top: 3px;
            width: 16px;
            height: 16px;
            border-radius: 50%;
            background: var(--theme-fg-more, #888);
            transition: transform .18s ease, background .18s ease;
        }
        .st-switch input:checked + .st-slider {
            background: var(--theme-primary, #2f6feb);
            border-color: var(--theme-primary, #2f6feb);
        }
        .st-switch input:checked + .st-slider::before {
            transform: translateX(18px);
            background: var(--theme-primary-fg, #fff);
        }
        .st-switch input:focus-visible + .st-slider {
            box-shadow: 0 0 0 2px rgba(47, 111, 235, .35);
        }
        .st-switch-state {
            font-size: 12px;
            opacity: .6;
        }
        .st-update-line {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            gap: 10px;
        }
        .st-update-btn {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            flex: none;
            padding: 7px 12px;
            font-size: 12px;
            font-family: inherit;
            line-height: 1.3;
            color: var(--theme-fg, #ddd);
            background: var(--theme-bg, #1d1f21);
            border: 1px solid var(--theme-bg-more-2, #333);
            border-radius: 7px;
            cursor: pointer;
            transition: border-color .15s ease, color .15s ease, background .15s ease;
        }
        .st-update-btn:hover:not(:disabled) {
            border-color: var(--theme-primary, #2f6feb);
            color: var(--theme-primary, #2f6feb);
        }
        .st-update-btn:disabled { opacity: .55; cursor: default; }
        .st-update-btn.st-update-new {
            color: var(--theme-primary-fg, #fff);
            background: var(--theme-primary, #2f6feb);
            border-color: var(--theme-primary, #2f6feb);
        }
        .st-update-btn.st-update-new:hover:not(:disabled) {
            color: var(--theme-primary-fg, #fff);
        }
        .st-update-status {
            font-size: 12px;
            line-height: 1.5;
            opacity: .62;
        }
        .st-update-status.st-update-new {
            color: var(--theme-primary, #2f6feb);
            opacity: 1;
            font-weight: 600;
        }
        .st-ctrl-width {
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .st-ctrl-width .st-input { flex: 1 1 auto; min-width: 0; }
        .st-unit {
            flex: none;
            font-size: 12px;
            opacity: .5;
        }
        @media (max-width: 760px) {
            .st-row {
                grid-template-columns: 1fr;
                gap: 8px;
            }
        }
    `],
})
export class TransferSettingsComponent implements OnInit {
    currentVersion = CURRENT_VERSION
    updateInfo: UpdateInfo | null = null
    updateChecking = false
    updateError = ''

    constructor (
        @Inject(ConfigService) public config: ConfigService,
        @Inject(AppService) private app: AppService,
        @Inject(NgZone) private zone: NgZone,
        @Inject(ChangeDetectorRef) private cdr: ChangeDetectorRef,
    ) {}

    ngOnInit (): void {
        // Render the last cached result immediately, then refresh if it is stale.
        try { this.updateInfo = peekUpdateCache() } catch { /* ignore */ }
        void this.refreshUpdate('auto')
    }

    get updateAvailable (): boolean {
        return !!this.updateInfo && this.updateInfo.updateAvailable
    }

    get updateButtonLabel (): string {
        if (this.updateChecking) { return '检查中...' }
        return this.updateAvailable ? '前往插件市场' : '检查更新'
    }

    get updateStatusText (): string {
        if (this.updateChecking) { return '正在检查更新...' }
        if (this.updateError) { return '检查更新失败：' + this.updateError }
        const info = this.updateInfo
        if (!info) { return '尚未检查' }
        if (info.updateAvailable) { return `发现新版本 ${info.latest}（当前 ${info.current}）` }
        return `已是最新版本（当前 ${info.current}）`
    }

    async refreshUpdate (mode: 'auto' | 'manual'): Promise<void> {
        if (this.updateChecking) { return }
        this.updateChecking = true
        this.updateError = ''
        this.zone.run(() => this.cdr.markForCheck())
        try {
            const info = await checkForUpdate({ mode })
            this.zone.run(() => {
                this.updateInfo = info
                this.updateChecking = false
                this.cdr.markForCheck()
            })
        } catch (e) {
            const msg = (e && (e as Error).message) || String(e)
            this.zone.run(() => {
                this.updateChecking = false
                this.updateError = msg
                this.cdr.markForCheck()
            })
        }
    }

    onUpdateClick (): void {
        if (this.updateAvailable) {
            this.openPluginManager()
            return
        }
        void this.refreshUpdate('manual')
    }

    private openPluginManager (): void {
        try {
            this.app.openNewTabRaw({
                type: SettingsTabComponent,
                inputs: { activeTab: 'plugins' },
            })
        } catch (e) {
            const msg = (e && (e as Error).message) || String(e)
            this.zone.run(() => {
                this.updateError = '无法打开插件页：' + msg
                this.cdr.markForCheck()
            })
        }
    }

    private cfg (): any {
        return this.config.store?.sshTransfer || {}
    }

    get enabled (): boolean {
        return this.cfg().enabled !== false
    }

    get hostsText (): string {
        const hosts = this.cfg().hosts
        return Array.isArray(hosts) ? hosts.join('\n') : ''
    }

    get downloadDir (): string {
        return this.cfg().downloadDir || '~/Downloads'
    }

    get width (): number {
        return Number(this.cfg().width) || 340
    }

    get defaultResource (): string {
        return this.cfg().defaultResource || ''
    }

    get fileClickMode (): string {
        const v = this.cfg().fileClickMode
        return v === 'double' || v === 'none' ? v : 'single'
    }

    get remoteStartPath (): string {
        const v = this.cfg().remoteStartPath
        return typeof v === 'string' ? v : '~'
    }

    get channelKeepaliveInterval (): number {
        const v = Number(this.cfg().channelKeepaliveInterval)
        return Number.isFinite(v) && v >= 0 ? v : 60
    }

    get quickCommandTarget (): string {
        return this.cfg().quickCommandTarget === 'terminal' ? 'terminal' : 'panel'
    }

    get quickCommandsText (): string {
        const raw = this.cfg().quickCommands
        const list: QuickCommand[] = Array.isArray(raw) ? raw : DEFAULT_QUICK_COMMANDS
        return list
            .filter((q: any) => q && typeof q.name === 'string' && typeof q.command === 'string' && q.command.trim())
            .map((q: any) => `${q.name} | ${q.command}`)
            .join('\n')
    }

    private save (): void {
        Promise.resolve(this.config.save()).catch(() => { /* logged by Tabby */ })
    }

    onEnabledChange (ev: Event): void {
        this.cfg().enabled = (ev.target as HTMLInputElement).checked
        this.save()
    }

    onHostsChange (ev: Event): void {
        const raw = (ev.target as HTMLTextAreaElement).value
        const hosts = raw.split(/[\n,]+/).map(s => s.trim()).filter(Boolean)
        this.cfg().hosts = hosts
        this.save()
    }

    onDownloadDirChange (ev: Event): void {
        const v = (ev.target as HTMLInputElement).value.trim()
        this.cfg().downloadDir = v || '~/Downloads'
        this.save()
    }

    onWidthChange (ev: Event): void {
        const n = Number((ev.target as HTMLInputElement).value) || 340
        this.cfg().width = Math.max(240, Math.min(560, Math.round(n)))
        this.save()
    }

    onFileClickModeChange (ev: Event): void {
        const v = (ev.target as HTMLSelectElement).value
        this.cfg().fileClickMode = v === 'double' || v === 'none' ? v : 'single'
        this.save()
    }

    onRemoteStartPathChange (ev: Event): void {
        this.cfg().remoteStartPath = (ev.target as HTMLInputElement).value.trim()
        this.save()
    }

    onChannelKeepaliveIntervalChange (ev: Event): void {
        const raw = (ev.target as HTMLInputElement).value.trim()
        let n = Number(raw)
        if (!raw || !Number.isFinite(n)) { n = 60 }
        this.cfg().channelKeepaliveInterval = Math.max(0, Math.min(3600, Math.round(n)))
        this.save()
    }

    onQuickCommandTargetChange (ev: Event): void {
        const v = (ev.target as HTMLSelectElement).value
        this.cfg().quickCommandTarget = v === 'terminal' ? 'terminal' : 'panel'
        this.save()
    }

    onQuickCommandsChange (ev: Event): void {
        const raw = (ev.target as HTMLTextAreaElement).value
        const old = new Map<string, QuickCommand>()
        const current = this.cfg().quickCommands
        if (Array.isArray(current)) {
            for (const q of current) {
                if (q && typeof q.name === 'string') { old.set(q.name, q) }
            }
        }
        const list: QuickCommand[] = []
        for (const line of raw.split(/\r?\n/)) {
            const text = line.trim()
            if (!text) { continue }
            const idx = text.indexOf('|')
            let name = idx >= 0 ? text.slice(0, idx).trim() : ''
            const command = idx >= 0 ? text.slice(idx + 1).trim() : text
            if (!command) { continue }
            if (!name) { name = command }
            const prev = old.get(name)
            const item: QuickCommand = { name, command }
            if (prev?.confirm) { item.confirm = true }
            if (prev?.timeoutMs) { item.timeoutMs = prev.timeoutMs }
            list.push(item)
        }
        this.cfg().quickCommands = list
        this.save()
    }

    onDefaultResourceChange (ev: Event): void {
        this.cfg().defaultResource = (ev.target as HTMLInputElement).value.trim()
        this.save()
    }
}

export class TransferSettingsTabProvider extends SettingsTabProvider {
    id = 'ssh-transfer'
    icon = 'exchange-alt'
    title = 'SSH 快传'
    prioritized = true

    getComponentType (): any {
        return TransferSettingsComponent
    }
}
