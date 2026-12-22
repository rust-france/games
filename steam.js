'use strict';
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const SUCCESS = "Success! App '258550' fully installed.";
const CURRENT = "Success! App '258550' already up to date.";
const LOG = 'Steam/logs/content_log.txt';
const MAX_LOG = 4 * 1024 * 1024;
const READ_REGULAR = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function safeReason(e) {
    if (typeof e.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(e.code)) return e.code;
    if (/^[a-z][a-z0-9-]{1,70}$/.test(e.message)) return e.message;
    return 'controller-internal-error';
}

function readSlice(fd, start, length, reason) {
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
        const n = fs.readSync(fd, bytes, offset, length - offset, start + offset);
        if (!n) throw Error(reason);
        offset += n;
    }
    return bytes;
}

function parseManifest(text, expectedBranch) {
    // Reject malformed or duplicate keys rather than matching a nested/stale field.
    const tokens = text.match(/"[^"\r\n]*"|[{}]|\S+/g) || [];
    const stack = [];
    let root;
    for (let i = 0; i < tokens.length;) {
        const key = tokens[i++];
        if (key === '}' && stack.length) { stack.pop(); continue; }
        if (!/^"[^"]+"$/.test(key)) throw Error('manifest-key');
        const name = key.slice(1, -1), value = tokens[i++];
        if (!stack.length && (root || name !== 'AppState' || value !== '{')) throw Error('manifest-root');
        const obj = stack[stack.length - 1];
        if (obj && Object.hasOwnProperty.call(obj, name)) throw Error('manifest-duplicate-key');
        if (value === '{') {
            const child = Object.create(null);
            if (obj) obj[name] = child;
            else root = child;
            stack.push(child);
        } else {
            if (!/^"[^"]*"$/.test(value || '')) throw Error('manifest-value');
            obj[name] = value.slice(1, -1);
        }
    }
    if (!root || stack.length || root.appid !== '258550' || root.StateFlags !== '4' ||
        root.UpdateResult !== '0' || !/^[1-9]\d*$/.test(root.buildid) ||
        (root.TargetBuildID !== undefined && root.TargetBuildID !== root.buildid)) throw Error('manifest-state');
    for (const [expected, actual] of [['BytesToDownload','BytesDownloaded'], ['BytesToStage','BytesStaged']]) {
        if (root[expected] === undefined && root[actual] === undefined) continue;
        if (!/^\d+$/.test(root[expected]) || root[expected] !== root[actual]) throw Error('manifest-incomplete');
    }
    if (expectedBranch) {
        // Older public manifests may omit BetaKey. Never infer a beta from its absence.
        let declared = false;
        for (const section of [root.UserConfig, root.MountedConfig]) {
            if (section === undefined) continue;
            if (typeof section !== 'object') throw Error('manifest-branch');
            let seen = false;
            for (const [key, branch] of Object.entries(section)) {
                if (key.toLowerCase() !== 'betakey') continue;
                if (seen || typeof branch !== 'string' || (branch || 'public') !== expectedBranch)
                    throw Error('manifest-branch');
                declared = seen = true;
            }
        }
        if (!declared && expectedBranch !== 'public') throw Error('manifest-branch');
    }
    return root.buildid;
}

function checkBinary(file, native) {
    const fd = fs.openSync(file, READ_REGULAR);
    try {
        const stat = fs.fstatSync(fd);
        const bytes = Buffer.alloc(64);
        if (!stat.isFile() || stat.size < 64 || fs.readSync(fd,bytes,0,64,0) !== 64) throw Error('game-file-truncated');
        if (native) {
            const offset = bytes.readBigUInt64LE(32);
            const count = bytes.readUInt16LE(56), size = bytes.readUInt16LE(54);
            if (!bytes.subarray(0,7).equals(Buffer.from([127,69,76,70,2,1,1])) ||
                ![2,3].includes(bytes.readUInt16LE(16)) || bytes.readUInt16LE(18) !== 62 ||
                !count || size !== 56 || offset < 64n || offset + BigInt(count*size) > BigInt(stat.size))
                throw Error('game-elf-amd64');
            fs.accessSync(file, fs.constants.X_OK);
        } else {
            const offset = bytes.readUInt32LE(60);
            if (bytes.toString('ascii',0,2) !== 'MZ' || offset < 64 || offset + 24 > stat.size ||
                fs.readSync(fd,bytes,0,24,offset) !== 24 || bytes.readUInt32LE(0) !== 0x4550 ||
                !bytes.readUInt16LE(6) || !bytes.readUInt16LE(20) || offset + 24 + bytes.readUInt16LE(20) > stat.size)
                throw Error('game-assembly-pe');
        }
    } finally { fs.closeSync(fd); }
}

