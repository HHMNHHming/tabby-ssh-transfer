import { ChangeDetectorRef, Component, EventEmitter, Inject, NgZone, OnDestroy, OnInit, Output } from '@angular/core'
import { AppService, ConfigService, LogService } from 'tabby-core'
import { PasswordStorageService } from 'tabby-ssh'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { EngineClient, TransferResource } from './engine-client'

interface Entry {
    type: string
    size: number
    mtime: number
    name: string
}

function errMsg (e: any): string {
    return e && e.message ? e.message : String(e)
}

function expandHome (p: string): string {
    if (!p) { return os.homedir() }
    if (p === '~') { return os.homedir() }
    if (p.startsWith('~/')) { return path.join(os.homedir(), p.slice(2)) }
    return p
}

function joinRemote (dir: string, name: string): string {
    if (!dir) { return name }
    if (dir === '/') { return '/' + name }
    return dir.replace(/\/+$/, '') + '/' + name
}

@Component({
    selector: 'tabby-ssh-transfer-panel',
    template: `
    <div class="st-rail" *ngIf="!pinned" title="展开 SSH 快传（钉住面板）" (click)="togglePin()">
        <i class="fas fa-thumbtack"></i>
        <span class="st-rail-label">快传</span>
    </div>
    <div class="st-panel" *ngIf="pinned" [class.st-dragging]="dragging"
         (dragenter)="onDragEnter($event)" (dragover)="onDragOver($event)"
         (dragleave)="onDragLeave($event)" (drop)="onDrop($event)">
        <div class="st-head">
            <div class="st-title">
                <i class="fas fa-exchange-alt"></i> SSH 快传
                <span class="st-sub" *ngIf="connected && direct">直连 {{hostLabel}}</span>
                <span class="st-sub" *ngIf="connected && !direct && resource">资源 {{resource}}</span>
            </div>
            <div class="st-actions">
                <button class="st-btn st-multi-btn" [class.st-multi-on]="multiSelect" title="多选文件下载" [disabled]="!connected || busy || switching" (click)="toggleMultiSelect()">多选</button>
                <button class="st-btn" title="重新连接" [disabled]="busy || switching" (click)="reconnect()">
                    <i class="fas fa-plug"></i>
                </button>
                <button class="st-btn" title="上传本地文件" [disabled]="!connected || busy" (click)="pickUpload()">
                    <i class="fas fa-upload"></i>
                </button>
                <button class="st-btn" title="上传本地文件夹（含子文件夹）" [disabled]="!connected || busy" (click)="pickUploadFolder()">
                    <i class="fas fa-folder-open"></i>
                </button>
                <button class="st-btn" title="刷新" [disabled]="!connected || busy" (click)="refresh()">
                    <i class="fas fa-sync-alt" [class.fa-spin]="loading"></i>
                </button>
                <button class="st-btn st-pin-btn" title="取消钉住并收起面板" (click)="togglePin()">
                    <i class="fas fa-thumbtack"></i>
                </button>
            </div>
        </div>

        <div class="st-bar" *ngIf="resourceOptions.length">
            <select class="st-select" [disabled]="busy || switching" [value]="resource" (change)="onResourceChange($event)">
                <option *ngIf="!resource" value="">选择资源...</option>
                <option *ngFor="let r of resourceOptions" [value]="r.index">{{r.index}} · {{r.name}} ({{r.ip}})</option>
            </select>
        </div>

        <div class="st-path">
            <button class="st-btn" title="上级目录" [disabled]="!connected || busy || cwd === '/'" (click)="goUp()">
                <i class="fas fa-level-up-alt"></i>
            </button>
            <button class="st-btn" title="主目录" [disabled]="!connected || busy" (click)="goHome()">
                <i class="fas fa-home"></i>
            </button>
            <input class="st-input" [disabled]="!connected" [value]="pathInput"
                   (input)="onPathInput($event)" (keydown.enter)="gotoPath()"
                   placeholder="远端路径，回车跳转" spellcheck="false">
        </div>

        <div class="st-list">
            <div class="st-row st-up" *ngIf="connected && cwd && cwd !== '/' && !loading" (click)="goUp()">
                <i class="fas st-check" *ngIf="multiSelect"></i>
                <i class="fas fa-level-up-alt"></i><span class="st-name">..</span>
            </div>
            <div class="st-row" *ngFor="let e of entries" (click)="onEntryClick(e)"
                 [class.st-selected]="multiSelect && isSelected(e)"
                 [title]="e.type === 'd' ? '点击进入目录' : (multiSelect ? '点击选择/取消选择' : '点击下载到本地 ' + (cfg().downloadDir || '~/Downloads'))">
                <i class="fas st-check" *ngIf="multiSelect && e.type !== 'd'" [ngClass]="isSelected(e) ? 'fa-check-square' : 'fa-square'"></i>
                <i class="fas st-check" *ngIf="multiSelect && e.type === 'd'"></i>
                <i class="fas" [ngClass]="e.type === 'd' ? 'fa-folder' : 'fa-file'"></i>
                <span class="st-name">{{e.name}}</span>
                <span class="st-size">{{e.type === 'd' ? '' : formatSize(e.size)}}</span>
            </div>
            <div class="st-empty" *ngIf="!connected && !errorMessage">
                <i class="fas fa-spinner fa-spin"></i> 正在连接远端...
            </div>
            <div class="st-empty" *ngIf="loading">
                <i class="fas fa-spinner fa-spin"></i> 读取目录...
            </div>
            <div class="st-empty" *ngIf="connected && !loading && !entries.length">
                空目录
            </div>
        </div>

        <div class="st-selbar" *ngIf="multiSelect">
            <span class="st-selcount">已选 {{selected.size}} 项</span>
            <span class="st-selactions">
                <button class="st-text-btn" [disabled]="!connected || busy || !fileEntries.length" (click)="toggleSelectAll()">{{allSelected() ? '取消全选' : '全选'}}</button>
                <button class="st-text-btn st-primary" [disabled]="!connected || busy || !selected.size" (click)="downloadSelected()">下载所选</button>
                <button class="st-text-btn" [disabled]="busy" (click)="toggleMultiSelect()">退出多选</button>
            </span>
        </div>

        <div class="st-foot">
            <div class="st-progress" *ngIf="progress">
                <div class="st-progress-label">
                    {{progress.phase === 'upload' ? '上传' : '下载'}} <span *ngIf="progress.count && progress.count > 1">({{progress.index}}/{{progress.count}})</span> {{progress.name}}
                    <span *ngIf="progress.total">{{percent()}}% ({{formatSize(progress.bytes)}} / {{formatSize(progress.total)}})</span>
                    <span *ngIf="!progress.total">{{formatSize(progress.bytes)}}</span>
                </div>
                <div class="st-progress-track">
                    <div class="st-progress-bar" [style.width.%]="percent()"></div>
                </div>
            </div>
            <div class="st-status" *ngIf="status === 'connecting'">
                <i class="fas fa-spinner fa-spin"></i> 正在连接并进入目标机...
            </div>
            <div class="st-status st-err" *ngIf="errorMessage">{{errorMessage}}</div>
            <div class="st-status st-err" *ngIf="opError">{{opError}}</div>
            <div class="st-status" *ngIf="lastMessage">{{lastMessage}}</div>
            <div class="st-hint" *ngIf="connected">
                点击文件下载到 {{cfg().downloadDir || '~/Downloads'}} · 拖拽本地文件或文件夹到此处上传到 {{cwd || '/'}} · 「多选」可批量下载
            </div>
            <div class="st-hint" *ngIf="status === 'error'">
                <button class="st-link" (click)="reconnect()">重试连接</button>
                可在 设置 → SSH 快传 里调整配置
            </div>
        </div>

        <div class="st-drop-hint" *ngIf="dragging">
            <div><i class="fas fa-cloud-upload-alt"></i><br>松开鼠标上传到 {{cwd || '/'}}</div>
        </div>
    </div>
    `,
    styles: [`
        :host { display: block; height: 100%; min-height: 0; }
        .st-panel {
            display: flex; flex-direction: column; height: 100%; min-height: 0; box-sizing: border-box;
            background: var(--theme-bg, #1d1f21); color: var(--theme-fg, #e5e5e5);
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 6px;
            font-size: 12px; overflow: hidden; position: relative;
        }
        .st-head { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px 4px; gap: 6px; }
        .st-title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .st-sub { font-weight: 400; opacity: .7; font-size: 11px; margin-left: 4px; }
        .st-actions { display: flex; gap: 2px; flex: none; align-items: center; }
        .st-pin-btn { color: var(--theme-primary, #3b82f6); }
        .st-rail {
            display: flex; flex-direction: column; align-items: center; gap: 8px;
            height: 100%; min-height: 0; box-sizing: border-box; padding-top: 10px;
            background: var(--theme-bg, #1d1f21); color: var(--theme-fg, #e5e5e5);
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 6px;
            cursor: pointer; font-size: 11px; user-select: none;
        }
        .st-rail:hover { background: var(--theme-bg-more-2, #3a3d41); }
        .st-rail i { font-size: 13px; color: var(--theme-primary, #3b82f6); }
        .st-rail-label { writing-mode: vertical-rl; letter-spacing: 2px; opacity: .75; }
        .st-btn {
            background: transparent; border: 1px solid transparent; color: inherit; border-radius: 4px;
            padding: 4px 6px; cursor: pointer; font-size: 12px; line-height: 1;
        }
        .st-btn:hover:not(:disabled) { background: var(--theme-bg-more-2, #3a3d41); }
        .st-btn:disabled { opacity: .4; cursor: default; }
        .st-multi-btn { font-size: 11px; padding: 4px 6px; white-space: nowrap; }
        .st-multi-on { background: var(--theme-primary, #3b82f6); color: var(--theme-primary-fg, #fff); }
        .st-multi-on:hover:not(:disabled) { background: var(--theme-primary, #3b82f6); opacity: .9; }
        .st-text-btn {
            background: transparent; border: 1px solid transparent; color: inherit; border-radius: 4px;
            padding: 3px 6px; cursor: pointer; font-size: 11px; line-height: 1.2; white-space: nowrap;
        }
        .st-text-btn:hover:not(:disabled) { background: var(--theme-bg-more-2, #3a3d41); }
        .st-text-btn:disabled { opacity: .4; cursor: default; }
        .st-text-btn.st-primary { color: var(--theme-primary, #3b82f6); }
        .st-bar { padding: 0 10px 6px; }
        .st-select {
            width: 100%; background: var(--theme-bg-more, #2a2c2e); color: inherit;
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 4px;
            padding: 4px 6px; font-size: 12px; outline: none;
        }
        .st-path { display: flex; gap: 4px; padding: 0 10px 6px; align-items: center; }
        .st-input {
            flex: 1; min-width: 0; background: var(--theme-bg-more, #2a2c2e); color: inherit;
            border: 1px solid var(--theme-bg-more-2, #3a3d41); border-radius: 4px;
            padding: 4px 6px; font-size: 12px; font-family: inherit; outline: none;
        }
        .st-input:focus { border-color: var(--theme-primary, #3b82f6); }
        .st-list { flex: 1; min-height: 0; overflow: auto; padding: 0 4px 4px; }
        .st-row { display: flex; align-items: center; gap: 6px; padding: 4px 6px; border-radius: 4px; cursor: pointer; white-space: nowrap; }
        .st-row:hover { background: var(--theme-bg-more-2, #3a3d41); }
        .st-row.st-selected { background: color-mix(in srgb, var(--theme-primary, #3b82f6) 24%, transparent); }
        .st-row i { flex: none; width: 14px; text-align: center; color: var(--theme-secondary, #9aa0a6); }
        .st-row i.st-check { color: var(--theme-secondary, #9aa0a6); opacity: .75; }
        .st-row.st-selected i.st-check { color: var(--theme-primary, #3b82f6); opacity: 1; }
        .st-row i.fa-folder { color: var(--theme-primary, #3b82f6); }
        .st-selbar {
            display: flex; align-items: center; justify-content: space-between; gap: 6px;
            padding: 5px 10px; border-top: 1px solid var(--theme-bg-more-2, #3a3d41);
            background: var(--theme-bg-more, #2a2c2e); font-size: 11px;
        }
        .st-selcount { opacity: .85; white-space: nowrap; }
        .st-selactions { display: flex; gap: 2px; flex: none; }
        .st-name { flex: 1; overflow: hidden; text-overflow: ellipsis; }
        .st-size { flex: none; opacity: .6; font-size: 11px; }
        .st-empty { padding: 16px 8px; text-align: center; opacity: .6; }
        .st-up { opacity: .8; }
        .st-foot { border-top: 1px solid var(--theme-bg-more-2, #3a3d41); padding: 6px 10px 8px; font-size: 11px; }
        .st-status { min-height: 15px; word-break: break-all; opacity: .85; }
        .st-err { color: var(--theme-danger-less, #ff6b6b); opacity: 1; }
        .st-hint { opacity: .55; line-height: 1.4; margin-top: 4px; word-break: break-all; }
        .st-link { background: none; border: none; color: var(--theme-primary, #3b82f6); cursor: pointer; padding: 0 2px; font-size: 11px; text-decoration: underline; }
        .st-progress { margin-bottom: 4px; }
        .st-progress-label { margin-bottom: 3px; word-break: break-all; opacity: .9; }
        .st-progress-track { height: 4px; background: var(--theme-bg-more-2, #3a3d41); border-radius: 2px; overflow: hidden; }
        .st-progress-bar { height: 100%; background: var(--theme-primary, #3b82f6); transition: width .15s; }
        .st-drop-hint {
            position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center;
            padding: 16px; background: rgba(0, 0, 0, .65); border: 2px dashed var(--theme-primary, #3b82f6);
            border-radius: 6px; z-index: 5; font-size: 13px; pointer-events: none;
        }
    `],
})
export class TransferPanelComponent implements OnInit, OnDestroy {
    pane: any = null
    tab: any = null

