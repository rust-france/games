'use strict';
// A single local WebRCON connection. Never send mutable commands or log any response.
const net = require('node:net');
const os = require('node:os');
const {randomInt} = require('node:crypto');
const {performance} = require('node:perf_hooks');

const queries = ['version','oxide.version','oxide.plugins','version'];
const stages = ['rust-version','oxide-version','oxide-plugins','rust-confirm'];

function confirm(i, text, tag, required, detailed) {
    if (i===0 || i===3) {
        const headers = text.split(/[\r\n]/).filter(line => /^\s*Protocol\s*:/i.test(line));
        const match = headers.length===1 && /^\s*Protocol:[ \t]*(\d+(?:\.\d+)*)[ \t]*$/i.exec(headers[0]);
        if (!match) throw Error('rust-version-unconfirmed');
        return match[1];
    }
    const lines = text.split(/[\r\n]/);
    if (i===1) {
        const versions = lines.filter(line => /^\s*Oxide\.Rust\s+Version\s*:/i.test(line));
        if (versions.length !== 1 || versions[0].split(':').slice(1).join(':').trim() !== tag)
            throw Error('oxide-version-unconfirmed');
        const branches = lines.filter(line => /^\s*Oxide\.Rust\s+Branch\s*:/i.test(line));
        if (branches.length!==1 || branches[0].split(':').slice(1).join(':').trim()!=='master')
            throw Error('oxide-branch-unconfirmed');
        return;
    }
    const rows = lines.map(line => line.trim()).filter(Boolean);
    // Oxide.Rust 2.0.8024 uses the localised NoPluginsFound message instead of a table.
    if (rows.length===1 && rows[0]==='No plugins are currently available') {
        if (!Array.isArray(required) || required.length) throw Error('required-plugins-unconfirmed');
        return detailed ? {active:[],total:0} : 0;
    }
    const header = /^Listing (\d{1,5}) plugins?:$/i.exec(rows.shift() || '');
    if (!header || +header[1] !== rows.length) throw Error('plugins-list-incomplete');
    const loaded = new Set(), names = new Set(), files = new Set();
    for (const [index,line] of rows.entries()) {
        if (line.length>8192) throw Error('plugins-list-format');
        const row = /^(\d{1,5})\s+(.+)$/.exec(line);
        if (!row || +row[1]!==index+1) throw Error('plugins-list-incomplete');
        // Inactive entries count towards the declared length but never prove readiness.
        const active = /^"([^"]+)" \(\d+(?:\.\d+){1,3}\) by (.+) - ([^/\\]+\.cs)$/.exec(row[2]);
        const inactive = !active && /^([^"]+?) - (?:Unloaded|Failed to compile: .+)$/.exec(row[2]);
        if (!active && !inactive) throw Error('plugins-list-format');
        const name = (active || inactive)[1];
        if (names.has(name)) throw Error('plugins-list-duplicate');
        names.add(name);
        if (active) {
            loaded.add(name);
            if (detailed) files.add(active[3].slice(0,-3));
        }
    }
    // An explicit [] waives only named requirements. Oxide must still report a complete list.
    if (!Array.isArray(required) || required.some(name => !loaded.has(name)))
        throw Error('required-plugins-unconfirmed');
    // The historical API returns the table size. Only active source stems
    // are useful as witnesses, never the displayed title or an inactive entry.
    return detailed ? {active:[...files],total:rows.length} : rows.length;
}

function verify(version, oxide, plugins, tag, required) {
    [version,oxide,plugins].forEach((value,i) => confirm(i, value, tag, required));
}

// Check monotonic time even if a busy stream delays the JS timer.
function exchange(ws, tag, required, deadline, detailed) {
    const first = randomInt(100, 0x7ffffff0);
    return new Promise((resolve,reject) => {
        let i=0, done=false, pending=false, protocol, count;
        const timer = setTimeout(() => fail('timeout'), Math.ceil(deadline - performance.now()));
        function finish(err) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { ws.terminate(); } catch { err = Error('rcon-cleanup'); }
            if (err) reject(err); else resolve(count);
        }
        function fail(reason) {
            if (!done) finish(Error('rcon-' + reason + '-' + stages[i]));
        }
        function next() {
            if (done || pending) return;
            if (performance.now() >= deadline) return fail('timeout');
            pending=true;
            const index=i;
            try {
                ws.send(JSON.stringify({Identifier:first+i, Message:queries[i], Name:'Rust-France audit'}),
                    err => { if (err && index===i) fail('send'); });
            } catch { fail('send'); }
        }
        ws.once('open', next);
        ws.on('error', () => fail('unavailable'));
        ws.on('close', () => fail('closed'));
        ws.on('message', data => {
            if (done || !pending) return;
            if (performance.now() >= deadline) return fail('timeout');
            let response;
            try { response = JSON.parse(String(data)); } catch { return; }
            if (!response || response.Identifier !== first+i || typeof response.Message !== 'string') return;
            pending=false;
            try {
                const value = confirm(i, response.Message, tag, required, detailed);
                if (i===0) protocol=value;
                if (i===2) count=value;
                if (i===3 && protocol!==value) throw Error('rust-version-unconfirmed');
            } catch (err) { finish(err); return; }
            if (performance.now() >= deadline) return fail('timeout');
            if (++i === queries.length) finish(); else next();
        });
    });
}

function queryRuntime(ws, tag, required, limitMs=20000, detailed=false) {
    return exchange(ws, tag, required, performance.now()+limitMs, detailed);
}

async function probe(tag, required, limitMs=20000, env=process.env, detailed=false) {
    if (typeof tag!=='string' || !/^\d+\.\d+\.\d+$/.test(tag) ||
        !Array.isArray(required) || required.some(s => typeof s!=='string' || !s.trim()) ||
        !Number.isFinite(limitMs) || limitMs<=0 || limitMs>0x7fffffff)
        throw Error('rcon-config');
    const deadline = performance.now() + limitMs;
    const configured = env.RCON_IP || '127.0.0.1';
    const host = ['localhost','0.0.0.0'].includes(configured) ? '127.0.0.1' : configured === '::' ? '::1' : configured;
    let ws;
    try {
        const local = ['127.0.0.1','::1'].includes(host) ||
            Object.values(os.networkInterfaces()).flat().some(item => item && item.address === host);
        if (!local || !net.isIP(host) || host.includes('%') ||
            !/^\d{1,5}$/.test(env.RCON_PORT) || +env.RCON_PORT < 1 || +env.RCON_PORT > 65535 ||
            !env.RCON_PASS || /^\.{1,2}$/.test(env.RCON_PASS)) throw Error('rcon-config');
        const resolved = require.resolve('ws', {paths:['/wrapper','/']});
        if (!/^\/(?:wrapper\/)?node_modules\/ws\//.test(resolved)) throw Error('rcon-config');
        const WebSocket = require(resolved);
        const address = net.isIP(host) === 6 ? '[' + host + ']' : host;
        ws = new WebSocket('ws://' + address + ':' + env.RCON_PORT + '/' + encodeURIComponent(env.RCON_PASS),
            {handshakeTimeout:Math.min(5000, Math.ceil(limitMs)), maxPayload:1024*1024,
             followRedirects:false, perMessageDeflate:false, agent:false});
    } catch { throw Error('rcon-config'); }
    return exchange(ws, tag, required, deadline, detailed);
}

module.exports = {verify, queryRuntime, probe};
