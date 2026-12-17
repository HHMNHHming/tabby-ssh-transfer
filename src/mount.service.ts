import { ApplicationRef, ComponentRef, EnvironmentInjector, Injectable, Inject, createComponent } from '@angular/core'
import { AppService, ConfigService, LogService } from 'tabby-core'
import { TransferPanelComponent } from './panel.component'

const COLLAPSED_WIDTH = 28

interface Mounted {
    ref: ComponentRef<TransferPanelComponent>
    host: HTMLElement
    tabEl: HTMLElement
    pane: any
    subs: any[]
}

/**
 * 桌面端挂载服务：像 tabby-sftp-panel 一样，把快传面板钉在 SSH 标签页右侧。
 * 只对 sshTransfer.hosts 中配置的 SSH 会话挂载；hosts 支持 host:port、host 或 '*'。
 */
@Injectable({ providedIn: 'root' })
export class TransferMountService {
    private mounts = new WeakMap<object, Mounted>()
    private timer: any = null

    constructor (
        @Inject(AppService) private app: AppService,
        @Inject(ConfigService) private config: ConfigService,
        @Inject(LogService) private log: LogService,
        @Inject(EnvironmentInjector) private injector: EnvironmentInjector,
        @Inject(ApplicationRef) private appRef: ApplicationRef,
    ) {
        this.sweepTabs()
        this.app.tabOpened$?.subscribe?.(() => this.sweepTabs())
        this.app.tabsChanged$?.subscribe?.(() => this.sweepTabs())
        this.config.changed$?.subscribe?.(() => this.sweepTabs())
        // SplitTabComponent 的 children 在视图初始化后才填充，恢复的标签页可能没有任何事件，
        // 因此用一个轻量轮询兜底，确保 SSH 子标签一出现就挂载。
        this.timer = setInterval(() => this.sweepTabs(), 800)
    }

    private cfg (): any {
        return this.config.store?.sshTransfer || {}
    }

    private isEnabled (): boolean {
        return this.cfg().enabled !== false
    }

    private isPinned (): boolean {
        return this.cfg().pinned !== false
    }

    /** 钉住时按配置宽度占位；收起时只占一条窄把手，不销毁组件（连接保留）。 */
    private applyDock (mounted: Mounted, pinned: boolean): void {
        if (pinned) {
            const width = Math.max(240, Math.min(560, Number(this.cfg().width) || 340))
            const flex = `0 0 ${width}px`
            if (mounted.host.style.flex !== flex) {
                mounted.host.style.flex = flex
                mounted.host.style.width = `${width}px`
            }
        } else {
            const flex = `0 0 ${COLLAPSED_WIDTH}px`
            if (mounted.host.style.flex !== flex) {
                mounted.host.style.flex = flex
                mounted.host.style.width = `${COLLAPSED_WIDTH}px`
            }
        }
    }

    private isSSHTab (tab: any): boolean {
        return !!tab && typeof tab.openSFTP === 'function' && 'sshSession' in tab
    }

    private hostMatches (tab: any): boolean {
        const opts = tab?.profile?.options
        if (!opts?.host) { return false }
        const hosts: string[] = (this.cfg().hosts || []).map((h: any) => String(h).trim()).filter(Boolean)
        if (!hosts.length) { return false }
        const host = String(opts.host)
        const id = `${host}:${Number(opts.port || 22)}`
        return hosts.some(h => h === '*' || h === id || h === host || h === `${host}:*`)
    }

    private qualifies (tab: any): boolean {
        return this.isSSHTab(tab) && this.hostMatches(tab)
    }

    /** 取一个顶层标签页里的所有叶子标签；SplitTabComponent 的子标签在初始化前可能为空 */
    private allTabs (topTab: any): any[] {
        if (!topTab) { return [] }
        try {
            if (typeof topTab.getAllTabs === 'function') {
                const all = topTab.getAllTabs()
                return Array.isArray(all) ? all : []
            }
        } catch { /* ignore */ }
        return [topTab]
    }

    private focusedPane (topTab: any): any {
        try {
            const f = typeof topTab?.getFocusedTab === 'function' ? topTab.getFocusedTab() : null
            // A split tab's focused child decides whether the panel belongs here: configured hosts only.
            if (f) { return this.isSSHTab(f) ? f : null }
        } catch { /* ignore */ }
        if (this.isSSHTab(topTab)) { return topTab }
        const all = this.allTabs(topTab).filter(t => this.isSSHTab(t))
        return all[0] || null
    }