    @Output() pinnedChange = new EventEmitter<boolean>()

    /** Whether the panel is docked open. Toggled by the thumbtack button. */
    pinned = true

    status: 'connecting' | 'ready' | 'error' = 'connecting'
    connected = false
    switching = false
    direct = false
    hostLabel = ''
    errorMessage = ''
    opError = ''
    lastMessage = ''

    resources: TransferResource[] = []
    resource = ''
    cwd = ''
    pathInput = ''
    entries: Entry[] = []
    loading = false
    busy = false
    dragging = false
    multiSelect = false
    selected = new Set<string>()
    progress: { phase: string, name: string, bytes: number, total: number, index?: number, count?: number } | null = null

    private engine: EngineClient | null = null
    private pollTimer: any = null
    private connectTimer: any = null
    private destroyed = false
    private wantResource = ''
    private startSeq = 0
    private uploadInput: HTMLInputElement | null = null
    private folderInput: HTMLInputElement | null = null
    private configSub: any = null

    constructor (
        @Inject(AppService) private app: AppService,
        @Inject(ConfigService) private config: ConfigService,
        @Inject(LogService) private log: LogService,
        @Inject(NgZone) private zone: NgZone,
        @Inject(ChangeDetectorRef) private cdr: ChangeDetectorRef,
        @Inject(PasswordStorageService) private passwordStorage: PasswordStorageService,
    ) {}

