import { SshTransferEngine } from './engine'
import type { EngineOptions as CoreOptions, EngineEvent, TransferResource } from './engine'

export type { TransferResource }
export type TransferEvent = EngineEvent
export type EngineOptions = CoreOptions

/**
 * In-process wrapper around SshTransferEngine.
 *
 * The first version of this plugin spawned a separate `node engine.js` process over
 * NDJSON stdio. That required Node.js to be installed on the machine. The engine now
 * runs inside the plugin bundle (see engine.ts), so colleagues only need Tabby.

 * The public surface is kept compatible with the panel: start(), request(cmd, payload),
 * destroy(), onEvent and onFatal. Requests are serialized because the engine drives a
 * single interactive shell; the panel normally issues one operation at a time anyway.
 */
export class EngineClient {
    onEvent: (ev: EngineEvent) => void = () => { /* noop */ }
    onFatal: (message: string) => void = () => { /* noop */ }

    private engine: SshTransferEngine | null = null
    private started = false
    private destroyed = false
    private queue: Promise<any> = Promise.resolve()
    private readonly options: CoreOptions
    private readonly log: (msg: string) => void

    constructor (options: CoreOptions, log?: (msg: string) => void) {
        this.options = options
        this.log = log || (() => { /* noop */ })
    }

    start (): void {
        if (this.started || this.destroyed) { return }
        this.started = true
        try {
            const eng = new SshTransferEngine(
                this.options,
                ev => {
                    if (this.destroyed) { return }
                    if (ev.ev === 'fatal') {
                        this.onFatal(ev.message || 'SSH 传输引擎异常退出')
                        return
                    }
                    this.onEvent(ev)
                },
                msg => this.log('[ssh-transfer] ' + msg),
            )
            this.engine = eng
            eng.start()
        } catch (e) {
            this.destroyed = true
            this.onFatal('无法启动传输引擎: ' + ((e as any)?.message || String(e)))
        }
    }

    request (cmd: string, payload: Record<string, any> = {}, _timeoutMs = 0): Promise<any> {
        if (this.destroyed || !this.engine) { return Promise.reject(new Error('传输引擎未运行')) }
        const run = this.queue.then(() => this.dispatch(cmd, payload))
        this.queue = run.then(() => { /* keep the chain alive */ }, () => { /* keep the chain alive */ })
        return run
    }

    /** Cancel the currently running operation; the waiting request rejects with '已取消'. */
    cancel (message?: string): void {
        try { this.engine?.cancel(message) } catch { /* ignore */ }
    }

    /** Answer a target-entry password/confirmation prompt. Bypasses the request queue. */
    supplyTargetPassword (password: string): void {
        this.engine?.supplyTargetPassword(password)
    }

    /** Abort an in-progress target entry. Bypasses the request queue. */
    abortTargetEntry (): void {
        this.engine?.abortTargetEntry()
    }

    destroy (): void {
        if (this.destroyed) { return }
        this.destroyed = true
        try { this.engine?.destroy() } catch { /* ignore */ }
        this.engine = null
    }

    private dispatch (cmd: string, payload: Record<string, any>): Promise<any> {
        const eng = this.engine
        if (!eng) { return Promise.reject(new Error('传输引擎未运行')) }
        switch (cmd) {
            case 'list':
                return eng.list(payload.path || '/')
            case 'download':
                return eng.download(payload.path, payload.localDir, payload.localName, { verify: payload.verify !== false })
            case 'upload':
                return eng.upload(payload.localPath, payload.remoteDir, payload.remoteName)
            case 'mkdirp':
                return eng.mkdirp(payload.paths || (payload.path ? [payload.path] : [])).then(() => ({ ok: true }))
            case 'rename':
                return eng.rename(payload.path, payload.newName)
            case 'createFile':
                return eng.createFile(payload.path)
            case 'createDir':
                return eng.createDirectory(payload.path)
            case 'remove':
                return eng.removePath(payload.path)
            case 'copy':
                return eng.copyPath(payload.src, payload.destDir, !!payload.overwrite)
            case 'move':
                return eng.movePath(payload.src, payload.destDir, !!payload.overwrite)
            case 'stat':
                return eng.statPath(payload.path)
            case 'identity':
                return eng.identity()
            case 'usersGroups':
                return eng.usersGroups()
            case 'chmod':
                return eng.chmodPath(payload.path, payload.mode, !!payload.recursive)
            case 'chown':
                return eng.chownPath(payload.path, payload.owner, payload.group, !!payload.recursive)
            case 'exec':
                return eng.execCommand(String(payload.cmd || ''), Number(payload.timeoutMs) || 60000)
            case 'enterTarget':
                return eng.enterTarget(String(payload.command || ''))
            case 'exitTarget':
                return eng.exitTarget().then(() => ({ ok: true }))
            case 'home':
                return Promise.resolve({ home: eng.getHome() })
            case 'ping':
                return Promise.resolve({ ok: true })
            case 'quit':
                this.destroy()
                return Promise.resolve({ ok: true })
            default:
                return Promise.reject(new Error('未知操作: ' + cmd))
        }
    }
}