    private splitTabEl (topTab: any, pane: any): HTMLElement | null {
        const root = (topTab?.hostView as any)?.rootNodes?.[0]
        if (root instanceof HTMLElement) { return root }
        const el = pane?.element?.nativeElement
        if (el instanceof HTMLElement) { return el.parentElement }
        return null
    }

    private sweepTabs (): void {
        const tabs: any[] = this.app.tabs || []
        for (const top of tabs) {
            if (!top) { continue }
            const mounted = this.mounts.get(top)
            const pane = this.focusedPane(top)
            if (mounted) {
                if (!this.isEnabled() || !pane || !this.qualifies(pane)) {
                    this.unmount(top)
                } else {
                    this.applyDock(mounted, this.isPinned())
                    this.syncPane(top, mounted, pane)
                }
                continue
            }
            if (!this.isEnabled()) { continue }
            if (!pane || !this.qualifies(pane)) { continue }
            if (!this.config.store?.sshTransfer) { continue }
            this.mount(top, pane)
        }
    }

    private mount (topTab: any, pane: any): void {
        if (this.mounts.has(topTab)) { return }
        const cfg = this.cfg()
        const tabEl = this.splitTabEl(topTab, pane)
        const container = tabEl?.parentElement
        if (!tabEl || !container) { return }

        const width = Math.max(240, Math.min(560, Number(cfg.width) || 340))
        const pinned = cfg.pinned !== false
        const host = document.createElement('div')
        host.className = 'ssh-transfer-host'
        host.style.position = 'relative'
        host.style.order = '1'
        host.style.flex = pinned ? `0 0 ${width}px` : `0 0 ${COLLAPSED_WIDTH}px`
        host.style.width = pinned ? `${width}px` : `${COLLAPSED_WIDTH}px`
        host.style.marginLeft = '8px'
        host.style.minWidth = '0'
        host.style.alignSelf = 'stretch'
        host.style.zIndex = '10'
        const stop = (e: Event) => e.stopPropagation()
        host.addEventListener('mousedown', stop)
        host.addEventListener('click', stop)
        host.addEventListener('keydown', stop)
        tabEl.style.minWidth = '0'
        container.appendChild(host)

        const ref = createComponent(TransferPanelComponent, {
            environmentInjector: this.injector,
            hostElement: host,
        })
        ref.instance.tab = pane
        ref.instance.pane = pane
        this.appRef.attachView(ref.hostView)

        const mounted: Mounted = { ref, host, tabEl, pane, subs: [] }
        this.mounts.set(topTab, mounted)

        mounted.subs.push(ref.instance.pinnedChange.subscribe((v: boolean) => {
            if (this.mounts.get(topTab) === mounted) { this.applyDock(mounted, v) }
        }))

        const updatePane = () => this.sweepTabs()
        mounted.subs.push(topTab.destroyed$?.subscribe?.(() => this.unmount(topTab)))
        mounted.subs.push(topTab.focusChanged$?.subscribe?.(updatePane))
        for (const paneTab of this.allTabs(topTab)) {
            if (this.isSSHTab(paneTab)) {
                mounted.subs.push(paneTab.sessionChanged$?.subscribe?.(updatePane))
                mounted.subs.push(paneTab.focusChanged$?.subscribe?.(updatePane))
            }
        }
        try {
            ref.changeDetectorRef.detectChanges()
        } catch (e) {
            this.log?.error?.('ssh-transfer: first render failed', e)
        }
    }

    private syncPane (topTab: any, mounted: Mounted, pane: any): void {
        if (!pane || mounted.pane === pane) { return }
        mounted.pane = pane
        mounted.ref.instance.tab = pane
        mounted.ref.instance.pane = pane
        mounted.ref.instance.restart()
    }

    private unmount (topTab: any): void {
        const m = this.mounts.get(topTab)
        if (!m) { return }
        this.mounts.delete(topTab)
        for (const s of m.subs) {
            try { s?.unsubscribe?.() } catch { /* ignore */ }
        }
        try { m.tabEl.style.minWidth = '' } catch { /* ignore */ }
        try { this.appRef.detachView(m.ref.hostView) } catch { /* ignore */ }
        try { m.ref.destroy() } catch { /* ignore */ }
        try { m.host.remove() } catch { /* ignore */ }
    }
}