    ngOnInit (): void {
        this.pinned = this.cfg().pinned !== false
        this.configSub = this.config.changed$?.subscribe?.(() => {
            const p = this.cfg().pinned !== false
            if (p !== this.pinned) {
                this.pinned = p
                this.zone.run(() => this.sync())
            }
        })
        this.resource = this.cfg().defaultResource || ''
        this.wantResource = this.resource
        void this.start()
        this.pollTimer = setInterval(() => this.pollTerminal(), 1500)
    }

    ngOnDestroy (): void {
        this.destroyed = true
        if (this.pollTimer) { clearInterval(this.pollTimer) }
        try { this.configSub?.unsubscribe?.() } catch { /* ignore */ }
        this.stopEngine()
    }

    cfg (): any {
        return this.config.store?.sshTransfer || {}
    }

    get resourceOptions (): TransferResource[] {
        if (this.resources.length) { return this.resources }
        return []
    }

    /** 供挂载服务在会话变化时调用 */
    restart (): void {
        this.reconnect(true)
    }

    /** 图钉按钮：钉住/收起右侧面板；状态存入 sshTransfer.pinned，连接保持不断开。 */
    togglePin (): void {
        this.pinned = !this.pinned
        const store = this.config.store?.sshTransfer
        if (store) {
            store.pinned = this.pinned
            try { this.config.save?.() } catch { /* ignore */ }
        }
        this.pinnedChange.emit(this.pinned)
        this.sync()
    }

