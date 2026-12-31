/**
 * In-process SSH transfer engine.
 *
 * The whole transfer engine lives inside the plugin bundle and uses ssh2
 * directly, so no external Node.js runtime is needed.
 *
 * The transport is still the interactive shell channel: the bastion only exposes
 * `session` channels (SFTP is a stub, direct-tcpip/exec are rejected).
 *   - list:     find -printf ... | base64 -w0
 *   - download: gzip -1 -c -- path | base64 -w0, streamed into gunzip + sha256
 *   - upload:   stty -icanon -echo; head -c N | base64 -d > tmp; mv tmp dest
 *
 * The engine auto-detects whether the remote side is a bastion with a resource
 * menu or a plain SSH shell. For a plain shell the menu step is skipped, so any
 * configured SSH host can be served.
 */
import { Client } from 'ssh2'
import { StringDecoder } from 'string_decoder'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import * as zlib from 'zlib'

export interface TransferResource {
    index: string
    user: string
    ip: string
    name: string
}

export interface EngineOptions {
    host: string
    port: number
    user: string
    password?: string
    /** Auth method from the Tabby profile: password | publicKey | agent | keyboardInteractive. */
    auth?: string | null
    /** PEM private key content (loaded from options.privateKeys by the panel). */
    privateKey?: string
    /** Passphrase for the private key, if encrypted. */
    passphrase?: string
    /** SSH agent socket path ($SSH_AUTH_SOCK). */
    agent?: string
    resource?: string | null
    /**
     * Channel-level keepalive interval in seconds. When the shell channel has been
     * idle for this long and no command is running, the engine sends a single CR
     * (a real SSH_MSG_CHANNEL_DATA byte) to reset the server's OpenSSH
     * `ChannelTimeout session=...` timer. 0 disables it; default 60.
     */
    channelKeepaliveInterval?: number
}

export interface EngineEvent {
    ev: string
    id?: string
    [key: string]: any
}

export interface RemoteEntry {
    type: string
    size: number
    mtime: number
    name: string
}

export interface DownloadResult {
    localPath: string
    bytes: number
    sha256: string
    seconds: number
    verified?: boolean
}

export interface DownloadOptions {
    /** When false, download a length snapshot without SHA-256 / size verification (for files still being written). */
    verify?: boolean
}

export interface UploadResult {
    localPath: string
    remotePath: string
    bytes: number
    sha256: string
    remoteSha: string | null
    seconds: number
}

export interface RemoteStat {
    path: string
    exists: boolean
    isDir: boolean
    isSymlink: boolean
    mode: number
    owner: string
    group: string
    size: number
}

export interface PathIdentity {
    uid: number
    isRoot: boolean
}

export interface UsersGroups {
    users: string[]
    groups: string[]
}

/** Tools discovered on the current remote shell (probed once per shell level). */
interface RemoteCaps {
    base64: boolean
    hexdump: boolean
    awk: boolean
    tr: boolean
    stat: boolean
    stty: boolean
    ls: boolean
    date: boolean
    cut: boolean
    wc: boolean
    head: boolean
    findPrintf: boolean
}

type Phase = 'starting' | 'boot' | 'wait-select' | 'entering' | 'targeting' | 'returning' | 'ready' | 'closed'

/** One shell level reached by typing a command (kubectl exec / ssh ...). */
interface TargetFrame {
    command: string
    marker: string
    cwd: string
    pid: string
    host: string
}

function shq (s: any): string {
    return "'" + String(s).replace(/'/g, "'\\''") + "'"
}
/** Normalize an absolute remote path; strips trailing slashes (except '/'). */
function normRemote (p: any): string {
    let v = String(p ?? '').trim()
    if (!v) { return '' }
    v = path.posix.normalize(v)
    if (v.length > 1) { v = v.replace(/\/+$/, '') }
    return v
}
const RS = (): string => 'QFT' + crypto.randomBytes(5).toString('hex').toUpperCase()
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function parseResources (text: string): TransferResource[] {
    const rows: TransferResource[] = []
    for (const m of text.matchAll(/\[(\d+)\]\s+(\S+)\s+\(([^)]+)\)/g)) {
        const who = m[2]
        const at = who.lastIndexOf('@')
        rows.push({
            index: m[1],
            user: at > 0 ? who.slice(0, at) : '',
            ip: at > 0 ? who.slice(at + 1) : who,
            name: m[3],
        })
    }
    return rows
}

export class SshTransferEngine {
    private client: any = null
    private stream: any = null
    private decoder = new StringDecoder('utf8')
    private phase: Phase = 'starting'
    private tail = ''
    private pending: { consume (text: string): void; fail (err: Error): void } | null = null
    private resources: TransferResource[] = []
    private selectedIndex: string | null = null
    private home = '/'
    private entering: { resolve: (v: string) => void; reject: (e: Error) => void; timer: any } | null = null
    // Target (container/pod) session state. The engine enters the target by typing a
    // user supplied command on the login shell; the same interactive channel then belongs
    // to the target shell. targetMarker belongs to the wrapper that runs the user command
    // and prints `${marker}_EXIT:<code>` once the target shell has exited again.
    private targetStack: TargetFrame[] = []
    private targeted = false
    private targetMarker: string | null = null
    private targetCommand: string | null = null
    private loginPid: string | null = null
    private loginHost = ''
    private targetRunSeen = false
    private targetWatch = ''
    private targetExitExpected = false
    private targetWait: { resolve: (r: { kind: 'prompt' | 'exit', code?: string, output: string }) => void; reject: (e: Error) => void; timer: any } | null = null
    private targetPrompt: { text: string, secret: boolean } | null = null
    private targetSecrets: string[] = []
    private returnWait: { resolve: () => void; reject: (e: Error) => void; timer: any } | null = null
    private bootTimer: any = null
    private keepaliveTimer: any = null
    private lastActivity = 0
    private caps: RemoteCaps | null = null
    private readonly keepaliveMs: number
    private closed = false
    private streamClosed = false
    private started = false
    private readonly opts: EngineOptions
    private readonly emit: (ev: EngineEvent) => void
    private readonly log: (msg: string) => void

