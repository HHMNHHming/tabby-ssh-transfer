/**
 * Lightweight update check for the plugin itself.
 *
 * The plugin is distributed through npm (Tabby's plugin marketplace searches npm), so the
 * latest published version is read from the npm registry. No auto-install is attempted:
 * when a newer version exists the settings page links to Tabby's Settings -> Plugins tab,
 * where the user can upgrade through Tabby's own plugin manager.
 *
 * Network checks are deliberately throttled:
 *   - automatic check when opening the settings page: at most once every 6 hours
 *   - manual "check" button: at most once every 10 minutes
 * The last result is cached in localStorage so restarting Tabby does not re-request.
 */
import * as https from 'https'
import pkg from '../package.json'

export const CURRENT_VERSION: string = String((pkg as any).version || '0.0.0')

export interface UpdateInfo {
    current: string
    latest: string
    updateAvailable: boolean
    checkedAt: number
    source: string
}

interface UpdateCache {
    latest: string
    checkedAt: number
    source: string
}

export interface CheckUpdateOptions {
    mode?: 'auto' | 'manual'
    /** Test hook: provide the latest version instead of querying the network. */
    fetcher?: () => Promise<string>
    /** Test hook: do not read/write the localStorage cache. */
    noCache?: boolean
}

const CACHE_KEY = 'tabby-ssh-transfer.update-cache.v1'
const AUTO_INTERVAL_MS = 6 * 60 * 60 * 1000
const MANUAL_INTERVAL_MS = 10 * 60 * 1000
const REQUEST_TIMEOUT_MS = 8000
const MAX_BODY = 512 * 1024

const SOURCES: Array<{ name: string, url: string }> = [
    { name: 'npm', url: 'https://registry.npmjs.org/tabby-ssh-transfer/latest' },
    { name: 'npmmirror', url: 'https://registry.npmmirror.com/tabby-ssh-transfer/latest' },
]

function readCache (): UpdateCache | null {
    try {
        if (typeof localStorage === 'undefined') { return null }
        const raw = localStorage.getItem(CACHE_KEY)
        if (!raw) { return null }
        const obj = JSON.parse(raw)
        if (!obj || typeof obj.latest !== 'string' || typeof obj.checkedAt !== 'number') { return null }
        return { latest: obj.latest, checkedAt: obj.checkedAt, source: String(obj.source || 'cache') }
    } catch {
        return null
    }
}

function writeCache (latest: string, checkedAt: number, source: string): void {
    try {
        if (typeof localStorage === 'undefined') { return }
        localStorage.setItem(CACHE_KEY, JSON.stringify({ latest, checkedAt, source }))
    } catch { /* ignore quota/private-mode errors */ }
}

export function compareVersions (a: string, b: string): number {
    const parse = (v: string): number[] => String(v || '').replace(/^v/i, '').split(/[.+-]/).map(x => {
        const n = parseInt(x, 10)
        return Number.isFinite(n) ? n : 0
    })
    const pa = parse(a)
    const pb = parse(b)
    const n = Math.max(pa.length, pb.length)
    for (let i = 0; i < n; i++) {
        const x = pa[i] || 0
        const y = pb[i] || 0
        if (x > y) { return 1 }
        if (x < y) { return -1 }
    }
    return 0
}

function getJson (url: string, redirects = 3): Promise<any> {
    return new Promise((resolve, reject) => {
        let settled = false
        const done = (err: Error | null, value?: any): void => {
            if (settled) { return }
            settled = true
            if (err) { reject(err) } else { resolve(value) }
        }
        let req: any
        try {
            req = https.get(url, {
                timeout: REQUEST_TIMEOUT_MS,
                headers: {
                    'User-Agent': 'tabby-ssh-transfer/' + CURRENT_VERSION,
                    'Accept': 'application/json',
                },
            }, (res: any) => {
                const status = Number(res.statusCode) || 0
                if (status >= 300 && status < 400 && res.headers?.location && redirects > 0) {
                    const next = new URL(String(res.headers.location), url).toString()
                    res.resume()
                    getJson(next, redirects - 1).then(v => done(null, v), e => done(e as Error))
                    return
                }
                if (status !== 200) {
                    res.resume()
                    done(new Error('HTTP ' + status))
                    return
                }
                let body = ''
                res.setEncoding('utf8')
                res.on('data', (chunk: string) => {
                    body += chunk
                    if (body.length > MAX_BODY) {
                        try { req.destroy() } catch { /* ignore */ }
                        done(new Error('响应内容过大'))
                    }
                })
                res.on('end', () => {
                    try {
                        done(null, JSON.parse(body))
                    } catch (e) {
                        done(new Error('返回内容不是有效 JSON'))
                    }
                })
                res.on('error', (e: any) => done(e instanceof Error ? e : new Error(String(e))))
            })
        } catch (e) {
            done(e instanceof Error ? e : new Error(String(e)))
            return
        }
        req.on('timeout', () => {
            try { req.destroy() } catch { /* ignore */ }
            done(new Error('请求超时'))
        })
        req.on('error', (e: any) => done(e instanceof Error ? e : new Error(String(e))))
    })
}

/** Query the npm registry (with a mirror fallback) for the latest published version. */
export async function fetchLatestVersion (): Promise<{ latest: string, source: string }> {
    let lastErr: Error | null = null
    for (const src of SOURCES) {
        try {
            const data = await getJson(src.url)
            const latest = String(data?.version || '').trim()
            if (!/^\d+\.\d+\.\d+([+-][0-9A-Za-z.-]+)?$/.test(latest)) {
                throw new Error('返回的版本号无效')
            }
            return { latest, source: src.name }
        } catch (e) {
            lastErr = e instanceof Error ? e : new Error(String(e))
        }
    }
    throw lastErr || new Error('无法获取最新版本')
}

function buildInfo (latest: string, checkedAt: number, source: string): UpdateInfo {
    return {
        current: CURRENT_VERSION,
        latest,
        updateAvailable: compareVersions(latest, CURRENT_VERSION) > 0,
        checkedAt,
        source,
    }
}

/**
 * Return the current update state. With the default fetcher, a fresh cached result is used
 * according to the mode (6 h auto / 10 min manual); pass `mode: 'manual'` from the button.
 */
export async function checkForUpdate (opts: CheckUpdateOptions = {}): Promise<UpdateInfo> {
    const mode = opts.mode || 'auto'
    const now = Date.now()
    if (!opts.fetcher && !opts.noCache) {
        const cache = readCache()
        const interval = mode === 'manual' ? MANUAL_INTERVAL_MS : AUTO_INTERVAL_MS
        if (cache && now - cache.checkedAt >= 0 && now - cache.checkedAt < interval) {
            return buildInfo(cache.latest, cache.checkedAt, cache.source)
        }
    }
    let latest: string
    let source = 'network'
    if (opts.fetcher) {
        latest = String(await opts.fetcher()).trim()
        source = 'test'
    } else {
        const r = await fetchLatestVersion()
        latest = r.latest
        source = r.source
    }
    const checkedAt = Date.now()
    if (!opts.fetcher && !opts.noCache) { writeCache(latest, checkedAt, source) }
    return buildInfo(latest, checkedAt, source)
}

/** Last cached result, if any (used to render immediately before a network check). */
export function peekUpdateCache (): UpdateInfo | null {
    const cache = readCache()
    return cache ? buildInfo(cache.latest, cache.checkedAt, cache.source) : null
}
