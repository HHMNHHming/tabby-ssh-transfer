#!/usr/bin/env node
/* Channel keepalive test for src/engine.ts.
 *
 * Starts a minimal plain-SSH mock server that closes the session when the shell
 * channel has been idle for more than IDLE_TIMEOUT_MS. Then:
 *   1. runs the engine with channelKeepaliveInterval=0 and expects the channel to be
 *      closed while idle (baseline);
 *   2. runs it with channelKeepaliveInterval=1s and expects the engine's empty-CR
 *      heartbeat to keep the channel alive, so a command issued after the idle
 *      window still succeeds.
 *
 * The timeout mimics OpenSSH `ChannelTimeout session=...`: it is reset by channel
 * data I/O (inbound bytes here) and not by SSH global keepalive requests.
 */
const crypto = require('crypto')
const { Server } = require('ssh2')
const { SshTransferEngine } = require('./build/engine.js')

const PORT = Number(process.env.QFT_KEEPALIVE_PORT || 22989)
const TIMEOUT_MS = Number(process.env.QFT_IDLE_TIMEOUT_MS || 1500)
const IDLE_MS = Number(process.env.QFT_IDLE_MS || 2400)

let heartbeatLines = 0
let idleClosures = 0
let sessions = 0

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
                    sessions++
                    let closed = false
                    let lastInbound = Date.now()
                    let lineBuf = ''
                    const prompt = () => { try { stream.write('mock@keepalive:/mock# ') } catch { /* ignore */ } }
                    prompt()
                    const timer = setInterval(() => {
                        if (closed) { return }
                        if (Date.now() - lastInbound > TIMEOUT_MS) {
                            idleClosures++
                            closed = true
                            clearInterval(timer)
                            if (process.env.QFT_DEBUG) { console.error('[mock] channel idle > ' + TIMEOUT_MS + 'ms, closing session') }
                            try { stream.end() } catch { /* ignore */ }
                            try { client.end() } catch { /* ignore */ }
                        }
                    }, 50)
                    stream.on('close', () => {
                        closed = true
                        clearInterval(timer)
                    })
                    stream.on('data', (chunk) => {
                        lastInbound = Date.now()
                        lineBuf += chunk.toString('utf8').replace(/\r\n?/g, '\n')
                        let nl
                        while ((nl = lineBuf.indexOf('\n')) >= 0) {
                            const ln = lineBuf.slice(0, nl)
                            lineBuf = lineBuf.slice(nl + 1)
                            if (!ln) {
                                // An empty line: either a heartbeat CR or an empty Enter.
                                heartbeatLines++
                                prompt()
                                continue
                            }
                            const m = ln.match(/^M=([A-Za-z0-9]+); echo \$\{M\}_B; ([\s\S]*); echo \$\{M\}_E$/)
                            if (m) {
                                const M = m[1]
                                const inner = m[2]
                                let out = ''
                                if (inner === 'pwd') {
                                    out = '/mock'
                                } else {
                                    const em = inner.match(/^echo (.+)$/)
                                    if (em) { out = em[1].replace(/^['"]|['"]$/g, '') }
                                }
                                stream.write(`${M}_B\r\n${out}\r\n${M}_E\r\n`)
                                prompt()
                            } else {
                                prompt()
                            }
                        }
                    })
                })
            })
        })
    })
}

function runCase (keepaliveSeconds) {
    return new Promise((resolve, reject) => {
        let done = false
        let selected = false
        let fatal = null
        const logs = []
        let eng
        const finish = (err, info) => {
            if (done) { return }
            done = true
            clearTimeout(overall)
            try { eng.destroy() } catch { /* ignore */ }
            if (err) { reject(err) } else { resolve(info) }
        }
        const overall = setTimeout(() => finish(new Error('keepalive case timed out')), 20000)
        eng = new SshTransferEngine({
            host: '127.0.0.1',
            port: PORT,
            user: 'mock',
            password: 'mockpass',
            resource: '2',
            channelKeepaliveInterval: keepaliveSeconds,
        }, (ev) => {
            if (ev.ev === 'selected' && !selected) {
                selected = true
                setTimeout(async () => {
                    if (done) { return }
                    if (fatal) { finish(new Error('connection closed while idle: ' + fatal)); return }
                    try {
                        const out = await eng.execCommand('echo ALIVE')
                        finish(null, { out, logs, fatal })
                    } catch (e) {
                        finish(e)
                    }
                }, IDLE_MS)
            } else if (ev.ev === 'fatal') {
                fatal = ev.message
                if (process.env.QFT_DEBUG) { console.error('[engine event]', JSON.stringify(ev)) }
            } else if (process.env.QFT_DEBUG) {
                console.error('[engine event]', JSON.stringify(ev))
            }
        }, msg => { logs.push(msg) })
        eng.start()
    })
}

async function main () {
    const server = makeServer()
    await new Promise((res, rej) => { server.once('error', rej); server.listen(PORT, '127.0.0.1', res) })
    console.log(`keepalive mock server on 127.0.0.1:${PORT} (idle timeout ${TIMEOUT_MS}ms, idle test ${IDLE_MS}ms)`)
    try {
        // 1. Baseline: no heartbeat -> the idle channel must be closed.
        const baseBefore = { heartbeats: heartbeatLines, idleClosures }
        let baseErr = null
        try { await runCase(0) } catch (e) { baseErr = e }
        console.log('baseline (keepalive=0):', baseErr ? 'closed as expected: ' + baseErr.message : 'UNEXPECTEDLY STAYED ALIVE')
        if (!baseErr || !/closed|远端会话已关闭|fatal|已断开/i.test(String(baseErr.message))) {
            throw new Error('baseline did not fail while idle: ' + (baseErr ? baseErr.message : 'no error'))
        }
        if (heartbeatLines - baseBefore.heartbeats !== 0) {
            throw new Error('baseline unexpectedly sent heartbeat lines')
        }

        // 2. Heartbeat: 1s interval < 1.5s timeout -> channel stays alive past the idle window.
        const hbBefore = heartbeatLines
        const info = await runCase(1)
        console.log('heartbeat (keepalive=1): ALIVE output =', JSON.stringify(info.out), 'heartbeat lines =', heartbeatLines - hbBefore)
        if (!info.out.includes('ALIVE')) { throw new Error('command after idle failed: ' + JSON.stringify(info.out)) }
        if (heartbeatLines - hbBefore < 2) { throw new Error('expected at least 2 heartbeat lines, got ' + (heartbeatLines - hbBefore)) }
        if (idleClosures !== 1) { throw new Error('unexpected idle closures: ' + idleClosures) }

        // 3. No heartbeat configured (undefined) defaults to 60s: with the 1.5s idle timeout
        //    it should still die, proving the default path does not send unrequested heartbeats.
        let defaultErr = null
        try { await runCase(undefined) } catch (e) { defaultErr = e }
        console.log('default (60s) against 1.5s timeout:', defaultErr ? 'closed as expected' : 'UNEXPECTEDLY STAYED ALIVE')
        if (!defaultErr) { throw new Error('default 60s keepalive unexpectedly kept a 1.5s timeout alive') }

        console.log('KEEPALIVE OK')
    } finally {
        try { server.close() } catch { /* ignore */ }
    }
}

main().then(() => {
    setTimeout(() => process.exit(0), 100)
}).catch(err => {
    console.error('KEEPALIVE FAILED:', err && err.stack || err)
    setTimeout(() => process.exit(1), 100)
})