    constructor (opts: EngineOptions, emit: (ev: EngineEvent) => void, log?: (msg: string) => void) {
        this.opts = opts
        this.emit = emit
        this.log = log || (() => { /* noop */ })
        const raw = opts.channelKeepaliveInterval === undefined || opts.channelKeepaliveInterval === null
            ? 60
            : Number(opts.channelKeepaliveInterval)
        const seconds = Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.min(3600, raw)) : 0
        this.keepaliveMs = seconds * 1000
    }

    // ------------------------------------------------------------------ public API

    start (): void {
        if (this.started || this.closed) { return }
        this.started = true
        if (!this.opts.password && !this.opts.privateKey && !this.opts.agent) {
            this.fatal(new Error('缺少认证信息（密码、私钥或 SSH Agent）'))
            return
        }
        this.phase = 'boot'
        this.caps = null
        const client = new Client()
        this.client = client
        client.on('ready', () => {
            client.shell({ term: 'xterm-256color', cols: 200, rows: 44 }, (err: any, st: any) => {
                if (err) { this.fatal(err); return }
                this.stream = st
                st.on('data', (d: any) => this.handleData(d))
                st.stderr?.on('data', () => { /* ignore */ })
                st.on('close', () => this.onStreamClose())
                st.on('error', (e: any) => this.log('stream error ' + ((e && e.message) || e)))
                this.log('ssh ready, shell opened')
            })
        })
        client.on('error', (e: any) => { this.log('ssh error ' + ((e && e.message) || e)); this.fatal(e) })
        client.on('close', () => { if (!this.closed) { this.onStreamClose() } })
        client.on('keyboard-interactive', (_name: string, _instr: string, _lang: string, prompts: any[], finish: any) => {
            const answer = this.opts.password || this.opts.passphrase || ''
            finish(Array.isArray(prompts) ? prompts.map(() => answer) : [answer])
        })
        this.log(`connecting ${this.opts.host}:${this.opts.port} as ${this.opts.user || ''}`)
        const conn: any = {
            host: this.opts.host,
            port: Number(this.opts.port) || 22,
            username: this.opts.user || undefined,
            tryKeyboard: true,
            readyTimeout: 20000,
            keepaliveInterval: 15000,
            keepaliveCountMax: 3,
        }
        if (this.opts.privateKey) {
            conn.privateKey = this.opts.privateKey
            if (this.opts.passphrase) { conn.passphrase = this.opts.passphrase }
        }
        if (this.opts.agent) { conn.agent = this.opts.agent }
        if (this.opts.password) { conn.password = this.opts.password }
        client.connect(conn)
        // If neither a bastion menu nor a plain shell prompt is detected, treat the
        // session as a plain shell after a grace period; if the remote looks like a
        // menu we do not understand, fail with a clear message.
        this.bootTimer = setTimeout(() => {
            if (this.closed || this.phase !== 'boot') { return }
            const t = this.cleanText(this.tail)
            const menuish = /操作命令/.test(t) || /\[\d+\]\s+\S+@\S+\s+\([^)]+\)/.test(t)
            if (t.trim() && !menuish) {
                this.onDirectReady()
            } else {
                this.fatal(new Error('等待 SSH 提示符/堡垒机菜单超时（未识别到菜单或目标机提示符）'))
            }
        }, 25000)
    }

    destroy (): void {
        if (this.closed) { return }
        this.closed = true
        this.phase = 'closed'
        this.clearTimers()
        this.failTargetWaiters(new Error('已断开'))
        this.failPending(new Error('已断开'))
        this.streamClosed = true
        try { this.stream?.removeAllListeners?.() } catch { /* ignore */ }
        try { this.stream?.destroy?.() } catch { /* ignore */ }
        try { this.client?.end?.() } catch { /* ignore */ }
        try { this.client?.destroy?.() } catch { /* ignore */ }
        this.stream = null
        this.client = null
    }

    getHome (): string {
        return this.home
    }

    /**
     * Cancel the operation currently in flight. Sends Ctrl-C to the remote shell and
     * rejects the pending download/upload/command so the panel can recover.
     */
    cancel (message = '已取消'): void {
        try { if (this.stream && !this.streamClosed) { this.stream.write('\x03') } } catch { /* ignore */ }
        this.failPending(new Error(message))
    }

    /** Run an arbitrary shell command and return its output (used for remote tar packaging). */
    execCommand (cmd: string, timeoutMs = 60000): Promise<string> {
        return this.execText(cmd, timeoutMs)
    }

    isTargeted (): boolean {
        return this.targeted
    }

    /**
     * Enter a container/pod (or any other target shell) by typing a user supplied
     * command into the login shell, e.g. `k2 exec -it pod -- bash`. The command is
     * intentionally limited to a single line and is never saved.
     *
     * The user command is wrapped as:
     *   M=<marker>; echo ${M}_RUN; <command>; echo ${M}_EXIT:$?
     * The wrapper keeps the login shell as the parent; when the target shell exits
     * later, the login shell prints the exit marker. We verify that the shell we ended
     * up in is not the login shell by comparing $$ and hostname with the identity
     * captured before entering.
     */
    async enterTarget (command: string): Promise<string> {
        const cmd = String(command ?? '').replace(/[\r\n]+/g, ' ').trim()
        if (!cmd) { throw new Error('请输入进入目标的命令') }
        if (this.closed || this.streamClosed) { throw new Error('远端会话已关闭') }
        if (this.phase !== 'ready') { throw new Error('当前状态无法进入目标') }
        if (this.pending) { throw new Error('当前有操作正在进行，请稍后再试') }
        const parent = this.currentTarget()
        const previousHome = this.home
        if (!this.loginPid && !this.loginHost) {
            try { await this.captureLoginIdentity() } catch { /* reported below */ }
        }
        if (!this.loginPid && !this.loginHost) { throw new Error('无法确认登录机身份，无法安全进入目标') }
        const basePid = parent ? parent.pid : this.loginPid
        const baseHost = parent ? parent.host : this.loginHost
        const M = RS()
        this.phase = 'targeting'
        this.tail = ''
        this.targetWatch = ''
        this.targetRunSeen = false
        this.targetPrompt = null
        this.targetSecrets = []
        this.targetMarker = M
        const wait = this.waitForTargetPrompt(90000)
        const runGuard = setTimeout(() => {
            if (this.targetWait && !this.targetRunSeen) {
                this.rejectTargetWait(new Error('进入命令没有被当前 shell 执行（可能是命令语法错误）'))
            }
        }, 15000)
        this.log('entering target: ' + cmd + (parent ? ` (depth ${this.targetStack.length + 1})` : ''))
        try {
            try {
                this.writeRaw(`M=${M}; echo \${M}_RUN; ${cmd}; echo \${M}_EXIT:$?\r`)
            } catch (e) {
                this.rejectTargetWait(e as Error)
            }
            let res: { kind: 'prompt' | 'exit', code?: string, output: string }
            res = await wait
            clearTimeout(runGuard)
            if (res.kind === 'exit') {
                throw new Error(this.entryError('进入目标失败：命令已退出（退出码 ' + (res.code || '?') + '）', res.output))
            }
            const P = RS()
            let out = ''
            try {
                out = await this.execText(`pwd; echo ${P}_T:$$:$(cat /proc/sys/kernel/hostname 2>/dev/null || hostname 2>/dev/null)`, 15000)
            } catch (e) {
                throw new Error(this.entryError('进入目标失败：无法确认目标环境（' + errText(e) + '）', res.output))
            }
            const id = this.parseProbe(out, P + '_T:')
            if (!id) {
                throw new Error(this.entryError('进入目标失败：目标环境没有返回身份信息', res.output))
            }
            const switched = (!!basePid && id.pid !== basePid) ||
                (!!baseHost && !!id.host && id.host !== baseHost)
            if (!switched) {
                throw new Error(this.entryError('进入目标失败：命令已退出或仍在当前 shell 上', res.output))
            }
            const cwd = this.lastPathBefore(out, P + '_T:')
            const frame: TargetFrame = { command: cmd, marker: M, cwd, pid: id.pid, host: id.host }
            this.targetStack.push(frame)
            this.phase = 'ready'
            this.tail = ''
            this.targetWatch = ''
            this.targetPrompt = null
            this.targeted = true
            this.targetCommand = cmd
            this.targetMarker = M
            this.home = cwd
            this.targetSecrets = []
            this.caps = null
            this.log(`target ready: depth=${this.targetStack.length} pid=${id.pid} host=${id.host || '?'} cwd=${cwd}`)
            this.emit({ ev: 'target', targeted: true, cwd: this.home, command: cmd, depth: this.targetStack.length })
            this.lastActivity = Date.now()
            this.armKeepalive()
            return this.home
        } catch (e) {
            clearTimeout(runGuard)
            this.targetPrompt = null
            this.targetSecrets = []
            this.tail = ''
            this.targetWatch = ''
            this.phase = 'ready'
            this.syncTargetState()
            this.home = parent ? parent.cwd : previousHome
            this.rejectTargetWait(e as Error)
            throw e
        }
    }

    /** Leave the current target shell (one level). Sends `exit`. */
    async exitTarget (): Promise<void> {
        if (this.closed || this.streamClosed) { throw new Error('远端会话已关闭') }
        if (!this.currentTarget() || this.phase !== 'ready') { throw new Error('当前不在目标环境中') }
        if (this.pending) { throw new Error('当前有操作正在进行，请稍后再试') }
        this.phase = 'returning'
        this.targetExitExpected = true
        this.tail = ''
        this.targetPrompt = null
        this.clearTimers()
        this.log('leaving target shell (depth ' + this.targetStack.length + ')')
        const wait = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.returnWait && this.returnWait.timer === timer) {
                    this.returnWait = null
                    reject(new Error('退出目标超时：未检测到返回上一层'))
                }
            }, 30000)
            this.returnWait = {
                resolve: () => { clearTimeout(timer); this.returnWait = null; resolve() },
                reject: (e) => { clearTimeout(timer); this.returnWait = null; reject(e) },
                timer,
            }
        })
        try {
            this.writeRaw('exit\r')
        } catch (e) {
            this.phase = 'ready'
            this.returnWait = null
            throw e
        }
        try {
            await wait
        } catch (e) {
            this.targetExitExpected = false
            if (this.targeted) { this.phase = 'ready'; this.armKeepalive() }
            throw e
        }
    }

    /** Answer a password / confirmation prompt shown by a target-entry command. */
    supplyTargetPassword (password: string): void {
        if (this.phase !== 'targeting' || !this.targetPrompt) { throw new Error('当前没有等待输入的提示') }
        const answer = String(password ?? '').replace(/[\r\n]+/g, ' ')
        if (answer) {
            this.targetSecrets.push(answer)
            if (this.targetSecrets.length > 5) { this.targetSecrets.splice(0, this.targetSecrets.length - 5) }
        }
        this.targetPrompt = null
        this.log('target prompt: answered')
        try {
            this.writeRaw(answer + '\r')
        } catch (e) {
            this.rejectTargetWait(e as Error)
            throw e
        }
    }

    /** Abort an in-progress target entry and return to the current shell. */
    abortTargetEntry (): void {
        if (this.phase !== 'targeting') { return }
        this.log('aborting target entry')
        this.targetPrompt = null
        try { this.writeRaw('\x03') } catch { /* ignore */ }
        this.rejectTargetWait(new Error('已取消进入目标'))
    }

    /**
     * Create one or more remote directories (mkdir -p). Used by folder uploads.
     */
    async mkdirp (dirs: string[]): Promise<void> {
        const list: string[] = []
        for (const d of dirs || []) {
            if (typeof d === 'string' && d && !list.includes(d)) { list.push(d) }
        }
        if (!list.length) { return }
        for (let i = 0; i < list.length; i += 40) {
            const chunk = list.slice(i, i + 40).map(shq).join(' ')
            const out = await this.execText(`mkdir -p -- ${chunk} 2>&1 && echo QFT_MKDIR_OK`, 120000)
            if (!out.includes('QFT_MKDIR_OK')) {
                throw new Error('创建远端目录失败: ' + (out || '').trim())
            }
        }
    }

    /**
     * Rename a file or directory inside its current parent directory.
     * Refuses to overwrite an existing target; returns the old and new absolute paths.
     */
    async rename (remotePath: string, newName: string): Promise<{ oldPath: string, newPath: string }> {
        const oldPath = String(remotePath || '').replace(/\/+$/, '')
        const name = String(newName ?? '').trim()
        if (!oldPath) { throw new Error('缺少要重命名的路径') }
        if (!name) { throw new Error('新名称不能为空') }
        if (name === '.' || name === '..') { throw new Error('名称不能是 . 或 ..') }
        if (name.includes('/') || name.includes('\0')) { throw new Error('名称不能包含 / 或 NUL 字符') }
        if (Buffer.byteLength(name, 'utf8') > 255) { throw new Error('名称过长（最多 255 字节）') }
        const newPath = path.posix.join(path.posix.dirname(oldPath), name)
        if (newPath === oldPath) { return { oldPath, newPath } }
        const qOld = shq(oldPath)
        const qNew = shq(newPath)
        const out = await this.execText(
            `if [ ! -e ${qOld} ] && [ ! -L ${qOld} ]; then echo QFT_RN_MISSING; ` +
            `elif [ -e ${qNew} ] || [ -L ${qNew} ]; then echo QFT_RN_EXISTS; ` +
            `elif mv -- ${qOld} ${qNew} 2>&1; then echo QFT_RN_OK; ` +
            `else echo QFT_RN_FAIL; fi`,
            60000,
        )
        if (!out.includes('QFT_RN_OK')) {
            if (out.includes('QFT_RN_MISSING')) { throw new Error('原文件或目录不存在: ' + oldPath) }
            if (out.includes('QFT_RN_EXISTS')) { throw new Error('目标名称已存在: ' + newPath) }
            throw new Error('重命名失败: ' + (out || '').trim())
        }
        return { oldPath, newPath }
    }

    /**
     * Create an empty file. Refuses to overwrite an existing path.
     */
    async createFile (remotePath: string): Promise<{ path: string }> {
        const p = normRemote(remotePath)
        if (!p) { throw new Error('缺少文件路径') }
        const q = shq(p)
        const out = await this.execText(
            `if [ -e ${q} ] || [ -L ${q} ]; then echo QFT_CR_EXISTS; ` +
            `elif ( : > ${q} ) 2>&1; then echo QFT_CR_OK; ` +
            `else echo QFT_CR_FAIL; fi`,
            60000,
        )
        if (out.includes('QFT_CR_EXISTS')) { throw new Error('目标名称已存在: ' + p) }
        if (!out.includes('QFT_CR_OK')) { throw new Error('创建文件失败: ' + (out || '').trim()) }
        return { path: p }
    }

    /**
     * Create a single directory. Refuses to overwrite an existing path.
     */
    async createDirectory (remotePath: string): Promise<{ path: string }> {
        const p = normRemote(remotePath)
        if (!p) { throw new Error('缺少目录路径') }
        const q = shq(p)
        const out = await this.execText(
            `if [ -e ${q} ] || [ -L ${q} ]; then echo QFT_CD_EXISTS; ` +
            `elif mkdir -- ${q} 2>&1; then echo QFT_CD_OK; ` +
            `else echo QFT_CD_FAIL; fi`,
            60000,
        )
        if (out.includes('QFT_CD_EXISTS')) { throw new Error('目标名称已存在: ' + p) }
        if (!out.includes('QFT_CD_OK')) { throw new Error('创建目录失败: ' + (out || '').trim()) }
        return { path: p }
    }

    /**
     * Delete a file, symlink or directory tree (rm -rf). Refuses to delete '/'.
     */
    async removePath (remotePath: string): Promise<{ path: string }> {
        const p = normRemote(remotePath)
        if (!p) { throw new Error('缺少要删除的路径') }
        if (p === '/') { throw new Error('不能删除根目录') }
        const out = await this.execText(`rm -rf -- ${shq(p)} 2>&1 && echo QFT_RM_OK`, 600000)
        if (!out.includes('QFT_RM_OK')) { throw new Error('删除失败: ' + (out || '').trim()) }
        return { path: p }
    }

    /**
     * Copy one file/directory into destDir, keeping its basename.
     * When overwrite is true an existing target is removed first.
     */
    async copyPath (srcPathIn: string, destDirIn: string, overwrite = false): Promise<{ srcPath: string, destPath: string }> {
        return this.transferPath('copy', srcPathIn, destDirIn, overwrite)
    }

    /**
     * Move one file/directory into destDir, keeping its basename.
     * When overwrite is true an existing target is removed first.
     */
    async movePath (srcPathIn: string, destDirIn: string, overwrite = false): Promise<{ srcPath: string, destPath: string }> {
        return this.transferPath('move', srcPathIn, destDirIn, overwrite)
    }

    private async transferPath (op: 'copy' | 'move', srcPathIn: string, destDirIn: string, overwrite: boolean): Promise<{ srcPath: string, destPath: string }> {
        const src = normRemote(srcPathIn)
        const destDir = normRemote(destDirIn)
        if (!src) { throw new Error('缺少源路径') }
        if (!destDir) { throw new Error('缺少目标目录') }
        if (!src.startsWith('/') || !destDir.startsWith('/')) { throw new Error('路径必须是绝对路径') }
        if (src === '/') { throw new Error('不能' + (op === 'copy' ? '复制' : '移动') + '根目录') }
        const base = path.posix.basename(src)
        if (!base || base === '.' || base === '..') { throw new Error('无效的源路径: ' + src) }
        const dest = path.posix.join(destDir, base)
        if (dest === src) { throw new Error('源路径和目标路径相同: ' + src) }
        if (dest.startsWith(src + '/')) {
            throw new Error('不能将文件夹' + (op === 'copy' ? '复制' : '移动') + '到其自身或子目录中: ' + dest)
        }
        const qSrc = shq(src)
        const qDestDir = shq(destDir)
        const qDest = shq(dest)
        const run = op === 'copy' ? 'cp -a' : 'mv'
        const label = op === 'copy' ? '复制' : '移动'
        const tag = op === 'copy' ? 'QFT_CP' : 'QFT_MV'
        const owBranch = overwrite
            ? `rm -rf -- ${qDest} && ${run} -- ${qSrc} ${qDest} 2>&1 && echo ${tag}_OK || echo ${tag}_FAIL`
            : `echo ${tag}_EXISTS`
        const out = await this.execText(
            `if [ ! -d ${qDestDir} ]; then echo ${tag}_NODIR; ` +
            `elif [ ! -e ${qSrc} ] && [ ! -L ${qSrc} ]; then echo ${tag}_NOSRC; ` +
            `elif [ -e ${qDest} ] || [ -L ${qDest} ]; then ${owBranch}; ` +
            `else ${run} -- ${qSrc} ${qDest} 2>&1 && echo ${tag}_OK || echo ${tag}_FAIL; fi`,
            600000,
        )
        if (out.includes(`${tag}_OK`)) { return { srcPath: src, destPath: dest } }
        if (out.includes(`${tag}_NODIR`)) { throw new Error('目标目录不存在: ' + destDir) }
        if (out.includes(`${tag}_NOSRC`)) { throw new Error('原路径不存在: ' + src) }
        if (out.includes(`${tag}_EXISTS`)) { throw new Error('目标名称已存在: ' + dest) }
        throw new Error(label + '失败: ' + (out || '').trim())
    }

    /**
     * Stat a remote path. Returns exists=false when the path does not exist.
     * `mode` is the numeric permission bits parsed from the octal stat output.
     */
    async statPath (remotePath: string): Promise<RemoteStat> {
        const p = normRemote(remotePath)
        if (!p) { throw new Error('缺少路径') }
        const q = shq(p)
        const caps = await this.ensureCaps()
        const out = await this.execText(
            `if [ ! -e ${q} ] && [ ! -L ${q} ]; then echo QFT_ST_MISSING; else ` +
            (caps.stat
                ? `stat -c 'QFT_ST %a|%U|%G|%s' -- ${q} 2>&1; `
                : `ls -ld -- ${q} 2>&1; `) +
            `if [ -d ${q} ]; then echo QFT_ST_DIR; else echo QFT_ST_FILE; fi; ` +
            `if [ -L ${q} ]; then echo QFT_ST_LINK; fi; fi`,
            60000,
        )
        const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        if (lines.includes('QFT_ST_MISSING')) {
            return { path: p, exists: false, isDir: false, isSymlink: false, mode: 0, owner: '', group: '', size: 0 }
        }
        if (caps.stat) {
            const stLine = lines.find(l => l.startsWith('QFT_ST '))
            if (!stLine) { throw new Error('读取文件信息失败: ' + (out || '').trim()) }
            const parts = stLine.slice('QFT_ST '.length).split('|')
            const mode = parseInt(parts[0] || '0', 8)
            return {
                path: p,
                exists: true,
                isDir: lines.includes('QFT_ST_DIR'),
                isSymlink: lines.includes('QFT_ST_LINK'),
                mode: isNaN(mode) ? 0 : mode,
                owner: (parts[1] || '').trim(),
                group: (parts[2] || '').trim(),
                size: Number(parts[3] || 0) || 0,
            }
        }
        const lsLine = lines.find(l => /^[-dlbcps][rwxStTs-]{9}/.test(l))
        if (!lsLine) { throw new Error('读取文件信息失败: ' + (out || '').trim()) }
        const cols = lsLine.trim().split(/\s+/)
        return {
            path: p,
            exists: true,
            isDir: lines.includes('QFT_ST_DIR'),
            isSymlink: lines.includes('QFT_ST_LINK'),
            mode: modeFromLs(cols[0] || ''),
            owner: cols[2] || '',
            group: cols[3] || '',
            size: Number(cols[4] || 0) || 0,
        }
    }

    /** Return the current user id and whether the remote shell runs as root. */
    async identity (): Promise<PathIdentity> {
        const out = await this.execText('id -u', 30000)
        const uid = parseInt(out.trim(), 10)
        return { uid: isNaN(uid) ? -1 : uid, isRoot: uid === 0 }
    }

    /** List account and group names (for the owner/group pickers in the permission dialog). */
    async usersGroups (): Promise<UsersGroups> {
        const out = await this.execText(
            `printf 'QFT_U:'; (getent passwd 2>/dev/null || cat /etc/passwd 2>/dev/null) | cut -d: -f1 | tr '\\n' ' '; echo; ` +
            `printf 'QFT_G:'; (getent group 2>/dev/null || cat /etc/group 2>/dev/null) | cut -d: -f1 | tr '\\n' ' '; echo`,
            60000,
        )
        const lines = out.split(/\r?\n/)
        const parse = (prefix: string): string[] => {
            const line = lines.find(l => l.startsWith(prefix))
            if (!line) { return [] }
            return Array.from(new Set(line.slice(prefix.length).trim().split(/\s+/).filter(Boolean)))
        }
        return { users: parse('QFT_U:'), groups: parse('QFT_G:') }
    }

    /** Change permission bits (octal string, 3 or 4 digits). */
    async chmodPath (remotePath: string, modeIn: string, recursive = false): Promise<void> {
        const p = normRemote(remotePath)
        if (!p) { throw new Error('缺少路径') }
        const mode = String(modeIn ?? '').trim()
        if (!/^[0-7]{3,4}$/.test(mode)) { throw new Error('无效的权限值（应为 3–4 位八进制数）: ' + mode) }
        const out = await this.execText(
            `chmod ${recursive ? '-R ' : ''}-- ${mode} ${shq(p)} 2>&1 && echo QFT_CH_OK`,
            120000,
        )
        if (!out.includes('QFT_CH_OK')) { throw new Error('修改权限失败: ' + (out || '').trim()) }
    }

    /** Change owner and/or group. Either owner or group may be empty. */
    async chownPath (remotePath: string, ownerIn: string, groupIn: string, recursive = false): Promise<void> {
        const p = normRemote(remotePath)
        if (!p) { throw new Error('缺少路径') }
        const owner = String(ownerIn ?? '').trim()
        const group = String(groupIn ?? '').trim()
        if (!owner && !group) { throw new Error('缺少新的所有者/属组') }
        const nameOk = /^[A-Za-z0-9_.\-$]+$/
        if (owner && !nameOk.test(owner)) { throw new Error('无效的所有者名称: ' + owner) }
        if (group && !nameOk.test(group)) { throw new Error('无效的属组名称: ' + group) }
        const spec = owner && group ? `${owner}:${group}` : (owner || `:${group}`)
        const out = await this.execText(
            `chown ${recursive ? '-R ' : ''}-- ${shq(spec)} ${shq(p)} 2>&1 && echo QFT_CHOWN_OK`,
            120000,
        )
        if (!out.includes('QFT_CHOWN_OK')) { throw new Error('修改所有者/属组失败: ' + (out || '').trim()) }
    }

    async list (p: string): Promise<{ path: string, entries: RemoteEntry[] }> {
        const dir = p || '.'
        const caps = await this.ensureCaps()
        const useBase64 = caps.base64
        const useHex = !useBase64 && caps.hexdump
        if (!useBase64 && !useHex) {
            throw new Error('目标环境缺少 base64 或 hexdump，无法读取目录')
        }
        let listing: string
        if (caps.findPrintf) {
            listing = `find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0' 2>/dev/null`
        } else {
            if (!caps.ls || !caps.date || !caps.cut) {
                throw new Error('目标环境的 find 不支持 -printf，且缺少 ls/date/cut，无法读取目录')
            }
            // BusyBox find has no -printf: build the same NUL separated records with a
            // plain shell loop. Globs include dotfiles but never '.' / '..'.
            listing = `for f in ./* ./.[!.]* ./..?*; do if [ ! -e "$f" ] && [ ! -L "$f" ]; then continue; fi; ` +
                `if [ -L "$f" ]; then y=l; elif [ -d "$f" ]; then y=d; else y=f; fi; ` +
                `s=$(ls -ld "$f" 2>/dev/null | { read -r _p _l _o _g s _r; printf '%s' "$s"; }); ` +
                `m=$(date -r "$f" +%s 2>/dev/null); ` +
                `printf '%s\\t%s\\t%s\\t%s\\0' "$y" "\${s:-0}" "\${m:-0}" "\${f#./}"; done`
        }
        const encode = useBase64 ? 'base64 -w0' : `hexdump -v -e '1/1 "%02x"'`
        const listCmd = caps.findPrintf && useBase64
            ? `find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0' 2>/dev/null | base64 -w0`
            : `{ ${listing}; } | ${encode}`
        const out = await this.execText(
            `( cd -- ${shq(dir)} 2>/dev/null && printf 'PWD:%s\\n' "$PWD" && ${listCmd} )`,
            60000,
        )
        if (!out.startsWith('PWD:')) { throw new Error('无法打开目录: ' + dir) }
        const nl = out.indexOf('\n')
        const pwd = out.slice(4, nl < 0 ? out.length : nl).replace(/\r/g, '').trim()
        const payload = nl < 0 ? '' : out.slice(nl + 1)
        let buf: Buffer
        if (useBase64) {
            const b64 = payload.replace(/[^A-Za-z0-9+/=]/g, '')
            buf = Buffer.from(b64, 'base64')
        } else {
            let hex = payload.replace(/[^0-9a-fA-F]/g, '')
            if (hex.length % 2) { hex = hex.slice(0, -1) }
            buf = Buffer.from(hex, 'hex')
        }
        const entries: RemoteEntry[] = []
        for (const rec of buf.toString('utf8').split('\0')) {
            if (!rec) { continue }
            const m = rec.match(/^([^\t]+)\t([^\t]+)\t([^\t]+)\t([\s\S]*)$/)
            if (!m) { continue }
            entries.push({ type: m[1], size: Number(m[2]) || 0, mtime: parseFloat(m[3]) || 0, name: m[4] })
        }
        sortEntries(entries)
        return { path: pwd || dir, entries }
    }

    async download (remotePath: string, localDir: string, localName?: string, opts: DownloadOptions = {}): Promise<DownloadResult> {
        const verify = opts.verify !== false
        if (!localDir) { throw new Error('缺少 localDir') }
        const caps = await this.ensureCaps()
        const useBase64 = caps.base64
        const useHex = !useBase64 && caps.hexdump
        if (!useBase64 && !useHex) {
            throw new Error('目标环境缺少 base64 或 hexdump，无法下载文件')
        }
        const meta = verify
            ? await this.remoteMeta(remotePath)
            : { sha256: '', size: await this.remoteSize(remotePath) }
        fs.mkdirSync(localDir, { recursive: true })
        fs.accessSync(localDir, fs.constants.W_OK)
        const remoteName = path.posix.basename(String(remotePath).replace(/\/+$/, '')) || 'download.bin'
        const dest = uniqueLocalPath(localDir, localName || remoteName)
        const M = RS()
        const B = M + '_BEGIN'
        const E = M + '_END'
        const tmp = dest + '.part'

        return new Promise<DownloadResult>((resolve, reject) => {
            const fileStream = fs.createWriteStream(tmp)
            const hasher = crypto.createHash('sha256')
            const gunzip = zlib.createGunzip()
            let outBytes = 0
            gunzip.on('data', c => { hasher.update(c); outBytes += c.length })
            gunzip.pipe(fileStream)
            let started = false
            let buf = ''
            let carry = ''
            let decodedBytes = 0
            let ended = false
            let failed = false
            const t0 = Date.now()
            let lastEmit = 0
            const cleanup = (): void => { try { fs.unlinkSync(tmp) } catch { /* ignore */ } }
            const fail = (err: any): void => {
                if (failed || ended) { return }
                failed = true
                this.pending = null
                cleanup()
                try { fileStream.destroy() } catch { /* ignore */ }
                try { gunzip.destroy() } catch { /* ignore */ }
                try { if (this.stream && !this.streamClosed) { this.stream.write('\x03') } } catch { /* ignore */ }
                try { this.stream?.resume() } catch { /* ignore */ }
                reject(err)
            }
            fileStream.on('error', fail)
            gunzip.on('error', fail)

            const feed = (text: string): void => {
                let dec: Buffer
                if (useBase64) {
                    const b64 = carry + text.replace(/[^A-Za-z0-9+/=]/g, '')
                    const n = b64.length - (b64.length % 4)
                    if (n <= 0) { carry = b64; return }
                    const chunk = b64.slice(0, n)
                    carry = b64.slice(n)
                    dec = Buffer.from(chunk, 'base64')
                } else {
                    let hex = carry + text.replace(/[^0-9a-fA-F]/g, '')
                    const n = hex.length - (hex.length % 2)
                    if (n <= 0) { carry = hex; return }
                    const chunk = hex.slice(0, n)
                    carry = hex.slice(n)
                    dec = Buffer.from(chunk, 'hex')
                }
                decodedBytes += dec.length
                const ok = gunzip.write(dec)
                if (!ok) {
                    this.log('download backpressure: pausing stream')
                    try { this.stream.pause() } catch { /* ignore */ }
                    gunzip.once('drain', () => { this.log('download backpressure: resuming stream'); try { this.stream.resume() } catch { /* ignore */ } })
                }
                const now = Date.now()
                if (now - lastEmit > 300 || decodedBytes >= meta.size) {
                    lastEmit = now
                    this.emit({ ev: 'progress', phase: 'download', bytes: outBytes, total: meta.size })
                }
            }
            const finish = (): void => {
                if (ended || failed) { return }
                if (carry) {
                    try {
                        const dec = Buffer.from(carry, useBase64 ? 'base64' : 'hex')
                        carry = ''
                        decodedBytes += dec.length
                        gunzip.write(dec)
                    } catch (e) { fail(e); return }
                }
                ended = true
                this.pending = null
                fileStream.on('finish', () => {
                    if (failed) { return }
                    let localSize = -1
                    try { localSize = fs.statSync(tmp).size } catch { /* ignore */ }
                    const sha = hasher.digest('hex')
                    if (verify) {
                        if (sha.toLowerCase() !== meta.sha256) { cleanup(); reject(new Error(`sha256 校验失败: 本地 ${sha} != 远端 ${meta.sha256}`)); return }
                        if (localSize !== meta.size) { cleanup(); reject(new Error(`文件大小不一致: 本地 ${localSize} != 远端 ${meta.size}`)); return }
                    } else if (localSize < 0) {
                        cleanup(); reject(new Error('本地文件写入失败')); return
                    }
                    try { fs.renameSync(tmp, dest) } catch (e) { cleanup(); reject(e); return }
                    this.emit({ ev: 'progress', phase: 'download', bytes: localSize, total: verify ? meta.size : localSize })
                    resolve({ localPath: dest, bytes: localSize, sha256: sha, seconds: (Date.now() - t0) / 1000, verified: verify })
                })
                gunzip.end()
                // If the channel was paused for backpressure, make sure it resumes once the
                // END marker has been consumed; otherwise the next command would never be read.
                try { this.stream?.resume() } catch { /* ignore */ }
            }
            this.pending = {
                consume: (text: string) => {
                    if (failed || ended) { return }
                    buf += text
                    if (!started) {
                        const bi = buf.indexOf(B)
                        if (bi < 0) {
                            if (buf.length > B.length + 4096) { buf = buf.slice(-(B.length + 64)) }
                            return
                        }
                        started = true
                        buf = buf.slice(bi + B.length)
                    }
                    const ei = buf.indexOf(E)
                    if (ei >= 0) {
                        feed(buf.slice(0, ei))
                        finish()
                        return
                    }
                    const keep = E.length - 1
                    if (buf.length > keep) {
                        feed(buf.slice(0, buf.length - keep))
                        buf = buf.slice(buf.length - keep)
                    }
                },
                fail: (err: Error) => fail(err),
            }
            try {
                const reader = verify
                    ? `gzip -1 -c -- ${shq(remotePath)}`
                    : `head -c ${meta.size} -- ${shq(remotePath)} | gzip -1 -c`
                const encoder = useBase64 ? 'base64 -w0' : `hexdump -v -e '1/1 "%02x"'`
                this.writeRaw(`M=${M}; echo \${M}_BEGIN; ${reader} | ${encoder}; echo; echo \${M}_END\r`)
            } catch (e) { fail(e) }
        })
    }

    async upload (localPath: string, remoteDirIn: string, remoteNameIn?: string): Promise<UploadResult> {
        let st: fs.Stats
        try { st = fs.statSync(localPath) } catch (e) { throw new Error('本地文件不存在: ' + localPath) }
        if (!st.isFile()) { throw new Error('只能上传普通文件: ' + localPath) }
        const size = st.size
        let lsha: string
        try { lsha = await this.hashFile(localPath) } catch (e) { throw new Error('读取本地文件失败: ' + ((e && (e as Error).message) || e)) }
        const remoteDir = String(remoteDirIn || '/tmp').replace(/\/+$/, '') || '/'
        const remoteName = remoteNameIn || path.basename(localPath)
        const dest = remoteDir === '/' ? '/' + remoteName : remoteDir + '/' + remoteName
        const tmp = (remoteDir === '/' ? '' : remoteDir) + '/.tabby-upload-' + crypto.randomBytes(6).toString('hex') + '.part'
        const caps = await this.ensureCaps()
        if (!caps.base64 || !caps.stty) {
            return this.uploadHex(localPath, dest, size, lsha, tmp)
        }
        const M = RS()
        const RDY = M + '_RDY'
        const RAW = M + '_RAW'
        const OK = M + '_OK'
        const END = M + '_END'
        // Non-canonical mode + `head -c`: canonical line-by-line input through the pty
        // was measured at ~0.5s per line, which made large uploads unusable.
        const b64len = Math.ceil(size / 3) * 4
        let buf = ''
        let tailBuf = ''
        let rdySeen = false
        let rawSeen = false
        let feeding = false
        let finished = false
        let bytesSent = 0
        let sentB64 = 0
        let lastEmit = 0
        const t0 = Date.now()
        let timer: any = null

        return new Promise<UploadResult>((resolve, reject) => {
            const done = (v: UploadResult): void => { if (timer) { clearTimeout(timer) }; resolve(v) }
            const fail = (err: any): void => {
                if (finished) { return }
                finished = true
                if (timer) { clearTimeout(timer) }
                this.pending = null
                try { if (this.stream && !this.streamClosed) { this.stream.write('\x03') } } catch { /* ignore */ }
                setTimeout(() => { try { if (this.stream && !this.streamClosed) { this.stream.write('stty icanon echo\r') } } catch { /* ignore */ } }, 200)
                reject(err)
            }
            const checkEnd = (): void => {
                if (finished || feeding) { return }
                const ei = tailBuf.indexOf(END)
                if (ei < 0) {
                    if (tailBuf.length > END.length + 65536) { tailBuf = tailBuf.slice(-(END.length + 1024)) }
                    return
                }
                finished = true
                this.pending = null
                if (timer) { clearTimeout(timer) }
                const body = tailBuf.slice(0, ei)
                const okAt = body.lastIndexOf(OK)
                const ok = okAt >= 0
                const shaMatch = ok ? body.slice(okAt).match(/[0-9a-f]{64}/i) : null
                const remoteSha = shaMatch ? shaMatch[0].toLowerCase() : null
                if (!ok) { reject(new Error('远端写入/移动失败')); return }
                if (remoteSha && remoteSha !== lsha) { reject(new Error(`上传 sha256 校验失败: 本地 ${lsha} != 远端 ${remoteSha}`)); return }
                resolve({ localPath, remotePath: dest, bytes: size, sha256: lsha, remoteSha, seconds: (Date.now() - t0) / 1000 })
            }
            const feed = async (): Promise<void> => {
                feeding = true
                let fh: fs.ReadStream | null = null
                try {
                    // highWaterMark is a multiple of 3, so each chunk's base64 stands alone
                    // and can be concatenated without padding issues.
                    fh = fs.createReadStream(localPath, { highWaterMark: 48 * 1024 })
                    for await (const chunk of fh) {
                        if (finished) { return }
                        const b64 = (chunk as Buffer).toString('base64')
                        await this.writeP(b64)
                        sentB64 += b64.length
                        bytesSent += (chunk as Buffer).length
                        const now = Date.now()
                        if (now - lastEmit > 300 || bytesSent >= size) {
                            lastEmit = now
                            this.emit({ ev: 'progress', phase: 'upload', bytes: bytesSent, total: size })
                        }
                    }
                } catch (e) {
                    fail(e)
                    return
                } finally {
                    try { fh?.destroy() } catch { /* ignore */ }
                }
                if (finished) { return }
                if (sentB64 !== b64len) { fail(new Error(`上传数据长度异常: 已发送 ${sentB64} / 预期 ${b64len}`)); return }
                feeding = false
                checkEnd()
            }

            timer = setTimeout(() => { if (!finished) { fail(new Error('上传超时')) } }, Math.max(10 * 60 * 1000, size * 20))

            this.pending = {
                consume: (text: string) => {
                    if (finished) { return }
                    if (!rdySeen) {
                        buf += text
                        const i = buf.indexOf(RDY)
                        if (i < 0) {
                            if (buf.length > RDY.length + 8192) { buf = buf.slice(-(RDY.length + 128)) }
                            return
                        }
                        rdySeen = true
                        buf = buf.slice(i + RDY.length)
                    } else if (!rawSeen) {
                        buf += text
                    }
                    if (!rawSeen) {
                        const j = buf.indexOf(RAW)
                        if (j < 0) {
                            if (buf.length > RAW.length + 8192) { buf = buf.slice(-(RAW.length + 128)) }
                            return
                        }
                        rawSeen = true
                        buf = buf.slice(j + RAW.length)
                        this.log(`upload RAW received, sending ${b64len} base64 bytes`)
                        void feed()
                        return
                    }
                    tailBuf += text
                    checkEnd()
                },
                fail: (err: Error) => fail(err),
            }

            const cmd = `M=${M}; stty -echo; echo \${M}_RDY; stty -icanon -echo; echo \${M}_RAW; head -c ${b64len} | base64 -d > ${shq(tmp)}; stty icanon echo; if mv -f -- ${shq(tmp)} ${shq(dest)}; then echo \${M}_OK; else echo \${M}_FAIL; fi; sha256sum -- ${shq(dest)}; echo \${M}_END`
            try { this.writeRaw(cmd + '\r') } catch (e) { fail(e) }
        })
    }

    /**
     * Upload fallback for minimal shells without base64/stty. Hex is sent as lines
     * and decoded by `head -c N | tr -d '\n' | awk`; N counts the newline bytes too,
     * so head stops exactly after the payload. The typescript source is only an
     * executable sh snippet; the file contents themselves never touch the disk as
     * text on the remote side.
     */
    private async uploadHex (localPath: string, dest: string, size: number, lsha: string, tmp: string): Promise<UploadResult> {
        const caps = await this.ensureCaps()
        if (!caps.awk || !caps.tr || !caps.head) {
            throw new Error('目标环境缺少 base64/stty，且缺少 awk/tr/head，无法上传文件')
        }
        const lineLen = 512
        const hexLen = size * 2
        const lines = Math.ceil(hexLen / lineLen)
        const total = hexLen + lines
        const M = RS()
        const RDY = M + '_RDY'
        const OK = M + '_OK'
        const END = M + '_END'
        let buf = ''
        let tailBuf = ''
        let rdySeen = false
        let feeding = false
        let finished = false
        let bytesSent = 0
        let sent = 0
        let lastEmit = 0
        let timer: any = null
        const t0 = Date.now()

        return new Promise<UploadResult>((resolve, reject) => {
            const fail = (err: any): void => {
                if (finished) { return }
                finished = true
                if (timer) { clearTimeout(timer) }
                this.pending = null
                try { if (this.stream && !this.streamClosed) { this.stream.write('\x03') } } catch { /* ignore */ }
                reject(err)
            }
            const checkEnd = (): void => {
                if (finished || feeding) { return }
                const ei = tailBuf.indexOf(END)
                if (ei < 0) {
                    if (tailBuf.length > END.length + 65536) { tailBuf = tailBuf.slice(-(END.length + 1024)) }
                    return
                }
                finished = true
                this.pending = null
                if (timer) { clearTimeout(timer) }
                const body = tailBuf.slice(0, ei)
                const okAt = body.lastIndexOf(OK)
                const ok = okAt >= 0
                const shaMatch = ok ? body.slice(okAt).match(/[0-9a-f]{64}/i) : null
                const remoteSha = shaMatch ? shaMatch[0].toLowerCase() : null
                if (!ok) { reject(new Error('远端写入/移动失败')); return }
                if (remoteSha && remoteSha !== lsha) { reject(new Error(`上传 sha256 校验失败: 本地 ${lsha} != 远端 ${remoteSha}`)); return }
                resolve({ localPath, remotePath: dest, bytes: size, sha256: lsha, remoteSha, seconds: (Date.now() - t0) / 1000 })
            }
            const feed = async (): Promise<void> => {
                feeding = true
                let fh: fs.ReadStream | null = null
                try {
                    fh = fs.createReadStream(localPath, { highWaterMark: 48 * 1024 })
                    for await (const chunk of fh) {
                        if (finished) { return }
                        const hex = (chunk as Buffer).toString('hex')
                        let out = ''
                        for (let i = 0; i < hex.length; i += lineLen) {
                            out += hex.slice(i, i + lineLen) + '\n'
                        }
                        await this.writeP(out)
                        sent += out.length
                        bytesSent += (chunk as Buffer).length
                        const now = Date.now()
                        if (now - lastEmit > 300 || bytesSent >= size) {
                            lastEmit = now
                            this.emit({ ev: 'progress', phase: 'upload', bytes: bytesSent, total: size })
                        }
                    }
                } catch (e) {
                    fail(e)
                    return
                } finally {
                    try { fh?.destroy() } catch { /* ignore */ }
                }
                if (finished) { return }
                if (sent !== total) { fail(new Error(`上传数据长度异常: 已发送 ${sent} / 预期 ${total}`)); return }
                feeding = false
                checkEnd()
            }

            timer = setTimeout(() => { if (!finished) { fail(new Error('上传超时')) } }, Math.max(10 * 60 * 1000, size * 40))

            this.pending = {
                consume: (text: string) => {
                    if (finished) { return }
                    if (!rdySeen) {
                        buf += text
                        const i = buf.indexOf(RDY)
                        if (i < 0) {
                            if (buf.length > RDY.length + 8192) { buf = buf.slice(-(RDY.length + 128)) }
                            return
                        }
                        rdySeen = true
                        tailBuf = buf.slice(i + RDY.length)
                        buf = ''
                        this.log(`uploadHex RDY received, sending ${total} hex bytes`)
                        void (async () => {
                            // Give head a moment to start reading; the remote pty can
                            // otherwise echo/buffer the first burst before the consumer exists.
                            await sleep(120)
                            if (!finished && !feeding) { await feed() }
                        })()
                        return
                    }
                    tailBuf += text
                    checkEnd()
                },
                fail: (err: Error) => fail(err),
            }

            const cmd = `M=${M}; echo \${M}_RDY; head -c ${total} | tr -d '\\n' | LC_ALL=C awk 'BEGIN{s="0123456789abcdef"}{for(i=1;i<=length($0);i+=2){a=index(s,substr($0,i,1))-1;b=index(s,substr($0,i+1,1))-1;if(a>=0&&b>=0)printf "%c", a*16+b}}' > ${shq(tmp)}; if mv -f -- ${shq(tmp)} ${shq(dest)}; then echo \${M}_OK; else echo \${M}_FAIL; fi; sha256sum -- ${shq(dest)}; echo \${M}_END`
            try { this.writeRaw(cmd + '\r') } catch (e) { fail(e) }
        })
    }

    // ------------------------------------------------------------------ internals

    private cleanText (t: string): string {
        return t.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '')
    }

    /**
     * Detect tools available on the current remote shell. Minimal images
     * (BusyBox/OpenWrt) may lack base64/stty/stat/find -printf; operations then
     * fall back to hexdump/hex/awk equivalents. Cached until the shell changes.
     */
    private async ensureCaps (): Promise<RemoteCaps> {
        if (this.caps) { return this.caps }
        const names = ['base64', 'hexdump', 'awk', 'tr', 'stat', 'stty', 'ls', 'date', 'cut', 'wc', 'head']
        const out = await this.execText(
            `printf 'QFT_CAPS'; for c in ${names.join(' ')}; do if command -v $c >/dev/null 2>&1; then printf ' %s=1' $c; else printf ' %s=0' $c; fi; done; ` +
            `if find . -maxdepth 0 -printf '' >/dev/null 2>&1; then printf ' findprintf=1'; else printf ' findprintf=0'; fi; printf '\\n'`,
            15000,
        )
        const line = out.split(/\r?\n/).find(l => l.includes('QFT_CAPS'))
        if (!line) {
            this.log('remote caps probe failed: ' + out.slice(0, 400))
            throw new Error('无法探测目标环境支持的工具')
        }
        const caps: RemoteCaps = {
            base64: false, hexdump: false, awk: false, tr: false, stat: false, stty: false,
            ls: false, date: false, cut: false, wc: false, head: false, findPrintf: false,
        }
        const map = caps as unknown as Record<string, boolean>
        for (const tok of line.slice(line.indexOf('QFT_CAPS') + 8).trim().split(/\s+/)) {
            const eq = tok.indexOf('=')
            if (eq <= 0) { continue }
            const k = tok.slice(0, eq)
            const v = tok.slice(eq + 1) === '1'
            if (k === 'findprintf') { caps.findPrintf = v } else if (k in map) { map[k] = v }
        }
        this.caps = caps
        this.log('remote caps: ' + JSON.stringify(caps))
        return caps
    }

    private clearTimers (): void {
        if (this.bootTimer) { clearTimeout(this.bootTimer); this.bootTimer = null }
        if (this.keepaliveTimer) { clearTimeout(this.keepaliveTimer); this.keepaliveTimer = null }
    }

    /** Record real channel traffic and re-arm the idle-heartbeat timer. */
    private touchActivity (): void {
        this.lastActivity = Date.now()
        this.armKeepalive()
    }

    private armKeepalive (): void {
        if (this.keepaliveTimer) { clearTimeout(this.keepaliveTimer); this.keepaliveTimer = null }
        if (this.keepaliveMs <= 0 || this.closed || this.phase !== 'ready') { return }
        const elapsed = Date.now() - this.lastActivity
        const delay = Math.max(250, this.keepaliveMs - Math.max(0, elapsed))
        this.keepaliveTimer = setTimeout(() => {
            this.keepaliveTimer = null
            this.maybeSendKeepalive()
        }, delay)
    }

    /**
     * Send a bare CR when the channel is idle. The interactive shell is not being
     * typed into by a user, so a CR at the prompt is harmless: it is echoed as a
     * newline and produces a fresh prompt, while counting as channel I/O on the
     * server and resetting OpenSSH's ChannelTimeout.
     */
    private maybeSendKeepalive (): void {
        if (this.closed || this.streamClosed || this.phase !== 'ready') { return }
        if (this.pending || this.entering) {
            // A command is using the channel (or the shell is busy). Keep checking
            // so the heartbeat resumes once the command finishes.
            const retry = Math.min(5000, Math.max(1000, Math.floor(this.keepaliveMs / 2)))
            this.keepaliveTimer = setTimeout(() => {
                this.keepaliveTimer = null
                this.maybeSendKeepalive()
            }, retry)
            return
        }
        if (Date.now() - this.lastActivity >= this.keepaliveMs) {
            try {
                this.writeRaw('\r')
                this.log('channel keepalive: sent idle newline')
            } catch (e) {
                this.log('channel keepalive failed: ' + ((e && (e as Error).message) || e))
            }
        }
        this.armKeepalive()
    }

    private failPending (err: Error): void {
        if (this.pending && this.pending.fail) {
            try { this.pending.fail(err) } catch { /* ignore */ }
        }
        this.pending = null
        if (this.entering) {
            const e = this.entering
            this.entering = null
            try { e.reject(err) } catch { /* ignore */ }
        }
    }

    private fatal (err: any): void {
        if (this.closed) { return }
        const message = (err && err.message) || String(err)
        this.log('FATAL ' + message)
        this.closed = true
        this.phase = 'closed'
        this.clearTimers()
        this.emit({ ev: 'fatal', message })
        this.failTargetWaiters(new Error(message))
        this.failPending(new Error(message))
        try { this.client?.end?.() } catch { /* ignore */ }
        try { this.client?.destroy?.() } catch { /* ignore */ }
    }

    private onStreamClose (): void {
        if (this.closed) { return }
        this.log('stream closed')
        this.closed = true
        this.phase = 'closed'
        this.streamClosed = true
        this.clearTimers()
        this.emit({ ev: 'fatal', message: '远端会话已关闭' })
        this.failTargetWaiters(new Error('远端会话已关闭'))
        this.failPending(new Error('远端会话已关闭'))
        try { this.client?.end?.() } catch { /* ignore */ }
    }

    private handleData (chunk: Buffer | string): void {
        if (this.closed) { return }
        this.touchActivity()
        const text = this.decoder.write(chunk as any)
        // While inside a target shell, watch for the wrapper's exit marker. The login
        // shell only gets control back when the target exits, at which point the
        // wrapper prints the marker. Check this before pending so a long operation
        // that was interrupted by the target exiting cannot swallow the marker.
        if (this.targeted && this.targetMarker && this.phase !== 'targeting') {
            this.targetWatch += this.cleanText(text)
            if (this.targetWatch.length > 8192) { this.targetWatch = this.targetWatch.slice(-4096) }
            const em = this.targetWatch.match(new RegExp(this.targetMarker + '_EXIT:(\\d+)'))
            if (em) {
                this.onTargetExit(em[1])
                return
            }
        }
        if (this.pending) {
            try { this.pending.consume(text) } catch (e) { this.log('pending consume error ' + ((e && (e as Error).stack) || e)) }
            return
        }
        if (this.phase === 'boot') {
            this.tail += text
            if (this.tail.length > 131072) { this.tail = this.tail.slice(-65536) }
            if (this.menuLooksReady()) { this.onMenuReady(); return }
            if (this.directLooksReady()) { this.onDirectReady() }
        } else if (this.phase === 'entering') {
            this.tail += text
            if (this.tail.length > 131072) { this.tail = this.tail.slice(-65536) }
            if (this.enteredPrompt()) { void this.onEntered() }
        } else if (this.phase === 'targeting') {
            this.tail += text
            if (this.tail.length > 131072) { this.tail = this.tail.slice(-65536) }
            const w = this.targetWait
            if (w && this.targetMarker) {
                let t = this.cleanText(this.tail)
                // Ignore anything that was already in flight before the wrapper ran (a stale
                // login prompt arriving after we sent the command). The wrapper's own RUN
                // marker is the reliable start-of-command boundary.
                if (!this.targetRunSeen) {
                    const runIdx = t.indexOf(this.targetMarker + '_RUN')
                    if (runIdx >= 0) {
                        this.targetRunSeen = true
                        this.tail = t.slice(runIdx + (this.targetMarker + '_RUN').length)
                        t = this.cleanText(this.tail)
                    }
                }
                if (!this.targetRunSeen) { return }
                const em = t.match(new RegExp(this.targetMarker + '_EXIT:(\\d+)'))
                if (em) {
                    this.targetPrompt = null
                    w.resolve({ kind: 'exit', code: em[1], output: t })
                    return
                }
                if (this.enteredPrompt()) {
                    this.targetPrompt = null
                    w.resolve({ kind: 'prompt', output: t })
                } else if (this.phase === 'targeting') {
                    const prompt = this.detectTargetPrompt(t)
                    if (prompt && (!this.targetPrompt || this.targetPrompt.text !== prompt.text)) {
                        this.targetPrompt = prompt
                        this.log('target prompt: ' + prompt.text)
                        this.emit({ ev: 'target-prompt', prompt: prompt.text, secret: prompt.secret })
                    }
                }
            }
        }
    }

    private parseProbe (out: string, prefix: string): { pid: string, host: string } | null {
        for (const raw of out.split(/\r?\n/)) {
            const line = raw.trim()
            if (!line.startsWith(prefix)) { continue }
            const rest = line.slice(prefix.length)
            const i = rest.indexOf(':')
            const pid = (i >= 0 ? rest.slice(0, i) : rest).trim()
            const host = i >= 0 ? rest.slice(i + 1).trim() : ''
            if (pid) { return { pid, host } }
        }
        return null
    }

    private lastPathBefore (out: string, markerPrefix: string): string {
        const lines = out.split(/\r?\n/)
        const idx = lines.findIndex(l => l.trim().startsWith(markerPrefix))
        const before = idx >= 0 ? lines.slice(0, idx).join('\n') : out
        return lastPathLine(before)
    }

    private entryError (message: string, output: string): string {
        const t = this.cleanText(output)
        const lines = t.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
            .filter(l => !/_RUN\b|_EXIT:\d+/.test(l))
        let tail = lines.slice(-5).join(' | ')
        for (const secret of this.targetSecrets) {
            if (secret) { tail = tail.split(secret).join('******') }
        }
        return tail ? `${message}：${tail.slice(-400)}` : message
    }

    private async captureLoginIdentity (): Promise<void> {
        if (this.loginPid || this.loginHost) { return }
        const tag = RS()
        const out = await this.execText(`echo ${tag}_ID:$$:$(cat /proc/sys/kernel/hostname 2>/dev/null || hostname 2>/dev/null)`, 12000)
        const id = this.parseProbe(out, tag + '_ID:')
        if (!id) { throw new Error('登录机身份探测失败') }
        this.loginPid = id.pid
        this.loginHost = id.host
        this.log(`login identity: pid=${id.pid} host=${id.host || '?'}`)
    }

    private waitForTargetPrompt (timeoutMs: number): Promise<{ kind: 'prompt' | 'exit', code?: string, output: string }> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.targetWait && this.targetWait.timer === timer) {
                    this.targetWait = null
                    reject(new Error('等待目标提示符超时'))
                }
            }, timeoutMs)
            this.targetWait = {
                resolve: (r) => {
                    clearTimeout(timer)
                    if (this.targetWait && this.targetWait.timer === timer) { this.targetWait = null }
                    resolve(r)
                },
                reject: (e) => {
                    clearTimeout(timer)
                    if (this.targetWait && this.targetWait.timer === timer) { this.targetWait = null }
                    reject(e)
                },
                timer,
            }
        })
    }

    private rejectTargetWait (e: Error): void {
        const w = this.targetWait
        if (!w) { return }
        clearTimeout(w.timer)
        this.targetWait = null
        w.reject(e)
    }

    private failTargetWaiters (err: Error): void {
        const t = this.targetWait
        if (t) {
            clearTimeout(t.timer)
            this.targetWait = null
            try { t.reject(err) } catch { /* ignore */ }
        }
        const r = this.returnWait
        if (r) {
            clearTimeout(r.timer)
            this.returnWait = null
            try { r.reject(err) } catch { /* ignore */ }
        }
        this.targetStack = []
        this.targetExitExpected = false
        this.syncTargetState()
    }

    private currentTarget (): TargetFrame | null {
        return this.targetStack.length ? this.targetStack[this.targetStack.length - 1] : null
    }

    /** Re-sync the single-target mirrors used by the UI and the exit-marker watcher. */
    private syncTargetState (): void {
        const top = this.currentTarget()
        this.targeted = !!top
        this.targetMarker = top ? top.marker : null
        this.targetCommand = top ? top.command : null
        this.targetWatch = ''
        this.targetRunSeen = false
        this.targetPrompt = null
    }

    /** Recognize a password/passphrase/host-key question printed by the entry command. */
    private detectTargetPrompt (text: string): { text: string, secret: boolean } | null {
        const lines = text.split('\n').map(l => l.replace(/\r/g, '').trim()).filter(Boolean)
        const last = lines[lines.length - 1] || ''
        if (!last || last.length > 400) { return null }
        if (/(?:password|passphrase)[^\n]{0,160}[:：]\s*$/i.test(last) || /密码[^\n]{0,120}[:：]\s*$/.test(last)) {
            return { text: last, secret: true }
        }
        if (/are you sure you want to continue connecting[^\n]*\?\s*$/i.test(last) ||
            /^please type ['"]?yes['"]?, ['"]?no['"]? or the fingerprint[:：]\s*$/i.test(last) ||
            (/(?:yes\/no|\[y\/n\]|\(y\/n\))/i.test(last) && /[?？]\s*$/.test(last))) {
            return { text: last, secret: false }
        }
        return null
    }

    private onTargetExit (code: string): void {
        if (this.closed) { return }
        const frame = this.currentTarget()
        if (!frame) { return }
        const expected = this.targetExitExpected
        this.targetExitExpected = false
        const depthBefore = this.targetStack.length
        this.targetStack.pop()
        this.targetPrompt = null
        this.caps = null
        // Stop watching the old exit marker before restoring the parent. Otherwise the
        // same marker could be matched again on the next chunk.
        const parent = this.currentTarget()
        this.targeted = !!parent
        this.targetMarker = parent ? parent.marker : null
        this.targetCommand = parent ? parent.command : null
        this.targetWatch = ''
        this.log(`target shell exited with code ${code} (depth ${depthBefore} -> ${this.targetStack.length})`)
        if (this.pending) { this.failPending(new Error('目标容器会话已退出')) }
        const rw = this.returnWait
        void this.restoreParent(code, expected).then(() => {
            if (rw && this.returnWait === rw) {
                clearTimeout(rw.timer)
                this.returnWait = null
                rw.resolve()
            }
        }, (err) => {
            if (rw && this.returnWait === rw) {
                clearTimeout(rw.timer)
                this.returnWait = null
                rw.reject(err as Error)
            } else {
                this.emit({ ev: 'error', message: '已退出目标容器，但恢复上一层失败: ' + errText(err) })
                this.emit({ ev: 'target', targeted: false, expected: false, exitCode: code, depth: this.targetStack.length })
            }
        })
    }

    private async restoreParent (code: string, expected: boolean): Promise<void> {
        this.phase = 'returning'
        this.caps = null
        this.tail = ''
        this.targetWatch = ''
        try {
            await sleep(250)
            const out = await this.execText('pwd', 30000)
            const cwd = lastPathLine(out)
            const parent = this.currentTarget()
            if (parent) { parent.cwd = cwd }
            this.home = cwd
            this.phase = 'ready'
            this.syncTargetState()
            this.emit({
                ev: 'target',
                targeted: this.targeted,
                cwd: this.home,
                command: this.targetCommand || '',
                exitCode: code,
                expected,
                depth: this.targetStack.length,
            })
            this.lastActivity = Date.now()
            this.armKeepalive()
        } catch (e) {
            this.phase = 'ready'
            this.syncTargetState()
            throw e
        }
    }

    private menuLooksReady (): boolean {
        const t = this.cleanText(this.tail)
        if (!/>\s*$/.test(t)) { return false }
        if (/操作命令/.test(t)) { return true }
        return /\[\d+\]\s+\S+@\S+\s+\([^)]+\)/.test(t)
    }

    private enteredPrompt (): boolean {
        const t = this.cleanText(this.tail)
        const lines = t.split('\n').filter(l => l.trim().length)
        const last = lines[lines.length - 1] || ''
        return /[#$]\s*$/.test(last)
    }

    private directLooksReady (): boolean {
        const t = this.cleanText(this.tail)
        if (/操作命令/.test(t) || /\[\d+\]\s+\S+@\S+\s+\([^)]+\)/.test(t)) { return false }
        return this.enteredPrompt()
    }

    private normalizeResource (res: any): string | null {
        if (res == null) { return null }
        const r = String(res).trim()
        if (!r) { return null }
        const byIndex = this.resources.find(x => x.index === r)
        if (byIndex) { return byIndex.index }
        const byExact = this.resources.find(x => x.ip === r || x.name === r || x.name === r.replace(/\.\.\.$/, ''))
        if (byExact) { return byExact.index }
        const byPart = this.resources.find(x => x.name.includes(r) || r.includes(x.name) || x.ip.includes(r))
        return byPart ? byPart.index : null
    }

    private onMenuReady (): void {
        if (this.phase !== 'boot') { return }
        this.clearTimers()
        this.phase = 'wait-select'
        this.resources = parseResources(this.cleanText(this.tail))
        this.tail = ''
        this.log('menu ready, resources: ' + this.resources.map(r => `${r.index}:${r.ip}(${r.name})`).join(' '))
        this.emit({ ev: 'ready', resources: this.resources })
        let idx = this.normalizeResource(this.opts.resource)
        if (!idx && this.resources.length) {
            idx = this.resources[0].index
            this.log(`requested resource "${this.opts.resource || ''}" not found, using ${idx}`)
        }
        if (!idx) {
            this.emit({ ev: 'error', message: '堡垒机菜单中没有可用资源' })
            return
        }
        this.selectResource(idx).catch(err => {
            if (!this.closed) { this.emit({ ev: 'error', message: (err && err.message) || String(err) }) }
        })
    }

    private selectResource (res: string): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            if (this.phase !== 'wait-select') { reject(new Error('当前状态无法选择资源')); return }
            const idx = this.normalizeResource(res)
            if (!idx) { reject(new Error('找不到资源: ' + res)); return }
            this.phase = 'entering'
            this.selectedIndex = idx
            this.tail = ''
            const timer = setTimeout(() => {
                if (this.phase === 'entering') {
                    this.phase = 'wait-select'
                    this.entering = null
                    reject(new Error('选择资源超时（堡垒机未进入目标机）'))
                }
            }, 45000)
            this.entering = {
                resolve: (r: string) => { clearTimeout(timer); resolve(r) },
                reject: (e: Error) => { clearTimeout(timer); reject(e) },
                timer,
            }
            this.log('selecting resource ' + idx)
            setTimeout(() => {
                if (this.phase === 'entering') {
                    try { this.writeRaw(idx) } catch (e) { const en = this.entering; this.entering = null; en?.reject(e as Error) }
                }
            }, 700)
            setTimeout(() => {
                if (this.phase === 'entering') {
                    try { this.writeRaw('\r') } catch (e) { const en = this.entering; this.entering = null; en?.reject(e as Error) }
                }
            }, 1100)
        })
    }

    private async onEntered (): Promise<void> {
        if (this.phase !== 'entering') { return }
        const e = this.entering
        this.entering = null
        this.tail = ''
        this.log('entered target shell')
        this.phase = 'ready'
        try {
            await sleep(500)
            const out = await this.execText('pwd', 30000)
            this.home = lastPathLine(out)
            this.caps = null
            try { await this.captureLoginIdentity() } catch (e) { this.log('login identity: ' + errText(e)) }
            this.emit({ ev: 'selected', cwd: this.home, resources: this.resources, resource: this.selectedIndex })
            e?.resolve(this.home)
            this.lastActivity = Date.now()
            this.armKeepalive()
        } catch (err) {
            this.phase = 'wait-select'
            e?.reject(err as Error)
        }
    }

    private onDirectReady (): void {
        if (this.phase !== 'boot') { return }
        this.clearTimers()
        this.phase = 'ready'
        this.tail = ''
        this.resources = []
        this.selectedIndex = null
        this.log('no bastion menu detected, using direct shell')
        void this.enterDirect()
    }

    private async enterDirect (): Promise<void> {
        this.emit({ ev: 'ready', resources: [] })
        try {
            await sleep(300)
            const out = await this.execText('pwd', 30000)
            this.home = lastPathLine(out)
            this.caps = null
            try { await this.captureLoginIdentity() } catch (e) { this.log('login identity: ' + errText(e)) }
            this.emit({ ev: 'selected', cwd: this.home, resources: [], resource: null, direct: true })
            this.lastActivity = Date.now()
            this.armKeepalive()
        } catch (err) {
            if (!this.closed) { this.emit({ ev: 'error', message: (err && (err as Error).message) || String(err) }) }
        }
    }

    private writeRaw (data: string): void {
        if (!this.stream || this.streamClosed) { throw new Error('远端会话已关闭') }
        try {
            this.stream.write(data)
            this.touchActivity()
        } catch (e) { throw new Error('写入远端失败: ' + ((e && (e as Error).message) || e)) }
    }

    private writeP (data: string): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            if (!this.stream || this.streamClosed) { reject(new Error('远端会话已关闭')); return }
            let settled = false
            const onClose = (): void => { if (!settled) { settled = true; reject(new Error('远端会话已关闭')) } }
            this.stream.once('close', onClose)
            try {
                this.stream.write(data, (err: any) => {
                    if (settled) { return }
                    settled = true
                    this.stream.removeListener('close', onClose)
                    if (err) { reject(err) } else { resolve() }
                })
                this.touchActivity()
            } catch (e) {
                if (!settled) { settled = true; this.stream.removeListener('close', onClose); reject(e) }
            }
        })
    }

    private execText (cmd: string, timeoutMs = 60000): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            if (this.streamClosed) { reject(new Error('远端会话已关闭')); return }
            const M = RS()
            const B = M + '_B'
            const E = M + '_E'
            let buf = ''
            let done = false
            const timer = setTimeout(() => {
                if (done) { return }
                done = true
                this.pending = null
                reject(new Error('命令执行超时'))
            }, timeoutMs)
            this.pending = {
                consume: (text: string) => {
                    if (done) { return }
                    buf += text
                    const bi = buf.indexOf(B)
                    if (bi < 0) {
                        if (buf.length > B.length + 4096) { buf = buf.slice(-(B.length + 64)) }
                        return
                    }
                    const ei = buf.indexOf(E, bi + B.length)
                    if (ei < 0) { return }
                    done = true
                    clearTimeout(timer)
                    this.pending = null
                    let out = buf.slice(bi + B.length, ei)
                    out = out.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
                    resolve(out)
                },
                fail: (err: Error) => {
                    if (done) { return }
                    done = true
                    clearTimeout(timer)
                    this.pending = null
                    reject(err)
                },
            }
            try {
                this.writeRaw(`M=${M}; echo \${M}_B; ${cmd}; echo \${M}_E\r`)
            } catch (e) {
                done = true
                clearTimeout(timer)
                this.pending = null
                reject(e)
            }
        })
    }

    private hashFile (file: string): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            const h = crypto.createHash('sha256')
            let done = false
            fs.createReadStream(file)
                .on('data', c => h.update(c))
                .on('error', (e) => { if (!done) { done = true; reject(e) } })
                .on('end', () => { if (!done) { done = true; resolve(h.digest('hex')) } })
        })
    }

    private async remoteSize (remotePath: string): Promise<number> {
        const q = shq(remotePath)
        const caps = await this.ensureCaps()
        const out = await this.execText(caps.stat ? `stat -c %s -- ${q} 2>&1` : `wc -c < ${q} 2>&1`, 30000)
        const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        const sizeLine = lines.find(l => /^\d+$/.test(l))
        if (sizeLine === undefined) { throw new Error('远端文件不可读或不存在: ' + remotePath + (lines.length ? '\n' + lines.slice(0, 3).join('\n') : '')) }
        return Number(sizeLine)
    }

    private async remoteMeta (remotePath: string): Promise<{ sha256: string, size: number }> {
        const q = shq(remotePath)
        const caps = await this.ensureCaps()
        const sizeCmd = caps.stat ? `stat -c %s -- ${q} 2>&1` : `wc -c < ${q} 2>&1`
        const out = await this.execText(`${sizeCmd}; sha256sum -- ${q} 2>&1`, 60000)
        const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        const shaLine = lines.find(l => /^[0-9a-f]{64}\b/i.test(l))
        if (!shaLine) { throw new Error('远端文件不可读或不存在: ' + remotePath + (lines.length ? '\n' + lines.slice(0, 3).join('\n') : '')) }
        const sizeLine = lines.find(l => /^\d+$/.test(l))
        return { sha256: shaLine.slice(0, 64).toLowerCase(), size: Number(sizeLine || 0) }
    }
}

