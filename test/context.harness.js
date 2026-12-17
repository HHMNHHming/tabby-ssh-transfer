#!/usr/bin/env node
/* Standalone harness for the context-menu engine operations (create/stat/chmod/chown/copy/move/remove).
 * Usage: TABBY_TRANSFER_PASSWORD=... node test/context.harness.js --host <host> --user <user> [--port 2222] [--resource 2]
 */
const crypto = require('crypto')
const { SshTransferEngine } = require('./build/engine.js')

function arg (name, def) {
    const i = process.argv.indexOf('--' + name)
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def
}
const password = process.env.TABBY_TRANSFER_PASSWORD || ''
const host = arg('host', process.env.TABBY_TRANSFER_HOST || '')
const user = arg('user', process.env.TABBY_TRANSFER_USER || '')
if (!password) { console.error('TABBY_TRANSFER_PASSWORD is required'); process.exit(2) }
if (!host || !user) { console.error('host and user are required'); process.exit(2) }
let readyResolve, selectedResolve
const readyP = new Promise(res => { readyResolve = res })
const selectedP = new Promise(res => { selectedResolve = res })
const eng = new SshTransferEngine({ host, port: Number(arg('port', '2222')), user, password, resource: arg('resource', '2') }, ev => {
    if (ev.ev === 'ready') { readyResolve(ev.resources) }
    if (ev.ev === 'selected') { selectedResolve(ev) }
    if (ev.ev === 'fatal') { console.error('FATAL', ev.message); process.exit(1) }
}, msg => console.error('[engine]', msg))
eng.start()

function assert (cond, msg) { if (!cond) { throw new Error('ASSERT: ' + msg) } }
async function expectFailure (p, want) {
    try { await p } catch (e) {
        if (!String(e && e.message).includes(want)) { throw e }
        console.log('EXPECTED ERROR:', e.message)
        return
    }
    throw new Error('expected failure containing: ' + want)
}
function shq (s) { return "'" + String(s).replace(/'/g, "'\\''") + "'" }

async function main () {
    const ready = await Promise.race([readyP, new Promise((_, rej) => setTimeout(() => rej(new Error('ready timeout')), 60000))])
    console.log('resources:', JSON.stringify(ready))
    const sel = await Promise.race([selectedP, new Promise((_, rej) => setTimeout(() => rej(new Error('selected timeout')), 90000))])
    console.log('SELECTED', JSON.stringify(sel))
    const base = '/tmp/qft-ctx-' + crypto.randomBytes(4).toString('hex')
    const baseName = base.split('/').pop()
    let st = await eng.statPath(base)
    assert(!st.exists, 'base should not exist')
    await eng.createDirectory(base)
    st = await eng.statPath(base)
    console.log('STAT DIR', JSON.stringify(st))
    assert(st.exists && st.isDir && st.mode >= 0, 'dir stat')
    await expectFailure(eng.createDirectory(base), '目标名称已存在')

    const f1 = base + '/a.txt'
    await eng.createFile(f1)
    st = await eng.statPath(f1)
    console.log('STAT FILE', JSON.stringify(st))
    assert(st.exists && !st.isDir && st.size === 0, 'file stat')
    await expectFailure(eng.createFile(f1), '目标名称已存在')
    await eng.chmodPath(f1, '640')
    st = await eng.statPath(f1)
    assert((st.mode & 0o777) === 0o640, 'chmod 640 got ' + st.mode.toString(8))
    await expectFailure(eng.chmodPath(f1, '999'), '无效的权限值')

    const id = await eng.identity()
    console.log('IDENTITY', JSON.stringify(id))
    if (id.isRoot) {
        const ug = await eng.usersGroups()
        console.log('USERS/GROUPS', ug.users.length, ug.groups.length, 'has root user:', ug.users.includes('root'))
        assert(ug.users.length > 0 && ug.groups.length > 0, 'users/groups list')
        await eng.chownPath(f1, 'root', 'root')
        st = await eng.statPath(f1)
        assert(st.owner === 'root' && st.group === 'root', 'chown root:root')
        await expectFailure(eng.chownPath(f1, 'bad/name', ''), '无效的所有者名称')
        console.log('CHOWN OK')
    } else {
        console.log('not root, skipping chown positive test')
    }

    // Write content for copy/move tests
    await eng.execText(`printf 'hello-ctx' > ${shq(f1)}`)

    const sub = base + '/sub'
    await eng.createDirectory(sub)
    const cp1 = await eng.copyPath(f1, sub, false)
    console.log('COPY', JSON.stringify(cp1))
    assert(cp1.destPath === sub + '/a.txt', 'copy dest path')
    let cst = await eng.statPath(cp1.destPath)
    assert(cst.exists && cst.size === 9, 'copied file exists/size ' + cst.size)
    await expectFailure(eng.copyPath(f1, sub, false), '目标名称已存在')
    await eng.copyPath(f1, sub, true)
    console.log('COPY OVERWRITE OK')

    const mv = await eng.movePath(sub + '/a.txt', base, true)
    console.log('MOVE', JSON.stringify(mv))
    assert(mv.destPath === f1, 'move dest path')
    const gone = await eng.statPath(sub + '/a.txt')
    assert(!gone.exists, 'moved source should be gone')

    // Directory copy/move + recursive chmod
    const work = base + '/work'
    const destA = base + '/destA'
    const destB = base + '/destB'
    await eng.createDirectory(work); await eng.createDirectory(destA); await eng.createDirectory(destB)
    await eng.createFile(work + '/inside.txt')
    await eng.execText(`printf 'inside' > ${shq(work + '/inside.txt')}`)
    const cpd = await eng.copyPath(work, destA, false)
    console.log('COPY DIR', JSON.stringify(cpd))
    let dst = await eng.statPath(destA + '/work/inside.txt')
    assert(dst.exists && dst.size === 6, 'copied dir content')
    await eng.chmodPath(destA + '/work', '700', true)
    dst = await eng.statPath(destA + '/work/inside.txt')
    assert((dst.mode & 0o777) === 0o700, 'recursive chmod got ' + dst.mode.toString(8))
    const mvd = await eng.movePath(destA + '/work', destB, false)
    console.log('MOVE DIR', JSON.stringify(mvd))
    dst = await eng.statPath(destB + '/work/inside.txt')
    assert(dst.exists && dst.size === 6, 'moved dir content')
    assert(!(await eng.statPath(destA + '/work')).exists, 'moved dir source gone')

    // Missing stat / copy self
    const miss = await eng.statPath(base + '/nope')
    assert(!miss.exists, 'missing stat')
    await expectFailure(eng.copyPath(base, destA, false), '不能将文件夹复制到其自身或子目录')
    await expectFailure(eng.copyPath(destA + '/work', base + '/not-exist-dir', false), '目标目录不存在')

    await eng.removePath(destB)
    const rmgone = await eng.statPath(destB)
    assert(!rmgone.exists, 'remove dir recursive')

    await eng.removePath(base)
    assert(!(await eng.statPath(base)).exists, 'cleanup base')
    console.log('CONTEXT HARNESS OK base=' + baseName)
}

main().then(() => {
    try { eng.destroy() } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 300)
}).catch(async err => {
    console.error('CONTEXT HARNESS FAILED:', err && err.stack || err)
    try { eng.destroy() } catch { /* ignore */ }
    setTimeout(() => process.exit(1), 300)
})
