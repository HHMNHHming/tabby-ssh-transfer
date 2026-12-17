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

function makeServer () {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    return new Server({ hostKeys: [privateKey] }, (client) => {
        client.on('authentication', (ctx) => {
            if (ctx.method === 'password' && ctx.username === 'mock' && ctx.password === 'mockpass') { ctx.accept() } else { ctx.reject() }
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
                    const prompt = () => { try { stream.write('mock@localhost:' + cwd.replace(root, '~') + '$ ') } catch { /* ignore */ } }
                    prompt()
                    const run = (line) => {
                        const m = line.match(/^M=([A-Za-z0-9]+); echo \$\{M\}_B; ([\s\S]*); echo \$\{M\}_E$/)
                        if (m) {
                            const M = m[1]
                            const inner = m[2]
                            let out = ''
                            if (inner === 'pwd') {
                                out = cwd
                            } else {
                                const lm = inner.match(/^\( cd -- '([^']*)' 2>\/dev\/null && printf 'PWD:%s\\n' "\$PWD" && find/)
                                if (lm) {
                                    const l = listDir(lm[1])
                                    if (l) { out = `PWD:${l.pwd}\n${l.b64}` }
                                } else {
                                    const mm = inner.match(/^stat -c %s -- '([^']*)' 2>&1; sha256sum -- '([^']*)' 2>&1$/)
                                    if (mm) {
                                        try {
                                            const buf = fs.readFileSync(mm[1])
                                            out = `${buf.length}\n${sha256(buf)}  ${mm[1]}`
                                        } catch (e) {
                                            out = `stat: cannot stat '${mm[1]}': No such file or directory`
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
    const child = spawn(process.execPath, [path.join(__dirname, 'engine.harness.js'), '--host', '127.0.0.1', '--port', String(PORT), '--user', 'mock', '--resource', '2', '--size', String(1024 * 1024)], {
        stdio: 'inherit',
        env: { ...process.env, TABBY_TRANSFER_PASSWORD: 'mockpass' },
    })
    child.on('exit', (code) => {
        console.log('harness exit code:', code)
        try { server.close() } catch { /* ignore */ }
        try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
        process.exit(code === 0 ? 0 : 1)
    })
})