function installation(root, expectedBranch) {
    const acf = path.join(root, 'steamapps/appmanifest_258550.acf');
    let build;
    const fd = fs.openSync(acf, READ_REGULAR);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 1024*1024) throw Error('manifest-file');
        build = parseManifest(readSlice(fd,0,stat.size,'manifest-short-read').toString('utf8'), expectedBranch);
        if (fs.fstatSync(fd).size !== stat.size) throw Error('manifest-changed');
    } finally { fs.closeSync(fd); }
    for (const name of ['RustDedicated','RustDedicated_Data/Managed/Assembly-CSharp.dll']) {
        checkBinary(path.join(root,name), name === 'RustDedicated');
    }
    return build;
}

function assess(code, output, content) {
    const plainOutput = output.replace(/\x1b\[[0-9;]*m/g, '');
    const both = plainOutput + '\n' + content;
    const state = /(?:state is|state)\s+(0x[\da-f]+)/i.exec(plainOutput);
    const reason = state ? 'steam-state-' + state[1].toLowerCase() : 'steam-content-mismatch';
    for (const [pattern, name] of [[/no space left|not enough disk space/i,'disk-full'],
        [/permission denied|access denied/i,'access-denied'], [/disk write failure/i,'disk-write']]) {
        if (pattern.test(both)) return {retry:false, reason:name};
    }
    // A timed-out process is eligible only once the launcher has confirmed exit.
    if (code === 124) return {retry:true, reason:'steam-timeout'};
    if (/0x486\b|corrupt game files|read failed|missing game files/i.test(both))
        return {retry:true, reason};
    const failed = code !== 0 || /error!|failed updating depot|update canceled|result (?!No Error)[^,\n]+, state/i.test(both);
    // Limit retries to explicit connection failures in this attempt. A recovered
    // CDN warning on its own must not invalidate an otherwise verified update.
    const unavailable = /\b(?:no connection|connection (?:timed out|reset|failed)|network (?:unreachable|failure)|download (?:timeout|timed out)|timed out|timeout)\b/i;
    if (/\bFAILED\s*\((?:No Connection|Timeout|Timed Out)\)/i.test(plainOutput) ||
        (failed && unavailable.test(both))) return {retry:true, reason:'steam-network'};
    if (failed) return {retry:false, reason:state ? reason : 'steam-command-failed'};
    // SteamCMD sometimes emits a progress prefix on the previous line separated by CR.
    const lines = plainOutput.split(/[\r\n]/).map(s => s.trim());
    const verdicts = [SUCCESS, CURRENT].filter(s => lines.includes(s));
    if (verdicts.length !== 1) return {retry:false, reason:'steam-verdict-ambiguous'};
    // Only the fresh content_log slice can corroborate this update. Do not
    // select a target build, an unrelated depot, or a stale previous attempt.
    // A current installation can legitimately produce no "finished" record.
    let finishedBuild;
    const finished = /^[ \t]*(?:\[[^\]\r\n]{1,64}\][ \t]+)?AppID[ \t]+258550[ \t]+finished update\b[^\r\n(]{0,160}\(BuildID[ \t]+([^)\r\n]{0,32})\)/gim;
    for (const [,id] of content.matchAll(finished)) {
        if (!/^[1-9]\d{0,19}$/.test(id) || (finishedBuild && finishedBuild !== id))
            return {retry:false, reason:'steam-build-ambiguous'};
        finishedBuild = id;
    }
    return {success:verdicts[0], retry:false, reason:'ok', finishedBuild};
}

async function update(strategy, attempt, verify, emit, log) {
    if (!['initial','conditional'].includes(strategy)) throw Error('steam-strategy-required');
    for (let n = 1; n <= 2; n++) {
        const validate = strategy === 'initial' || n === 2;
        const start = Date.now();
        let result, build;
        try {
            result = await attempt(validate);
            if (result.success) {
                build = verify();
                if (result.finishedBuild !== undefined && result.finishedBuild !== build)
                    throw Error('steam-build-mismatch');
            }
        } catch (e) {
            log({attempt:n, validate, reason:safeReason(e), code:result?.code, build,
                finishedBuild:result?.finishedBuild,
                details:result?.details, elapsed_ms:Date.now()-start});
            throw e;
        }
        log({attempt:n, validate, build, reason:result.reason, code:result.code,
            retry:!result.success && result.retry===true && n<2,
            details:result.details, elapsed_ms:Date.now()-start});
        if (result.success) {
            emit(result.success);
            return build;
        }
        if (!result.retry || n === 2) throw Error(result.reason);
    }
}

