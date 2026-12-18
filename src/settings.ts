import { Component, Inject } from '@angular/core'
import { ConfigService } from 'tabby-core'
import { SettingsTabProvider } from 'tabby-settings'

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
export class TransferSettingsComponent {
    constructor (@Inject(ConfigService) public config: ConfigService) {}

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
