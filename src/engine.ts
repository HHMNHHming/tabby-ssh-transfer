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
    password: string
    resource?: string | null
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
}

export interface UploadResult {
    localPath: string
    remotePath: string
    bytes: number
    sha256: string
    remoteSha: string | null
    seconds: number
}

type Phase = 'starting' | 'boot' | 'wait-select' | 'entering' | 'ready' | 'closed'

function shq (s: any): string {
    return "'" + String(s).replace(/'/g, "'\\''") + "'"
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
    private bootTimer: any = null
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
    }

    // ------------------------------------------------------------------ public API

    start (): void {
        if (this.started || this.closed) { return }
        this.started = true
        if (!this.opts.password) { this.fatal(new Error('缺少密码')); return }
        this.phase = 'boot'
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
            finish(Array.isArray(prompts) ? prompts.map(() => this.opts.password) : [this.opts.password])
        })
        this.log(`connecting ${this.opts.host}:${this.opts.port} as ${this.opts.user || ''}`)
        client.connect({
            host: this.opts.host,
            port: Number(this.opts.port) || 22,
            username: this.opts.user || undefined,
            password: this.opts.password,
            tryKeyboard: true,
            readyTimeout: 20000,
            keepaliveInterval: 15000,
            keepaliveCountMax: 3,
        })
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

    async list (p: string): Promise<{ path: string, entries: RemoteEntry[] }> {
        const dir = p || '.'
        const out = await this.execText(
            `( cd -- ${shq(dir)} 2>/dev/null && printf 'PWD:%s\\n' "$PWD" && find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0' 2>/dev/null | base64 -w0 )`,
            60000,
        )
        if (!out.startsWith('PWD:')) { throw new Error('无法打开目录: ' + dir) }
        const nl = out.indexOf('\n')
        const pwd = out.slice(4, nl < 0 ? out.length : nl).replace(/\r/g, '').trim()
        const b64 = (nl < 0 ? '' : out.slice(nl + 1)).replace(/[^A-Za-z0-9+/=]/g, '')
        const buf = Buffer.from(b64, 'base64')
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

    async download (remotePath: string, localDir: string, localName?: string): Promise<DownloadResult> {
        const meta = await this.remoteMeta(remotePath)
        if (!localDir) { throw new Error('缺少 localDir') }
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
                reject(err)
            }
            fileStream.on('error', fail)
            gunzip.on('error', fail)

            const feed = (text: string): void => {
                const b64 = carry + text.replace(/[^A-Za-z0-9+/=]/g, '')
                const n = b64.length - (b64.length % 4)
                if (n <= 0) { carry = b64; return }
                const chunk = b64.slice(0, n)
                carry = b64.slice(n)
                const dec = Buffer.from(chunk, 'base64')
                decodedBytes += dec.length
                const ok = gunzip.write(dec)
                if (!ok) {
                    try { this.stream.pause() } catch { /* ignore */ }
                    gunzip.once('drain', () => { try { this.stream.resume() } catch { /* ignore */ } })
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
                        const dec = Buffer.from(carry, 'base64')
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
                    if (sha.toLowerCase() !== meta.sha256) { cleanup(); reject(new Error(`sha256 校验失败: 本地 ${sha} != 远端 ${meta.sha256}`)); return }
                    if (localSize !== meta.size) { cleanup(); reject(new Error(`文件大小不一致: 本地 ${localSize} != 远端 ${meta.size}`)); return }
                    try { fs.renameSync(tmp, dest) } catch (e) { cleanup(); reject(e); return }
                    this.emit({ ev: 'progress', phase: 'download', bytes: localSize, total: meta.size })
                    resolve({ localPath: dest, bytes: localSize, sha256: sha, seconds: (Date.now() - t0) / 1000 })
                })
                gunzip.end()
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
                this.writeRaw(`M=${M}; echo \${M}_BEGIN; gzip -1 -c -- ${shq(remotePath)} | base64 -w0; echo; echo \${M}_END\r`)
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
                const ok = body.includes(OK)
                const shaMatch = body.match(/[0-9a-f]{64}/i)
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

    // ------------------------------------------------------------------ internals

    private cleanText (t: string): string {
        return t.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '')
    }

    private clearTimers (): void {
        if (this.bootTimer) { clearTimeout(this.bootTimer); this.bootTimer = null }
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
        this.failPending(new Error('远端会话已关闭'))
        try { this.client?.end?.() } catch { /* ignore */ }
    }

    private handleData (chunk: Buffer | string): void {
        if (this.closed) { return }
        const text = this.decoder.write(chunk as any)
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
            this.emit({ ev: 'selected', cwd: this.home, resources: this.resources, resource: this.selectedIndex })
            e?.resolve(this.home)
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
            this.emit({ ev: 'selected', cwd: this.home, resources: [], resource: null, direct: true })
        } catch (err) {
            if (!this.closed) { this.emit({ ev: 'error', message: (err && (err as Error).message) || String(err) }) }
        }
    }

    private writeRaw (data: string): void {
        if (!this.stream || this.streamClosed) { throw new Error('远端会话已关闭') }
        try { this.stream.write(data) } catch (e) { throw new Error('写入远端失败: ' + ((e && (e as Error).message) || e)) }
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

    private async remoteMeta (remotePath: string): Promise<{ sha256: string, size: number }> {
        const q = shq(remotePath)
        const out = await this.execText(`stat -c %s -- ${q} 2>&1; sha256sum -- ${q} 2>&1`, 60000)
        const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        const shaLine = lines.find(l => /^[0-9a-f]{64}\b/i.test(l))
        if (!shaLine) { throw new Error('远端文件不可读或不存在: ' + remotePath + (lines.length ? '\n' + lines.slice(0, 3).join('\n') : '')) }
        const sizeLine = lines.find(l => /^\d+$/.test(l))
        return { sha256: shaLine.slice(0, 64).toLowerCase(), size: Number(sizeLine || 0) }
    }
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
