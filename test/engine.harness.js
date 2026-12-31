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
const targetCmd = arg('target', '')
const target2Cmd = arg('target2', '')
const targetPassword = arg('target-password', '')
const host = arg('host', process.env.TABBY_TRANSFER_HOST || '')
const user = arg('user', process.env.TABBY_TRANSFER_USER || '')
const keyPath = arg('key', '')
const auth = arg('auth', '')
const privateKey = keyPath ? fs.readFileSync(keyPath, 'utf8') : ''
const opts = {
    host,
    port: Number(arg('port', '2222')),
    user,
    password,
    resource: arg('resource', '2'),
    privateKey: privateKey || undefined,
    auth: auth || undefined,
    passphrase: process.env.TABBY_TRANSFER_PASSPHRASE || undefined,
}
if (!password && !privateKey) { console.error('TABBY_TRANSFER_PASSWORD or --key is required'); process.exit(2) }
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
    if (ev.ev === 'target-prompt' && targetPassword) {
        console.log('TARGET PROMPT', ev.prompt)
        eng.supplyTargetPassword(targetPassword)
    }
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

    if (targetCmd) {
        console.log('ENTER TARGET', targetCmd)
        const tcwd = await eng.enterTarget(targetCmd)
        console.log('ENTERED TARGET', tcwd)
        const tl = await eng.list(tcwd)
        console.log(`TARGET LIST ok: ${tl.path} entries=${tl.entries.length}`)
        const targetFile = 'qft-target-' + crypto.randomBytes(4).toString('hex') + '.bin'
        const tup = await eng.upload(localFile, '/tmp', targetFile)
        console.log('TARGET UPLOAD', JSON.stringify(tup))
        if (tup.sha256 !== localSha || (tup.remoteSha && tup.remoteSha !== localSha)) { throw new Error('target upload sha mismatch') }
        const tdl = await eng.download('/tmp/' + targetFile, testDir, 'qft-target-download.bin')
        const tsha = crypto.createHash('sha256').update(fs.readFileSync(tdl.localPath)).digest('hex')
        if (tsha !== localSha) { throw new Error('target download sha mismatch') }
        await eng.execText(`rm -f -- ${JSON.stringify('/tmp/' + targetFile)}`)
        if (target2Cmd) {
            console.log('ENTER TARGET 2', target2Cmd)
            const tcwd2 = await eng.enterTarget(target2Cmd)
            console.log('ENTERED TARGET 2', tcwd2)
            const tl2 = await eng.list(tcwd2)
            console.log(`TARGET 2 LIST ok: ${tl2.path} entries=${tl2.entries.length}`)
            await eng.exitTarget()
            console.log('EXITED TARGET 2')
            const lvl1 = await eng.execCommand('echo QFT_LEVEL1_OK')
            if (!String(lvl1).includes('QFT_LEVEL1_OK')) { throw new Error('not back on level 1: ' + lvl1) }
            console.log('LEVEL 1 RESTORED')
        }
        await eng.exitTarget()
        console.log('EXITED TARGET')
        const back = await eng.execCommand('echo QFT_BACK_OK')
        if (!String(back).includes('QFT_BACK_OK')) { throw new Error('not back on login shell: ' + back) }
        console.log('LOGIN SHELL RESTORED')
    }

    const upd = await eng.upload(localFile, '/tmp', remoteName)
    console.log('UPLOAD', JSON.stringify(upd))
    if (upd.sha256 !== localSha || (upd.remoteSha && upd.remoteSha !== localSha)) { throw new Error('upload sha mismatch') }

    // Rename coverage: collision with an existing file must be refused, then a normal rename
    // must move the file and the old path must disappear.
    const collisionName = 'qft-collide-' + crypto.randomBytes(4).toString('hex') + '.bin'
    const collisionPath = '/tmp/' + collisionName
    const collisionLocal = path.join(testDir, 'qft-collide.bin')
    fs.writeFileSync(collisionLocal, crypto.randomBytes(4096))
    const col = await eng.upload(collisionLocal, '/tmp', collisionName)
    console.log('UPLOAD COLLISION TARGET', JSON.stringify(col))

    async function expectFailure (p, want) {
        try {
            await p
        } catch (e) {
            if (!String(e && e.message).includes(want)) { throw e }
            console.log('EXPECTED ERROR:', e.message)
            return
        }
        throw new Error('expected failure containing: ' + want)
    }
    await expectFailure(eng.rename(remotePath, collisionName), '目标名称已存在')
    await expectFailure(eng.rename(remotePath, 'bad/name'), '名称不能包含')

    const renamedName = 'qft-renamed-' + crypto.randomBytes(4).toString('hex') + '.bin'
    const rn = await eng.rename(remotePath, renamedName)
    console.log('RENAME', JSON.stringify(rn))
    if (rn.oldPath !== remotePath || rn.newPath !== '/tmp/' + renamedName) { throw new Error('rename result paths wrong') }
    await expectFailure(eng.rename(remotePath, 'whatever.bin'), '原文件或目录不存在')

    const dl = await eng.download(rn.newPath, testDir, 'qft-downloaded.bin')
    console.log('DOWNLOAD', JSON.stringify(dl))
    const downSha = crypto.createHash('sha256').update(fs.readFileSync(dl.localPath)).digest('hex')
    if (downSha !== localSha) { throw new Error('download sha mismatch') }
    if (dl.bytes !== size) { throw new Error(`download size mismatch ${dl.bytes} != ${size}`) }
    console.log('SHA MATCH', localSha)

    // Snapshot (no-verify) download: reads exactly the current length with head -c and skips
    // SHA-256/size verification. Used for files still being written.
    const sdl = await eng.download(rn.newPath, testDir, 'qft-snapshot.bin', { verify: false })
    console.log('SNAPSHOT DOWNLOAD', JSON.stringify(sdl))
    const snapSha = crypto.createHash('sha256').update(fs.readFileSync(sdl.localPath)).digest('hex')
    if (snapSha !== localSha) { throw new Error('snapshot download sha mismatch') }
    if (sdl.bytes !== size || sdl.verified !== false) { throw new Error(`snapshot download result wrong: ${JSON.stringify(sdl)}`) }
    console.log('SNAPSHOT SHA MATCH', snapSha)

    if (process.argv.includes('--context')) {
        const base = arg('base', '/tmp/qft-dctx-' + crypto.randomBytes(4).toString('hex'))
        await eng.createDirectory(base)
        let cs = await eng.statPath(base)
        console.log('CTX STAT DIR', JSON.stringify(cs))
        if (!cs.exists || !cs.isDir) { throw new Error('ctx stat dir failed') }
        const f = base + '/a.txt'
        await eng.createFile(f)
        await expectFailure(eng.createFile(f), '目标名称已存在')
        await eng.chmodPath(f, '640')
        cs = await eng.statPath(f)
        console.log('CTX STAT FILE', JSON.stringify(cs))
        if (cs.mode !== 0o640) { throw new Error('ctx chmod failed: ' + cs.mode.toString(8)) }
        await expectFailure(eng.chmodPath(f, '999'), '无效的权限值')
        const id = await eng.identity()
        console.log('CTX IDENTITY', JSON.stringify(id))
        const ug = await eng.usersGroups()
        console.log('CTX USERS/GROUPS', JSON.stringify({ users: ug.users.length, groups: ug.groups.length }))
        const d2 = base + '/d2'
        const d3 = base + '/d3'
        await eng.createDirectory(d2)
        await eng.createDirectory(d3)
        await eng.copyPath(f, d2)
        await expectFailure(eng.copyPath(f, d2), '目标名称已存在')
        await eng.copyPath(f, d2, true)
        const moved = await eng.movePath(d2 + '/a.txt', d3)
        console.log('CTX MOVED', JSON.stringify(moved))
        cs = await eng.statPath(d2 + '/a.txt')
        if (cs.exists) { throw new Error('ctx move left source') }
        cs = await eng.statPath(d3 + '/a.txt')
        if (!cs.exists) { throw new Error('ctx move target missing') }
        const ex = await eng.execCommand('echo QFT_EXEC_OK')
        if (!String(ex).includes('QFT_EXEC_OK')) { throw new Error('ctx exec failed: ' + ex) }
        await expectFailure(eng.movePath(base + '/missing.txt', d3), '原路径不存在')
        await expectFailure(eng.copyPath(base + '/nope', base + '/no-such-dir'), '目标目录不存在')
        await eng.removePath(base)
        cs = await eng.statPath(base)
        if (cs.exists) { throw new Error('ctx remove failed') }
        console.log('CTX OK')
    }

    for (const p of [remotePath, rn.newPath, collisionPath]) {
        try { await eng.execText(`rm -f -- ${JSON.stringify(p)}`) } catch (e) { console.error('remote cleanup failed:', e.message) }
    }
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
