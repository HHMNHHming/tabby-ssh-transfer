#!/usr/bin/env node
/* Direct-mode (plain SSH shell) test for src/engine.ts.
 *
 * Starts a minimal in-process SSH server that mimics a plain Linux shell (no bastion menu /
 * resource list) and implements the exact commands the engine uses for pwd/list/download/upload,
 * then runs test/engine.harness.js against it. This validates the "other SSH hosts" path
 * without needing a second real host. macOS has no sha256sum/base64 -w, so the mock emulates
 * those utilities in JavaScript.
 */
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { spawn } = require('child_process')
const { Server } = require('ssh2')

const PORT = Number(process.env.MOCK_PORT || 22987)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qft-mock-'))
fs.mkdirSync(path.join(root, 'subdir'))
fs.writeFileSync(path.join(root, 'hello.txt'), 'hello from mock ssh server\n')
fs.writeFileSync(path.join(root, 'subdir', 'nested.txt'), 'nested\n')
const clientKeyPath = path.join(root, 'client-key.pem')
{
    const kp = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    fs.writeFileSync(clientKeyPath, kp.privateKey)
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

function listDir (dir) {
    let pwd
    try {
        pwd = fs.realpathSync(dir)
        if (!fs.statSync(pwd).isDirectory()) { throw new Error('not a dir') }
    } catch {
        return null
    }
    const recs = []
    for (const name of fs.readdirSync(pwd)) {
        const st = fs.lstatSync(path.join(pwd, name))
        const type = st.isDirectory() ? 'd' : (st.isSymbolicLink() ? 'l' : 'f')
        recs.push(`${type}\t${st.size}\t${(st.mtimeMs / 1000).toFixed(6)}\t${name}\0`)
    }
    return { pwd, b64: Buffer.from(recs.join(''), 'utf8').toString('base64') }
}

function existsP (p) { try { fs.lstatSync(p); return true } catch { return false } }
function chmodTree (p, mode, recursive) {
    fs.chmodSync(p, mode)
    if (recursive && fs.lstatSync(p).isDirectory()) {
        for (const n of fs.readdirSync(p)) { chmodTree(path.join(p, n), mode, true) }
    }
}
function runExtended (inner) {
    if (inner.startsWith("printf 'QFT_CAPS'")) {
        return 'QFT_CAPS base64=1 hexdump=1 awk=1 tr=1 stat=1 stty=1 ls=1 date=1 cut=1 wc=1 head=1 findprintf=1'
    }
    let m = inner.match(/^if \[ ! -e '([^']*)' \] && \[ ! -L '([^']*)' \]; then echo QFT_ST_MISSING; else stat -c 'QFT_ST %a\|%U\|%G\|%s' -- '([^']*)' 2>&1; if \[ -d '([^']*)' \]; then echo QFT_ST_DIR; else echo QFT_ST_FILE; fi; if \[ -L '([^']*)' \]; then echo QFT_ST_LINK; fi; fi$/)
    if (m) {
        const p = m[1]
        if (!existsP(p)) { return 'QFT_ST_MISSING' }
        const st = fs.lstatSync(p)
        let out = `QFT_ST ${(st.mode & 0o7777).toString(8)}|mock|mock|${st.size}\r\n`
        out += st.isDirectory() ? 'QFT_ST_DIR\r\n' : 'QFT_ST_FILE\r\n'
        if (st.isSymbolicLink()) { out += 'QFT_ST_LINK\r\n' }
        return out
    }
    m = inner.match(/^if \[ -e '([^']*)' \] \|\| \[ -L '([^']*)' \]; then echo QFT_CR_EXISTS; elif \( : > '([^']*)' \) 2>&1; then echo QFT_CR_OK; else echo QFT_CR_FAIL; fi$/)
    if (m) {
        const p = m[1]
        if (existsP(p)) { return 'QFT_CR_EXISTS' }
        try { fs.writeFileSync(p, ''); return 'QFT_CR_OK' } catch { return 'QFT_CR_FAIL' }
    }
    m = inner.match(/^if \[ -e '([^']*)' \] \|\| \[ -L '([^']*)' \]; then echo QFT_CD_EXISTS; elif mkdir -- '([^']*)' 2>&1; then echo QFT_CD_OK; else echo QFT_CD_FAIL; fi$/)
    if (m) {
        const p = m[1]
        if (existsP(p)) { return 'QFT_CD_EXISTS' }
        try { fs.mkdirSync(p); return 'QFT_CD_OK' } catch { return 'QFT_CD_FAIL' }
    }
    m = inner.match(/^rm -rf -- '([^']*)' 2>&1 && echo QFT_RM_OK$/)
    if (m) {
        try { fs.rmSync(m[1], { recursive: true, force: true }); return 'QFT_RM_OK' } catch (e) { return 'rm: ' + e.message }
    }
    m = inner.match(/^if \[ ! -d '([^']*)' \]; then echo (QFT_(?:CP|MV))_NODIR; elif \[ ! -e '([^']*)' \] && \[ ! -L '([^']*)' \]; then echo \2_NOSRC; elif \[ -e '([^']*)' \] \|\| \[ -L '([^']*)' \]; then ([\s\S]*?); else (?:cp -a|mv) -- '([^']*)' '([^']*)' 2>&1 && echo \2_OK \|\| echo \2_FAIL; fi$/)
    if (m) {
        const destDir = m[1]
        const tag = m[2]
        const src = m[3]
        const dest = m[6]
        const overwriteBranch = m[7]
        const op = tag === 'QFT_CP' ? 'copy' : 'move'
        if (!fs.existsSync(destDir) || !fs.statSync(destDir).isDirectory()) { return `${tag}_NODIR` }
        if (!existsP(src)) { return `${tag}_NOSRC` }
        if (existsP(dest)) {
            if (!overwriteBranch || overwriteBranch.includes(`${tag}_EXISTS`)) { return `${tag}_EXISTS` }
            fs.rmSync(dest, { recursive: true, force: true })
        }
        try {
            if (op === 'copy') { fs.cpSync(src, dest, { recursive: true }) } else { fs.renameSync(src, dest) }
            return `${tag}_OK`
        } catch (e) { return `${tag}_FAIL\r\n` + e.message }
    }
    m = inner.match(/^chmod (-R )?-- ([0-7]{3,4}) '([^']*)' 2>&1 && echo QFT_CH_OK$/)
    if (m) {
        try { chmodTree(m[3], parseInt(m[2], 8), !!m[1]); return 'QFT_CH_OK' } catch (e) { return 'chmod: ' + e.message }
    }
    m = inner.match(/^chown (-R )?-- '([^']*)' '([^']*)' 2>&1 && echo QFT_CHOWN_OK$/)
    if (m) { return 'QFT_CHOWN_OK' }
    if (inner === 'id -u') { return '0' }
    if (inner.startsWith("printf 'QFT_U:'")) { return 'QFT_U:root mock \r\nQFT_G:root wheel \r\n' }
    m = inner.match(/^echo (.+)$/)
    if (m) { return m[1].replace(/^['"]|['"]$/g, '') }
    return null
}

function makeServer () {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    return new Server({ hostKeys: [privateKey] }, (client) => {
        client.on('authentication', (ctx) => {
            if ((ctx.method === 'password' && ctx.username === 'mock' && ctx.password === 'mockpass') || (ctx.method === 'publickey' && ctx.username === 'mock')) { ctx.accept() } else { ctx.reject() }
        })
        client.on('ready', () => {
            client.on('session', (accept) => {
                const session = accept()
                session.on('pty', (acceptPty) => { try { acceptPty() } catch { /* ignore */ } })
                session.on('shell', (acceptShell) => {
                    const stream = acceptShell()
                    let cwd = root
                    let lineBuf = ''
                    let upload = null
                    let depth = 0
                    let pendingPassword = null
                    const enterMarkers = []
                    const loginPid = '10001'
                    const loginHost = 'mock-login'
                    const who = () => (depth ? { pid: String(20000 + depth), host: 'mock-target' + depth } : { pid: loginPid, host: loginHost })
                    const prompt = () => {
                        try {
                            const id = who()
                            const p = depth ? `\x1b]0;mock-${depth}\x07root@${id.host}:${cwd.replace(root, '~')}# \x1b]0;tail\x07` : `mock@localhost:${cwd.replace(root, '~')}$ `
                            stream.write(p)
                        } catch { /* ignore */ }
                    }
                    prompt()
                    const run = (line) => {
                        if (process.env.QFT_DEBUG) { console.error('[mock] line:', JSON.stringify(line)) }
                        const tw = line.match(/^M=([A-Za-z0-9]+); echo \$\{M\}_RUN; ([\s\S]*); echo \$\{M\}_EXIT:\$\?$/)
                        if (tw) {
                            if (tw[2].includes('ASKPASS')) {
                                pendingPassword = tw[1]
                                stream.write(`${tw[1]}_RUN\r\n`)
                                stream.write('Password: ')
                                return true
                            }
                            enterMarkers.push(tw[1])
                            depth++
                            stream.write(`${tw[1]}_RUN\r\n`)
                            prompt()
                            return true
                        }
                        if (pendingPassword) {
                            const marker = pendingPassword
                            pendingPassword = null
                            if (line.trim() === 's3cr3t') {
                                enterMarkers.push(marker)
                                depth++
                                prompt()
                            } else {
                                stream.write('BAD\r\n')
                                stream.write(`${marker}_EXIT:7\r\n`)
                                prompt()
                            }
                            return true
                        }
                        if (depth > 0 && line.trim() === 'exit') {
                            const marker = enterMarkers.pop()
                            depth--
                            stream.write(`${marker}_EXIT:0\r\n`)
                            prompt()
                            return true
                        }
                        const m = line.match(/^M=([A-Za-z0-9]+); echo \$\{M\}_B; ([\s\S]*); echo \$\{M\}_E$/)
                        if (m) {
                            const M = m[1]
                            const inner = m[2]
                            if (process.env.QFT_DEBUG) { console.error('[mock] inner:', JSON.stringify(inner)) }
                            let out = ''
                            const im = inner.match(/^echo ([A-Za-z0-9]+)_ID:\$\$:\$\(cat \/proc\/sys\/kernel\/hostname 2>\/dev\/null \|\| hostname 2>\/dev\/null\)$/)
                            const pm = inner.match(/^pwd; echo ([A-Za-z0-9]+)_T:\$\$:\$\(cat \/proc\/sys\/kernel\/hostname 2>\/dev\/null \|\| hostname 2>\/dev\/null\)$/)
                            if (im) {
                                const id = who()
                                out = `${im[1]}_ID:${id.pid}:${id.host}`
                            } else if (pm) {
                                const id = who()
                                out = `${cwd}\n${pm[1]}_T:${id.pid}:${id.host}`
                            } else if (inner === 'pwd') {
                                out = cwd
                            } else {
                                const lm = inner.match(/^\( cd -- '([^']*)' 2>\/dev\/null && printf 'PWD:%s\\n' "\$PWD" && find/)
                                if (lm) {
                                    const l = listDir(lm[1])
                                    if (l) { out = `PWD:${l.pwd}\n${l.b64}` }
                                } else {
                                    const sm = inner.match(/^stat -c %s -- '([^']*)' 2>&1$/)
                                    if (sm) {
                                        try {
                                            out = String(fs.statSync(sm[1]).size)
                                        } catch (e) {
                                            out = `stat: cannot stat '${sm[1]}': No such file or directory`
                                        }
                                    } else {
                                    const mm = inner.match(/^stat -c %s -- '([^']*)' 2>&1; sha256sum -- '([^']*)' 2>&1$/)
                                    if (mm) {
                                        try {
                                            const buf = fs.readFileSync(mm[1])
                                            out = `${buf.length}\n${sha256(buf)}  ${mm[1]}`
                                        } catch (e) {
                                            out = `stat: cannot stat '${mm[1]}': No such file or directory`
                                        }
                                    } else {
                                        const rm = inner.match(/^if \[ ! -e '([^']*)' \] && \[ ! -L '([^']*)' \]; then echo QFT_RN_MISSING; elif \[ -e '([^']*)' \] \|\| \[ -L '([^']*)' \]; then echo QFT_RN_EXISTS; elif mv -- '([^']*)' '([^']*)' 2>&1; then echo QFT_RN_OK; else echo QFT_RN_FAIL; fi$/)
                                        if (rm) {
                                            const oldP = rm[1]
                                            const newP = rm[6]
                                            let oldExists = false
                                            let newExists = false
                                            try { fs.lstatSync(oldP); oldExists = true } catch { /* missing */ }
                                            try { fs.lstatSync(newP); newExists = true } catch { /* missing */ }
                                            if (!oldExists) { out = 'QFT_RN_MISSING' } else if (newExists) { out = 'QFT_RN_EXISTS' } else {
                                                try { fs.renameSync(oldP, newP); out = 'QFT_RN_OK' } catch (e) { out = 'QFT_RN_FAIL\n' + e.message }
                                            }
                                        } else {
                                            const rf = inner.match(/^rm -f -- "([^"]*)"$/)
                                            if (rf) {
                                                try { fs.rmSync(rf[1], { force: true }) } catch { /* ignore */ }
                                            } else {
                                                const ext = runExtended(inner)
                                                if (ext !== null) { out = ext }
                                            }
                                        }
                                    }
                                    }
                                }
                            }
                            stream.write(`${M}_B\r\n${out}\r\n${M}_E\r\n`)
                            prompt()
                            return true
                        }
                        const dm = line.match(/^M=([A-Za-z0-9]+); echo \$\{M\}_BEGIN; gzip -1 -c -- '([^']*)' \| base64 -w0; echo; echo \$\{M\}_END$/)
                        if (dm) {
                            const M = dm[1]
                            let b64 = ''
                            try { b64 = zlib.gzipSync(fs.readFileSync(dm[2]), { level: 1 }).toString('base64') } catch { /* missing file -> empty */ }
                            stream.write(`${M}_BEGIN\r\n${b64}\r\n${M}_END\r\n`)
                            prompt()
                            return true
                        }
                        const sdm = line.match(/^M=([A-Za-z0-9]+); echo \$\{M\}_BEGIN; head -c (\d+) -- '([^']*)' \| gzip -1 -c \| base64 -w0; echo; echo \$\{M\}_END$/)
                        if (sdm) {
                            const M = sdm[1]
                            const n = Number(sdm[2])
                            let b64 = ''
                            try { b64 = zlib.gzipSync(fs.readFileSync(sdm[3]).subarray(0, n), { level: 1 }).toString('base64') } catch { /* missing file -> empty */ }
                            stream.write(`${M}_BEGIN\r\n${b64}\r\n${M}_END\r\n`)
                            prompt()
                            return true
                        }
                        const um = line.match(/^M=([A-Za-z0-9]+); stty -echo; echo \$\{M\}_RDY; stty -icanon -echo; echo \$\{M\}_RAW; head -c (\d+) \| base64 -d > '([^']*)'; stty icanon echo; if mv -f -- '([^']*)' '([^']*)'; then echo \$\{M\}_OK; else echo \$\{M\}_FAIL; fi; sha256sum -- '([^']*)'; echo \$\{M\}_END$/)
                        if (um) {
                            upload = { M: um[1], len: Number(um[2]), tmp: um[3], dest: um[5], buf: '' }
                            stream.write(`${upload.M}_RDY\r\n${upload.M}_RAW\r\n`)
                            return true
                        }
                        return false
                    }
                    stream.on('data', (chunk) => {
                        if (upload) {
                            upload.buf += chunk.toString('utf8')
                            if (upload.buf.length >= upload.len) {
                                const up = upload
                                upload = null
                                const b64 = up.buf.slice(0, up.len)
                                const rest = up.buf.slice(up.len)
                                try {
                                    fs.writeFileSync(up.tmp, Buffer.from(b64, 'base64'))
                                    fs.renameSync(up.tmp, up.dest)
                                    const buf = fs.readFileSync(up.dest)
                                    stream.write(`${up.M}_OK\r\n${sha256(buf)}  ${up.dest}\r\n${up.M}_END\r\n`)
                                } catch {
                                    stream.write(`${up.M}_FAIL\r\n${up.M}_END\r\n`)
                                }
                                prompt()
                                if (rest) {
                                    // Anything after the upload payload would be the next command; feed it back in.
                                    // A real pty maps Enter (\r) to \n; normalize lone \r as well.
                                    lineBuf += rest.replace(/\r\n?/g, '\n')
                                    let nl
                                    while ((nl = lineBuf.indexOf('\n')) >= 0) {
                                        const ln = lineBuf.slice(0, nl).replace(/\r$/, '')
                                        lineBuf = lineBuf.slice(nl + 1)
                                        if (ln) { run(ln) }
                                    }
                                }
                            }
                            return
                        }
                        // The engine's writes end in \r (Enter); a real pty maps that to \n, so normalize.
                        lineBuf += chunk.toString('utf8').replace(/\r\n?/g, '\n')
                        let nl
                        while ((nl = lineBuf.indexOf('\n')) >= 0) {
                            const ln = lineBuf.slice(0, nl).replace(/\r$/, '')
                            lineBuf = lineBuf.slice(nl + 1)
                            if (!ln) { continue }
                            if (!run(ln)) { stream.write(`sh: command not understood\r\n`); prompt() }
                        }
                    })
                })
            })
        })
    })
}