function boundary(fd, end) {
    const length = Math.min(end, 128);
    return readSlice(fd,end-length,length,'steam-log-short-read');
}

function openLog(file) {
    try { return fs.openSync(file, READ_REGULAR); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function snapshot(file) {
    const fd = openLog(file);
    if (fd === null) return null;
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw Error('steam-log-type');
        return {size:stat.size, ino:stat.ino, dev:stat.dev, tail:boundary(fd,stat.size)};
    } finally { fs.closeSync(fd); }
}

function freshContent(file, before) {
    const fd = openLog(file);
    if (fd === null) {
        if (before) throw Error('steam-log-rotated');
        return '';
    }
    try {
        const after = fs.fstatSync(fd);
        if (!after.isFile()) throw Error('steam-log-type');
        if (before && (before.ino !== after.ino || before.dev !== after.dev || before.size > after.size ||
            !before.tail.equals(boundary(fd,before.size)))) throw Error('steam-log-rotated');
        const start = before ? before.size : 0, length = after.size - start;
        if (length > MAX_LOG) throw Error('steam-log-limit');
        return readSlice(fd,start,length,'steam-log-short-read').toString('utf8');
    } finally { fs.closeSync(fd); }
}

async function runSteam(root, validate, env) {
    const args = ['+force_install_dir', root, '+login','anonymous','+app_update','258550'];
    if (env.SRCDS_BETAID) args.push('-beta', env.SRCDS_BETAID);
    if (env.SRCDS_BETAPASS) args.push('-betapassword', env.SRCDS_BETAPASS);
    if (validate) args.push('validate');
    args.push('+quit');
    const file = path.join(root, LOG), before = snapshot(file);
    // GNU timeout owns the entire Steam process group. Drain both pipes even on excess
    // output so that a full pipe or a killed timeout cannot orphan a Steam update.
    const {code, output} = await new Promise((resolve, reject) => {
        const child = spawn('timeout', ['--kill-after=3s','420s','./steamcmd/steamcmd.sh', ...args],
            {cwd:root, stdio:['ignore','pipe','pipe']});
        let size = 0;
        const out = [], err = [];
        function collect(chunks, data) {
            size += data.length;
            if (size <= MAX_LOG) chunks.push(data);
        }
        let interrupted = false;
        const stop = () => { interrupted = true; child.kill('SIGTERM'); };
        process.once('SIGTERM', stop);
        process.once('SIGINT', stop);
        child.stdout.on('data', data => collect(out,data));
        child.stderr.on('data', data => collect(err,data));
        child.on('error', () => reject(Error('steam-spawn')));
        child.on('close', (status, signal) => {
            process.removeListener('SIGTERM',stop);
            process.removeListener('SIGINT',stop);
            if (size > MAX_LOG) reject(Error('steam-output-limit'));
            else if (interrupted) reject(Error('steam-interrupted'));
            else if (status===137) reject(Error('steam-timeout'));
            else if (signal || status===143) reject(Error('steam-unexpected-stop'));
            else {
                if (status===124) {
                    // GNU timeout leads its process group. Never overlap updates
                    // if a descendant survived the timeout or cannot be checked.
                    try { process.kill(-child.pid,0); return reject(Error('steam-timeout')); }
                    catch (e) { if (e.code!=='ESRCH') return reject(Error('steam-timeout')); }
                }
                resolve({code:status, output:Buffer.concat(out).toString() + '\n' + Buffer.concat(err).toString()});
            }
        });
    });
    const content = freshContent(file, before);
    const result = assess(code, output, content);
    // Restrict excerpts to diagnostic lines, redact credentials before persisting, never replay these to Wings.
    const secrets = Object.entries(env).filter(([k,v]) => v && /pass|secret|token|key|webhook|auth/i.test(k)).map(([,v]) => v);
    const lines = (output + '\n' + content).split(/[\r\n]/).filter(s =>
        /error!|failed|failure|corrupt|denied|timed out|no space|update canceled|invalid platform/i.test(s) &&
        !/launched with|\+login|\+app_update|command line|password|webhook|authorization/i.test(s));
    const details = lines.slice(-8).map(line => {
        for (const secret of secrets) line = line.split(secret).join('[redacted]');
        return line.replace(/\b[a-z]+:\/\/\S+/gi,'[url]').replace(/[\x00-\x1f\x7f]/g,'').slice(0,320);
    });
    return {...result, code, details};
}
module.exports = {SUCCESS, CURRENT, parseManifest, installation, assess, update, runSteam, snapshot, freshContent, safeReason};