    sync (): void {
        try { this.cdr.detectChanges() } catch { /* view may be destroyed */ }
    }

    private async start (): Promise<void> {
        const seq = ++this.startSeq
        this.stopEngine()
        this.connected = false
        this.status = 'connecting'
        this.errorMessage = ''
        this.opError = ''
        this.lastMessage = ''
        this.entries = []
        this.progress = null
        this.resources = []
        this.multiSelect = false
        this.selected.clear()
        this.cwd = ''
        this.pathInput = ''
        this.loading = false
        this.direct = false
        this.hostLabel = ''

        const tabOpts = this.tab?.profile?.options || this.pane?.profile?.options || {}
        // Prefer the live profile from ConfigService: a restored/recovered SSH tab may hold an
        // older snapshot of its profile (e.g. a stale password) that no longer matches config.yaml.
        const profileId = this.tab?.profile?.id || this.pane?.profile?.id
        const allProfiles: any[] = (this.config.store as any)?.profiles || []
        const liveProfile = allProfiles.find((p: any) => p && profileId && p.id === profileId) ||
            allProfiles.find((p: any) => {
                const o = p?.options || {}
                return o.host === tabOpts.host && Number(o.port || 22) === Number(tabOpts.port || 22) && (o.user || '') === (tabOpts.user || '')
            })
        const opts = liveProfile?.options || tabOpts
        const host = opts.host
        const port = Number(opts.port || 22)
        const user = opts.user || ''
        let password = typeof opts.password === 'string' ? opts.password : ''

        if (!host) {
            this.status = 'error'
            this.errorMessage = '无法从当前 SSH 会话读取堡垒机地址'
            this.sync()
            return
        }
        if (!password) {
            // Tabby stores passwords saved with "Set password" / "Remember" in the OS keychain
            // (or the vault), not in config.yaml. Read it through Tabby's own storage service so
            // profiles created by duplicating another profile work too.
            try {
                const stored = await this.passwordStorage.loadPassword({ options: { host, port, user } }, user)
                if (typeof stored === 'string' && stored) { password = stored }
            } catch (e) {
                this.log.warn('[ssh-transfer] could not load stored password', e)
            }
            if (seq !== this.startSeq || this.destroyed) { return }
        }
        if (!password) {
            this.status = 'error'
            this.errorMessage = '当前 SSH 配置没有保存密码：请在 Tabby 该账号设置里点「Set password」保存密码（或把 password 写入 config.yaml），然后点「重试连接」'
            this.sync()
            return
        }

        this.hostLabel = `${host}:${port}`
        const detected = this.detectTerminalFragment()
        const requested = detected || this.resource || this.cfg().defaultResource || ''
        this.wantResource = requested
        if (/^\d+$/.test(requested)) { this.resource = requested }

        const eng = new EngineClient({
            host,
            port,
            user,
            password,
            resource: requested,
        })
        eng.onEvent = (ev) => this.onEngineEvent(ev)
        eng.onFatal = (msg) => this.zone.run(() => {
            if (this.destroyed) { return }
            this.connected = false
            this.status = 'error'
            this.errorMessage = msg
            this.loading = false
            this.busy = false
            this.progress = null
            this.sync()
        })
        this.engine = eng
        eng.start()

        if (this.connectTimer) { clearTimeout(this.connectTimer) }
        this.connectTimer = setTimeout(() => {
            if (this.destroyed || this.status !== 'connecting') { return }
            this.zone.run(() => {
                this.status = 'error'
                this.errorMessage = '连接超时：堡垒机菜单或目标机没有响应'
                this.connected = false
                this.sync()
            })
            this.stopEngine()
        }, 75000)
        this.sync()
    }

