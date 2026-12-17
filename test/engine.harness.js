#!/usr/bin/env node
/* Standalone harness for src/engine.ts (in-process SshTransferEngine).
 * Usage: TABBY_TRANSFER_PASSWORD=... node test/engine.harness.js --host <host> --user <user> [--port 2222] [--resource 2]
 *   --host / --user are required (or set TABBY_TRANSFER_HOST / TABBY_TRANSFER_USER).
 * Connects, selects a resource (or direct shell), lists cwd, uploads a random file to /tmp,
 * downloads it back, and verifies sha256. Cleans up test files on exit.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { SshTransferEngine } = require('./build/engine.js')

function arg (name, def) {
    const i = process.argv.indexOf('--' + name)
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def
}
const password = process.env.TABBY_TRANSFER_PASSWORD || ''
const host = arg('host', process.env.TABBY_TRANSFER_HOST || '')
const user = arg('user', process.env.TABBY_TRANSFER_USER || '')
const opts = {
    host,
    port: Number(arg('port', '2222')),
    user,
    password,
    resource: arg('resource', '2'),
}
if (!password) { console.error('TABBY_TRANSFER_PASSWORD is required'); process.exit(2) }
if (!host || !user) {
    console.error('host and user are required: pass --host ... --user ... or set TABBY_TRANSFER_HOST and TABBY_TRANSFER_USER')
    process.exit(2)
}
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qft-harness-'))
const localFile = path.join(testDir, 'qft-upload-' + crypto.randomBytes(4).toString('hex') + '.bin')
const size = Number(arg('size', String(2 * 1024 * 1024)))
fs.writeFileSync(localFile, crypto.randomBytes(size))
const localSha = crypto.createHash('sha256').update(fs.readFileSync(localFile)).digest('hex')
const remoteName = 'qft-harness-' + crypto.randomBytes(4).toString('hex') + '.bin'
const remotePath = '/tmp/' + remoteName

let selectedResolve, selectedReject, readyResolve
const selectedP = new Promise((res, rej) => { selectedResolve = res; selectedReject = rej })
const readyP = new Promise(res => { readyResolve = res })
const timeout = setTimeout(() => selectedReject(new Error('timed out waiting for selected')), 90000)

const eng = new SshTransferEngine(opts, ev => {
    console.log('[event]', JSON.stringify(ev))
    if (ev.ev === 'ready') { readyResolve(ev.resources) }
    if (ev.ev === 'selected') { selectedResolve(ev) }
    if (ev.ev === 'error' && ev.message && !ev.id) { selectedReject(new Error(ev.message)) }
    if (ev.ev === 'fatal') { selectedReject(new Error(ev.message || 'fatal')) }
}, msg => console.error('[engine]', msg))

async function main () {
    eng.start()
    const resources = await readyP
    console.log('resources:', JSON.stringify(resources))
    const sel = await selectedP
    clearTimeout(timeout)
    console.log('SELECTED', JSON.stringify(sel))
    const selDirect = !!sel.direct
    global.__selDirect = selDirect

    let lst = await eng.list(sel.cwd)
    console.log(`LIST ok: ${lst.path} entries=${lst.entries.length} first=${lst.entries.slice(0, 3).map(e => e.name).join(',')}`)

    const upd = await eng.upload(localFile, '/tmp', remoteName)
    console.log('UPLOAD', JSON.stringify(upd))
    if (upd.sha256 !== localSha || (upd.remoteSha && upd.remoteSha !== localSha)) { throw new Error('upload sha mismatch') }

    const dl = await eng.download(remotePath, testDir, 'qft-downloaded.bin')
    console.log('DOWNLOAD', JSON.stringify(dl))
    const downSha = crypto.createHash('sha256').update(fs.readFileSync(dl.localPath)).digest('hex')
    if (downSha !== localSha) { throw new Error('download sha mismatch') }
    if (dl.bytes !== size) { throw new Error(`download size mismatch ${dl.bytes} != ${size}`) }
    console.log('SHA MATCH', localSha)

    try { await eng.execText(`rm -f -- ${JSON.stringify(remotePath)}`) } catch (e) { console.error('remote cleanup failed:', e.message) }
    console.log('HARNESS OK')
}

main().then(() => {
    try { eng.destroy() } catch { /* ignore */ }
    try { fs.rmSync(testDir, { recursive: true, force: true }) } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 300)
}).catch(err => {
    console.error('HARNESS FAILED:', err && err.stack || err)
    try { eng.destroy() } catch { /* ignore */ }
    try { fs.rmSync(testDir, { recursive: true, force: true }) } catch { /* ignore */ }
    setTimeout(() => process.exit(1), 300)
})