function errText (e: any): string {
    return (e && e.message) || String(e)
}

/** Convert the first column of `ls -l` (e.g. drwxr-xr-x) into numeric permission bits. */
function modeFromLs (perm: string): number {
    let mode = 0
    for (let i = 0; i < 9; i++) {
        const ch = perm[i + 1] || '-'
        if (ch === 'r' || ch === 'w' || ch === 'x' || ch === 's' || ch === 't') {
            mode |= 1 << (8 - i)
        }
    }
    if (perm[3] === 's' || perm[3] === 'S') { mode |= 0o4000 }
    if (perm[6] === 's' || perm[6] === 'S') { mode |= 0o2000 }
    if (perm[9] === 't' || perm[9] === 'T') { mode |= 0o1000 }
    return mode
}

function lastPathLine (out: string): string {
    const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    let home = lines[lines.length - 1] || '/'
    if (!home.startsWith('/')) { home = '/' }
    return home
}

function sortEntries (entries: RemoteEntry[]): void {
    const rank = (t: string): number => t === 'd' ? 0 : 1
    entries.sort((a, b) => {
        if (rank(a.type) !== rank(b.type)) { return rank(a.type) - rank(b.type) }
        return a.name.localeCompare(b.name)
    })
}

function uniqueLocalPath (dir: string, name: string): string {
    const ext = path.extname(name)
    const base = ext ? name.slice(0, -ext.length) : name
    let cand = path.join(dir, name)
    for (let i = 1; fs.existsSync(cand) || fs.existsSync(cand + '.part'); i++) {
        cand = path.join(dir, `${base} (${i})${ext}`)
    }
    return cand
}