    private stopEngine (): void {
        if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null }
        if (this.engine) {
            try { this.engine.destroy() } catch { /* ignore */ }
            this.engine = null
        }
    }

    reconnect (silent = false): void {
        if (this.busy) {
            this.opError = '传输进行中，请等待完成后再重连'
            this.sync()
            return
        }
        if (this.switching) { return }
        this.switching = true
        try {
            if (!silent) { this.lastMessage = '' }
            void this.start()
        } finally {
            this.switching = false
        }
    }

    private onEngineEvent (ev: any): void {
        if (this.destroyed) { return }
        this.zone.run(() => {
            switch (ev.ev) {
                case 'ready': {
                    this.resources = ev.resources || []
                    if (this.wantResource && !/^\d+$/.test(this.wantResource)) {
                        const idx = this.matchResource(this.wantResource)
                        if (idx) { this.resource = idx }
                    }
                    this.errorMessage = ''
                    this.sync()
                    break
                }
                case 'selected': {
                    if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null }
                    this.direct = !!ev.direct
                    this.resources = ev.resources || this.resources
                    if (this.direct) {
                        this.resource = ''
                    } else {
                        this.resource = ev.resource || this.resource
                        this.wantResource = this.resource
                    }
                    this.cwd = ev.cwd || '/'
                    this.pathInput = this.cwd
                    this.connected = true
                    this.status = 'ready'
                    this.errorMessage = ''
                    this.loading = true
                    this.sync()
                    this.loadDir(this.cwd).catch(() => { /* handled inside */ })
                    break
                }
                case 'progress': {
                    if (this.progress) {
                        this.progress.bytes = ev.bytes || 0
                        this.progress.total = ev.total || this.progress.total
                    }
                    this.sync()
                    break
                }
                case 'error': {
                    const msg = ev.message || '未知错误'
                    if (this.status === 'connecting') {
                        if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null }
                        this.status = 'error'
                        this.errorMessage = '连接失败: ' + msg
                        this.connected = false
                    } else {
                        this.opError = msg
                    }
                    this.sync()
                    break
                }
                case 'fatal': {
                    if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null }
                    this.connected = false
                    if (this.status !== 'error') {
                        this.status = 'error'
                        this.errorMessage = ev.message || '传输引擎异常退出'
                    }
                    this.loading = false
                    this.busy = false
                    this.progress = null
                    this.sync()
                    break
                }
            }
        })
    }

    private matchResource (frag: string): string {
        const f = String(frag || '').replace(/[.。…]+$/g, '').trim()
        if (!f) { return '' }
        if (/^\d+$/.test(f) && (!this.resources.length || this.resources.some(r => r.index === f))) { return f }
        const r = this.resources.find(x =>
            x.name === f || x.ip === f || x.name.startsWith(f) || f.startsWith(x.name) || x.ip.includes(f) || f.includes(x.ip))
        return r ? r.index : ''
    }

    private detectTerminalFragment (): string {
        try {
            const xterm = this.pane?.frontend?.xterm
            const buf = xterm?.buffer?.active
            if (!buf) { return '' }
            const start = Math.max(0, buf.length - 400)
            let text = ''
            for (let i = start; i < buf.length; i++) {
                const line = buf.getLine(i)
                if (line) { text += line.translateToString(true) + '\n' }
            }
            let last = ''
            const re = /正在连接\s*([^\s，,。]+)/g
            let m: RegExpExecArray | null
            while ((m = re.exec(text)) !== null) { last = m[1] }
            return last.replace(/[.。…]+$/g, '')
        } catch {
            return ''
        }
    }

    private pollTerminal (): void {
        if (this.destroyed || this.busy || this.switching) { return }
        if (this.status !== 'ready' || !this.resources.length) { return }
        const frag = this.detectTerminalFragment()
        if (!frag) { return }
        const idx = this.matchResource(frag)
        if (idx && idx !== this.resource) {
            this.resource = idx
            this.wantResource = idx
            this.lastMessage = `检测到会话已切换到资源 ${idx}，快传面板重连中...`
            this.sync()
            this.reconnect(true)
        }
    }

    async loadDir (p: string): Promise<void> {
        const eng = this.engine
        if (!eng || this.status !== 'ready') { return }
        this.loading = true
        this.opError = ''
        const prevCwd = this.cwd
        try {
            const r = await eng.request('list', { path: p || this.cwd || '/' }, 120000)
            this.cwd = r.path || p
            this.pathInput = this.cwd
            this.entries = r.entries || []
            if (this.multiSelect) {
                if (this.cwd !== prevCwd) {
                    this.selected.clear()
                } else {
                    const names = new Set(this.entries.filter(e => e.type !== 'd').map(e => e.name))
                    for (const n of Array.from(this.selected)) {
                        if (!names.has(n)) { this.selected.delete(n) }
                    }
                }
            }
        } catch (e) {
            this.opError = '读取目录失败: ' + errMsg(e)
        } finally {
            this.loading = false
            this.zone.run(() => this.sync())
        }
    }

    refresh (): void {
        if (!this.connected || this.busy) { return }
        this.loadDir(this.cwd || this.pathInput).catch(() => { /* handled */ })
    }

    gotoPath (): void {
        if (!this.connected || this.busy) { return }
        const p = (this.pathInput || '').trim() || this.cwd
        this.loadDir(p).catch(() => { /* handled */ })
    }

    goUp (): void {
        if (!this.connected || this.busy || !this.cwd || this.cwd === '/') { return }
        const parent = this.cwd.split('/').slice(0, -1).join('/') || '/'
        this.loadDir(parent).catch(() => { /* handled */ })
    }

    async goHome (): Promise<void> {
        if (!this.connected || this.busy || !this.engine) { return }
        try {
            const r = await this.engine.request('home', {}, 30000)
            if (r.home) {
                this.loadDir(r.home).catch(() => { /* handled */ })
            }
        } catch (e) {
            this.opError = '返回主目录失败: ' + errMsg(e)
            this.zone.run(() => this.sync())
        }
    }

    onPathInput (ev: Event): void {
        this.pathInput = (ev.target as HTMLInputElement).value
    }

    onResourceChange (ev: Event): void {
        const v = (ev.target as HTMLSelectElement).value
        if (!v || v === this.resource) { return }
        if (this.busy) {
            this.opError = '传输进行中，稍后再切换资源'
            this.sync()
            return
        }
        this.resource = v
        this.wantResource = v
        this.reconnect(true)
    }

    get fileEntries (): Entry[] {
        return this.entries.filter(e => e.type !== 'd')
    }

    isSelected (e: Entry): boolean {
        return e.type !== 'd' && this.selected.has(e.name)
    }

    toggleSelected (e: Entry): void {
        if (this.busy || e.type === 'd') { return }
        if (this.selected.has(e.name)) {
            this.selected.delete(e.name)
        } else {
            this.selected.add(e.name)
        }
        this.sync()
    }

    allSelected (): boolean {
        const files = this.fileEntries
        return files.length > 0 && files.every(e => this.selected.has(e.name))
    }

    toggleSelectAll (): void {
        if (this.busy) { return }
        const files = this.fileEntries
        if (this.allSelected()) {
            files.forEach(e => this.selected.delete(e.name))
        } else {
            files.forEach(e => this.selected.add(e.name))
        }
        this.sync()
    }

    toggleMultiSelect (): void {
        if (this.busy) {
            this.opError = '传输进行中，请等待完成后再切换多选'
            this.sync()
            return
        }
        this.multiSelect = !this.multiSelect
        this.selected.clear()
        this.sync()
    }

    downloadSelected (): void {
        if (this.busy || !this.connected || !this.selected.size) { return }
        const names = Array.from(this.selected)
        this.downloadMany(names).catch(() => { /* handled */ })
    }

    onEntryClick (e: Entry): void {
        if (this.busy) { return }
        if (e.type === 'd') {
            this.loadDir(joinRemote(this.cwd, e.name)).catch(() => { /* handled */ })
        } else if (this.multiSelect) {
            this.toggleSelected(e)
        } else {
            this.download(e.name).catch(() => { /* handled */ })
        }
    }

    async download (name: string): Promise<void> {
        await this.downloadMany([name])
    }

    private async downloadMany (names: string[]): Promise<void> {
        const eng = this.engine
        if (!eng || !this.connected || this.busy || !names.length) { return }
        const cfg = this.cfg()
        const localDir = expandHome(cfg.downloadDir || '~/Downloads')
        const total = names.length
        const leaveMulti = this.multiSelect
        let okCount = 0
        let totalBytes = 0
        let totalSeconds = 0
        const failures: string[] = []
        this.busy = true
        this.opError = ''
        this.lastMessage = ''
        this.zone.run(() => this.sync())
        try {
            for (let i = 0; i < names.length; i++) {
                const name = names[i]
                const remotePath = joinRemote(this.cwd, name)
                const entry = this.entries.find(x => x.name === name)
                this.progress = { phase: 'download', name, bytes: 0, total: entry?.size || 0, index: i + 1, count: total }
                this.zone.run(() => this.sync())
                try {
                    const r = await eng.request('download', { path: remotePath, localDir }, 0)
                    okCount++
                    totalBytes += Number(r.bytes || 0)
                    totalSeconds += Number(r.seconds || 0)
                    if (total === 1) {
                        this.lastMessage = `已下载 ${name} → ${r.localPath}（${this.formatSize(r.bytes)}，${Number(r.seconds || 0).toFixed(1)}s）`
                    }
                } catch (e) {
                    failures.push(`${name}（${errMsg(e)}）`)
                    if (total === 1) { this.opError = '下载失败: ' + errMsg(e) }
                }
            }
            if (total > 1) {
                if (okCount) {
                    this.lastMessage = `已下载 ${okCount}/${total} 个文件 → ${localDir}（共 ${this.formatSize(totalBytes)}，${totalSeconds.toFixed(1)}s）`
                }
                if (failures.length) {
                    this.opError = `有 ${failures.length} 个文件下载失败: ` + failures.join('；')
                }
            }
        } finally {
            this.busy = false
            this.progress = null
            if (leaveMulti) {
                this.multiSelect = false
                this.selected.clear()
            }
            this.zone.run(() => this.sync())
        }
    }

    pickUpload (): void {
        if (!this.connected || this.busy) { return }
        const input = this.uploadInput || (this.uploadInput = document.createElement('input'))
        input.type = 'file'
        input.multiple = true
        input.style.display = 'none'
        input.onchange = () => {
            const files = Array.from(input.files || [])
            input.value = ''
            if (!files.length) { return }
            const paths: string[] = []
            for (const f of files) {
                const p = this.pathForFile(f)
                if (p) { paths.push(p) }
            }
            if (paths.length) {
                this.uploadPaths(paths).catch(() => { /* handled */ })
            } else {
                this.opError = '无法读取所选文件的本地路径'
                this.sync()
            }
        }
        input.click()
    }

    pickUploadFolder (): void {
        if (!this.connected || this.busy) { return }
        const input = this.folderInput || (this.folderInput = document.createElement('input'))
        input.type = 'file'
        input.multiple = true
        ;(input as any).webkitdirectory = true
        input.style.display = 'none'
        input.onchange = () => {
            const files = Array.from(input.files || [])
            input.value = ''
            if (!files.length) {
                this.opError = '所选文件夹为空（只有空目录时无法通过按钮上传，请直接把文件夹拖到面板上）'
                this.sync()
                return
            }
            const root = this.folderRootFor(files)
            if (root) {
                this.uploadPaths([root]).catch(() => { /* handled */ })
            } else {
                this.opError = '无法读取所选文件夹的本地路径'
                this.sync()
            }
        }
        input.click()
    }

    /** Derive the absolute path of the selected folder from webkitRelativePath + webUtils path. */
    private folderRootFor (files: File[]): string {
        try {
            const f: any = files[0]
            const rel = String(f.webkitRelativePath || '').replace(/\\/g, '/')
            const abs = this.pathForFile(f)
            if (!rel || !abs) { return '' }
            const absNorm = abs.replace(/\\/g, '/')
            if (!absNorm.endsWith('/' + rel)) { return '' }
            // webkitRelativePath starts with the selected folder name (e.g. "myfolder/a.txt"),
            // so the folder itself is the parent + first path segment; keep a fallback in case
            // a platform omits the folder prefix.
            const parent = absNorm.slice(0, absNorm.length - rel.length - 1)
            const first = rel.split('/')[0]
            const candidates = [parent + '/' + first, parent]
            for (const c of candidates) {
                if (!c) { continue }
                try {
                    if (fs.statSync(c).isDirectory()) { return path.normalize(c) }
                } catch { /* try next */ }
            }
            return ''
        } catch {
            return ''
        }
    }

    onFilePicked (ev: Event): void {
        const input = ev.target as HTMLInputElement
        const files = Array.from(input.files || [])
        input.value = ''
        const paths: string[] = []
        for (const f of files) {
            const p = this.pathForFile(f)
            if (p) { paths.push(p) }
        }
        if (paths.length) {
            this.uploadPaths(paths).catch(() => { /* handled */ })
        }
    }

    onDragEnter (ev: DragEvent): void {
        ev.preventDefault()
        ev.stopPropagation()
        if (!this.connected || this.busy) { return }
        this.dragging = true
        this.sync()
    }

    onDragOver (ev: DragEvent): void {
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.dataTransfer) { ev.dataTransfer.dropEffect = 'copy' }
        if (!this.dragging && this.connected && !this.busy) {
            this.dragging = true
            this.sync()
        }
    }

    onDragLeave (ev: DragEvent): void {
        ev.preventDefault()
        ev.stopPropagation()
        const root = (ev.currentTarget as HTMLElement)
        const rel = ev.relatedTarget as Node | null
        if (!rel || !root || !root.contains(rel)) {
            this.dragging = false
            this.sync()
        }
    }

    onDrop (ev: DragEvent): void {
        ev.preventDefault()
        ev.stopPropagation()
        this.dragging = false
        const files = Array.from(ev.dataTransfer?.files || [])
        if (!this.connected || !this.engine) {
            this.opError = '尚未连接目标机'
            this.sync()
            return
        }
        if (this.busy) {
            this.opError = '有传输正在进行，请稍候'
            this.sync()
            return
        }
        const paths: string[] = []
        for (const f of files) {
            const p = this.pathForFile(f)
            if (p) { paths.push(p) } else if (f && f.name) {
                this.opError = '无法获取本地路径（仅支持从访达拖入本地文件或文件夹）: ' + f.name
            }
        }
        if (!paths.length) {
            if (!this.opError) { this.opError = '没有可上传的文件' }
            this.sync()
            return
        }
        this.uploadPaths(paths).catch(() => { /* handled */ })
    }

    private async uploadPaths (paths: string[]): Promise<void> {
        const eng = this.engine
        if (!eng || !this.connected || this.busy || !paths.length) { return }
        this.busy = true
        this.opError = ''
        this.lastMessage = ''
        this.progress = null
        this.zone.run(() => this.sync())
        try {
            const dirs: string[] = []
            const files: { localPath: string, relativePath: string, size: number }[] = []
            const folders: string[] = []
            let skipped = 0
            for (const p of paths) {
                let st: fs.Stats
                try {
                    st = await fs.promises.stat(p)
                } catch (e) {
                    throw new Error(`无法读取本地文件 ${p}: ${errMsg(e)}`)
                }
                if (st.isDirectory()) {
                    const rootName = path.basename(p) || 'folder'
                    folders.push(rootName)
                    await this.walkLocalDir(p, rootName, dirs, files, { n: 0 }, (n) => { skipped += n })
                } else if (st.isFile()) {
                    files.push({ localPath: p, relativePath: path.basename(p), size: st.size })
                } else {
                    throw new Error('不支持的文件类型: ' + path.basename(p))
                }
            }
            const singleName = paths.length === 1 && !folders.length && files.length === 1 ? files[0].relativePath : ''
            const total = files.length
            if (dirs.length) {
                this.lastMessage = '正在创建远端目录...'
                this.zone.run(() => this.sync())
                const remoteDirs = dirs.map(d => joinRemote(this.cwd || '/', d))
                await eng.request('mkdirp', { paths: remoteDirs }, 0)
            }
            let totalBytes = 0
            let totalSeconds = 0
            for (let i = 0; i < files.length; i++) {
                const f = files[i]
                const remoteDest = joinRemote(this.cwd || '/', f.relativePath)
                const remoteDir = path.posix.dirname(remoteDest)
                const remoteName = path.posix.basename(remoteDest)
                this.progress = { phase: 'upload', name: f.relativePath, bytes: 0, total: f.size, index: i + 1, count: total }
                this.lastMessage = ''
                this.zone.run(() => this.sync())
                const r = await eng.request('upload', {
                    localPath: f.localPath,
                    remoteDir,
                    remoteName,
                }, 0)
                totalBytes += Number(r.bytes || f.size)
                totalSeconds += Number(r.seconds || 0)
                if (singleName) {
                    this.lastMessage = `已上传 ${singleName} → ${r.remotePath || remoteDest}（${this.formatSize(r.bytes)}，${Number(r.seconds || 0).toFixed(1)}s）`
                }
            }
            if (!singleName) {
                if (!files.length && folders.length === 1) {
                    this.lastMessage = `已创建远端文件夹 ${folders[0]} → ${joinRemote(this.cwd || '/', folders[0])}`
                } else if (folders.length === 1 && files.length >= 1) {
                    this.lastMessage = `已上传文件夹 ${folders[0]}：${files.length} 个文件 → ${joinRemote(this.cwd || '/', folders[0])}（共 ${this.formatSize(totalBytes)}，${totalSeconds.toFixed(1)}s）`
                } else if (folders.length) {
                    this.lastMessage = `已上传 ${folders.length} 个文件夹（${files.length} 个文件）→ ${this.cwd || '/'}（共 ${this.formatSize(totalBytes)}，${totalSeconds.toFixed(1)}s）`
                } else {
                    this.lastMessage = `已上传 ${files.length} 个文件 → ${this.cwd || '/'}（共 ${this.formatSize(totalBytes)}，${totalSeconds.toFixed(1)}s）`
                }
            }
            if (skipped) { this.lastMessage += `（已跳过 ${skipped} 个符号链接/特殊文件）` }
            this.progress = null
            await this.loadDir(this.cwd).catch(() => { /* handled */ })
        } catch (e) {
            this.opError = '上传失败: ' + errMsg(e)
        } finally {
            this.busy = false
            this.progress = null
            this.dragging = false
            this.zone.run(() => this.sync())
        }
    }

    /**
     * Walk a local directory tree. Relative paths always use '/' so the remote layout
     * mirrors the local one. Symlinks and special files are skipped (counted in skipped).
     */
    private async walkLocalDir (
        localDir: string,
        relRoot: string,
        dirs: string[],
        files: { localPath: string, relativePath: string, size: number }[],
        skipped: { n: number },
        onSkipped: (n: number) => void,
    ): Promise<void> {
        dirs.push(relRoot)
        let items: fs.Dirent[]
        try {
            items = await fs.promises.readdir(localDir, { withFileTypes: true })
        } catch (e) {
            throw new Error(`无法读取本地目录 ${localDir}: ${errMsg(e)}`)
        }
        for (const it of items) {
            if (it.name === '.DS_Store') { continue }
            const lp = path.join(localDir, it.name)
            const rel = relRoot + '/' + it.name
            if (it.isSymbolicLink()) {
                skipped.n++
                onSkipped(1)
                continue
            }
            if (it.isDirectory()) {
                await this.walkLocalDir(lp, rel, dirs, files, skipped, onSkipped)
            } else if (it.isFile()) {
                let st: fs.Stats
                try {
                    st = await fs.promises.stat(lp)
                } catch {
                    skipped.n++
                    onSkipped(1)
                    continue
                }
                files.push({ localPath: lp, relativePath: rel, size: st.size })
            } else {
                skipped.n++
                onSkipped(1)
            }
        }
    }

    private pathForFile (f: File): string {
        try {
            // Electron >= 32 removed File.path; webUtils is the supported API.
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const electron = require('electron')
            if (electron?.webUtils?.getPathForFile) {
                const p = electron.webUtils.getPathForFile(f)
                if (p) { return p }
            }
        } catch { /* ignore */ }
        return (f as any).path || ''
    }

    formatSize (n: any): string {
        const v = Number(n || 0)
        if (!isFinite(v) || v <= 0) { return v === 0 ? '0 B' : '' }
        if (v < 1024) { return v + ' B' }
        if (v < 1024 * 1024) { return (v / 1024).toFixed(1) + ' KB' }
        if (v < 1024 * 1024 * 1024) { return (v / 1024 / 1024).toFixed(1) + ' MB' }
        return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }

    percent (): number {
        const p = this.progress
        if (!p || !p.total) { return 0 }
        return Math.min(100, Math.max(0, Math.round(p.bytes * 100 / p.total)))
    }
}
