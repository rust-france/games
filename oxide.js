'use strict';
const network = require('./oxide-network');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');
const MiB = 1024 * 1024;
const prefix = 'RustDedicated_Data/Managed/';
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const isHash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const required = ['Assembly-CSharp.dll','Oxide.Core.dll','Oxide.Rust.dll','Oxide.CSharp.dll'];

function validateReceipt(r) {
    if (!r || !/^\d+\.\d+\.\d+$/.test(r.tag) || !isHash(r.sha256) || !r.files ||
        required.some(name => !Object.prototype.hasOwnProperty.call(r.files, name))) throw Error('oxide-receipt');
    const names = Object.keys(r.files), seen = new Set();
    let total = 0;
    for (const name of names) {
        const f = r.files[name];
        if (!/^(?:x64\/|x86\/)?[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(name) ||
            ['x64','x86'].includes(name) || seen.has(name.toLowerCase()) ||
            !f || !isHash(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 1 || f.size > 64*MiB)
            throw Error('oxide-inventory');
        seen.add(name.toLowerCase());
        total += f.size;
    }
    if (names.length > 256 || total > 256*MiB) throw Error('oxide-size');
}

function fetchArchive(r, zip, log, execute = execFileSync, limit = 2, firstAttempt = 1) {
    const url = 'https://github.com/OxideMod/Oxide.Rust/releases/download/' + r.tag + '/Oxide.Rust-linux.zip';
    for (let attempt = 1; attempt <= limit; attempt++) {
        // ulimit is a hard output bound even with a chunked HTTP response on older curl.
        try {
            let next = url, domain = 'github.com';
            const deadline = Date.now() + 40000;
            for (let hop = 0; hop <= 3; hop++) {
                const seconds = Math.ceil((deadline - Date.now()) / 1000);
                if (seconds < 1) throw Error('oxide-fetch-timeout');
                const reply = network.observe(log.history, {
                    source:'zip',domain,hop,attempt:firstAttempt + attempt - 1
                }, () => execute('/bin/bash', ['-c',
                    'ulimit -f 65536 && exec curl -q --proto =https --fail --silent --show-error --connect-timeout 8 --max-time "$4" --max-filesize 67108864 --write-out "$1" --output "$2" "$3"',
                    'oxide-fetch', network.zipFormat, zip, next, String(seconds)], {encoding:'utf8', stdio:['ignore','pipe','pipe']}));
                const [status, location] = reply.trim().split(/\r?\n/);
                if (status === '200') return;
                if (!['301','302','303','307','308'].includes(status))
                    throw Error('oxide-http-' + (/^\d{3}$/.test(status) ? status : 'unknown'));
                let target;
                try { target = new URL(location); } catch (_) { throw Error('oxide-redirect'); }
                if (target.protocol !== 'https:' || !network.zipHost(target.hostname) || target.username || target.password || target.port)
                    throw Error('oxide-redirect');
                next = target.href;
                domain = target.hostname;
            }
            throw Error('oxide-redirect-limit');
        } catch (e) {
            if (e.signal==='SIGTERM' && e.status===null && log.cancelled?.()) {
                log({phase:'oxide-cancelled',source:'zip'});
                throw Error('prelaunch-interrupted');
            }
            const status = String(e.stdout || '').trim().split(/\r?\n/)[0];
            const reason = /^oxide-[a-z0-9-]+$/.test(e.message) ? e.message :
                'oxide-fetch-' + (Number.isInteger(e.status) ? e.status : 'interrupted') +
                (/^\d{3}$/.test(status) ? '-http-' + status : '');
            log({phase:'oxide-fetch', attempt:firstAttempt + attempt - 1, reason});
            if (attempt === limit || !([6,7,18,28,52,56].includes(e.status) || /^(429|5\d\d)$/.test(status) || reason === 'oxide-fetch-timeout'))
                throw Error(reason);
        }
    }
}

function stageArchive(r, zip, stage) {
    validateReceipt(r);
    if (fs.statSync(zip).size > 64*MiB || digest(fs.readFileSync(zip)) !== r.sha256)
        throw Error('oxide-archive-sha256');
    // Request exactly one literal member. unzip never chooses a destination path.
    for (const [name, file] of Object.entries(r.files)) {
        let data;
        try {
            data = execFileSync('unzip', ['-p', zip, prefix + name],
                {maxBuffer:file.size + 65536, timeout:10000, stdio:['ignore','pipe','pipe']});
        } catch (e) { throw Error('oxide-unzip-' + (e.status || 'failed')); }
        if (data.length !== file.size || digest(data) !== file.sha256) throw Error('oxide-member-sha256');
        const target = path.join(stage, name);
        fs.mkdirSync(path.dirname(target), {recursive:true, mode:0o700});
        fs.writeFileSync(target, data, {flag:'wx', mode:0o600});
    }
}

// Prepare every replacement on its destination filesystem before modifying any live DLL.
function replaceFiles(plan) {
    const pending = new Set();
    try {
        for (const entry of plan) {
            const old = fs.lstatSync(entry.target, {throwIfNoEntry:false});
            if (old && (!old.isFile() || old.nlink !== 1)) throw Error('oxide-destination-type');
            entry.tmp = path.join(path.dirname(entry.target), '.rf-' + crypto.randomBytes(16).toString('hex'));
            const fd = fs.openSync(entry.tmp, 'wx', 0o600);
            pending.add(entry.tmp);
            try {
                const data = fs.readFileSync(entry.source);
                if (data.length !== entry.file.size || digest(data) !== entry.file.sha256)
                    throw Error('oxide-staging-sha256');
                fs.writeFileSync(fd, data);
                fs.fchmodSync(fd, 0o644);
                fs.fsyncSync(fd);
            } finally { fs.closeSync(fd); }
        }
        for (const entry of plan) {
            fs.renameSync(entry.tmp, entry.target);
            pending.delete(entry.tmp);
            const installed = fs.openSync(entry.target, fs.constants.O_NOFOLLOW || fs.constants.O_RDONLY);
            try {
                if (digest(fs.readFileSync(installed)) !== entry.file.sha256) throw Error('oxide-installed-sha256');
            } finally { fs.closeSync(installed); }
        }
    } finally { for (const tmp of pending) fs.unlinkSync(tmp); }
}

// Pin each destination directory by fd. Existing links are never followed while replacing a DLL.
function commitFiles(root, stage, files) {
    const fds = [];
    function openDir(p) {
        const fd = fs.openSync(p, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        fds.push(fd);
        return '/proc/self/fd/' + fd;
    }
    try {
        const managed = openDir(openDir(openDir(root) + '/RustDedicated_Data') + '/Managed');
        const dirs = {'':managed}, plan = [];
        for (const [name, file] of Object.entries(files)) {
            const parent = name.includes('/') ? name.split('/')[0] : '';
            if (!dirs[parent]) {
                const child = managed + '/' + parent;
                try { fs.mkdirSync(child, {mode:0o755}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
                dirs[parent] = openDir(child);
            }
            const target = dirs[parent] + '/' + path.basename(name);
            plan.push({source:path.join(stage, name), target, file});
        }
        replaceFiles(plan);
        for (const fd of fds) fs.fsyncSync(fd);
    } finally { for (const fd of fds.reverse()) fs.closeSync(fd); }
}

function install(root, r, log) {
    validateReceipt(r);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-france-'));
    try {
        const zip = path.join(tmp, 'release.zip'), stage = path.join(tmp, 'stage');
        fetchArchive(r, zip, log);
        stageArchive(r, zip, stage);
        commitFiles(root, stage, r.files);
    } finally { fs.rmSync(tmp, {recursive:true, force:true}); }
}
module.exports = {install, validateReceipt, commitFiles, replaceFiles, stageArchive, fetchArchive};