const server = makeServer()
server.listen(PORT, '127.0.0.1', () => {
    console.log(`mock ssh server listening on 127.0.0.1:${PORT}, root=${root}`)
    const finish = (code) => {
        console.log('harness exit code:', code)
        try { server.close() } catch { /* ignore */ }
        try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
        process.exit(code === 0 ? 0 : 1)
    }
    const child = spawn(process.execPath, [path.join(__dirname, 'engine.harness.js'), '--host', '127.0.0.1', '--port', String(PORT), '--user', 'mock', '--resource', '2', '--size', String(1024 * 1024), '--context', '--base', path.join(root, 'ctx'), '--target', 'bash --noprofile --norc', '--target2', 'bash --noprofile --norc'], {
        stdio: 'inherit',
        env: { ...process.env, TABBY_TRANSFER_PASSWORD: 'mockpass' },
    })
    child.on('exit', (code) => {
        if (code !== 0) { finish(code); return }
        console.log('--- password auth harness passed; running private key auth harness ---')
        const second = spawn(process.execPath, [path.join(__dirname, 'engine.harness.js'), '--host', '127.0.0.1', '--port', String(PORT), '--user', 'mock', '--resource', '2', '--size', String(65536), '--key', clientKeyPath, '--auth', 'publicKey'], {
            stdio: 'inherit',
            env: { ...process.env, TABBY_TRANSFER_PASSWORD: '' },
        })
        second.on('exit', (code2) => {
            if (code2 !== 0) { finish(code2); return }
            console.log('--- private key auth harness passed; running password-prompt target harness ---')
            const third = spawn(process.execPath, [path.join(__dirname, 'engine.harness.js'), '--host', '127.0.0.1', '--port', String(PORT), '--user', 'mock', '--resource', '2', '--size', String(65536), '--target', 'ASKPASS', '--target-password', 's3cr3t'], {
                stdio: 'inherit',
                env: { ...process.env, TABBY_TRANSFER_PASSWORD: 'mockpass' },
            })
            third.on('exit', (code3) => { finish(code3) })
        })
    })
})
