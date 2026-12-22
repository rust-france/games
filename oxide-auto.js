'use strict';
const network = require('./oxide-network');
const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');
const os = require('os');
const {randomBytes} = require('node:crypto');
const {setTimeout: delay, setImmediate: yieldOnce} = require('timers/promises');
const archive = require('./oxide-archive');
const oxide = require('./oxide');
const {safeReason} = require('./steam');

const repo = 'https://github.com/OxideMod/Oxide.Rust/releases/';
const assetName = 'Oxide.Rust-linux.zip';
const version = /^2\.0\.([1-9]\d{0,7})$/;
const hash = /^[a-f0-9]{64}$/;
function validPin(pin) {
    return pin && typeof pin.tag==='string' && version.test(pin.tag) &&
        typeof pin.sha256==='string' && hash.test(pin.sha256);
}
function release(doc, floor, previous) {
    if (!doc || doc.draft!==false || doc.prerelease!==false || typeof doc.tag_name!=='string' ||
        !version.test(doc.tag_name) || doc.html_url!==repo+'tag/'+doc.tag_name ||
        !Array.isArray(doc.assets)) throw Error('oxide-release-metadata');
    const assets = doc.assets.filter(a => a && a.name===assetName);
    if (!assets.length) throw Error('oxide-asset-pending');
    const a=assets[0];
    if (assets.length!==1 || a.state!=='uploaded' || !Number.isSafeInteger(a.size) ||
        a.size<1 || a.size>64*1024*1024 || a.browser_download_url!==repo+'download/'+doc.tag_name+'/'+assetName ||
        typeof a.digest!=='string' || !/^sha256:[a-f0-9]{64}$/.test(a.digest))
        throw Error('oxide-asset-metadata');
    const pin = {tag:doc.tag_name,sha256:a.digest.slice(7),size:a.size};
    for (const bound of [floor,previous]) {
        if (bound===undefined) continue;
        if (!validPin(bound)) throw Error('oxide-invalid-pin');
        if (Number(version.exec(pin.tag)[1]) < Number(version.exec(bound.tag)[1]))
            throw Error('oxide-older-release');
        if (bound.tag===pin.tag && bound.sha256!==pin.sha256) throw Error('oxide-republished-tag');
    }
    return pin;
}

function latest(history,log,attempt=1,execute=execFileSync) {
    // Public, unauthenticated API. No redirect, credentials, proxy options from curlrc or shell.
    let response;
    try {
        response = network.observe(history, {source:'api',domain:network.api,hop:0,attempt}, () =>
            execute('curl',['-q','--proto','=https','--silent','--show-error',
            '--max-time','10','--connect-timeout','5','--max-filesize','1048576',
            '--header','Accept: application/vnd.github+json','--header','Cache-Control: no-cache',
            '--write-out',network.apiFormat,'https://api.github.com/repos/OxideMod/Oxide.Rust/releases/latest'],
            {timeout:12000,maxBuffer:1048576+160,stdio:['ignore','pipe','pipe'],encoding:'utf8'}));
    } catch (e) {
        if (e.signal==='SIGTERM' && e.status===null && log?.cancelled?.()) {
            log({phase:'oxide-cancelled',source:'api'});
            throw Error('prelaunch-interrupted');
        }
        throw Error('oxide-api-curl-'+(Number.isInteger(e.status)?e.status:'error'));
    }
    const status = response.slice(-3);
    if (status!=='200') throw Error('oxide-api-http-'+(/^\d{3}$/.test(status)?status:'unknown'));
    history?.record({phase:'oxide-http',source:'api',status:200});
    try { return JSON.parse(response.slice(0,response.lastIndexOf('\n'))); }
    catch (_) { throw Error('oxide-api-json'); }
}

function inspect(root, tmp, pin, log, attempt=1, execute=execFileSync) {
    const zip = path.join(tmp,'release.zip'), stage = path.join(tmp,'stage');
    oxide.fetchArchive(pin,zip,log,execute,1,attempt);
    log.history?.record({phase:'oxide-http',source:'zip',status:200,attempt});
    if (fs.statSync(zip).size!==pin.size) throw Error('oxide-asset-length');
    log({phase:'oxide-downloaded',bytes:pin.size});
    const files = archive.unpack(zip,stage,pin.sha256);
    oxide.validateReceipt({...pin,files});
    log.history?.archive(files);
    log({phase:'oxide-extracted',verified:Object.keys(files).length});
    const mismatch = archive.compareModules(path.join(root,'RustDedicated_Data/Managed'),stage);
    log({phase:'oxide-modules',mismatch});
    if (mismatch.length) throw Error('oxide-module-mismatch');
    return {stage,files};
}

const retryable = /^(?:oxide-(?:module-mismatch|asset-pending|asset-length|older-release|archive-sha256|fetch-timeout)|oxide-api-http-(?:429|5\d\d)|oxide-(?:api-curl|fetch)-(?:6|7|18|28|52|56)(?:-http-\d{3})?|oxide-fetch-22-http-(?:404|429|5\d\d))$/;
// The caller holds the volume lock. Never promote, overwrite or silently
// remove a receipt left by an interrupted transaction, including the legacy filename.
function preflight(root) {
    const dir = path.join(root,'.rust-france');
    const entries = fs.opendirSync(dir);
    try {
        for (let e; (e=entries.readSync());) {
            if (/^last-oxide\.next(?:-[a-f0-9]{32})?$/.test(e.name)) throw Error('oxide-pin-pending');
        }
    } finally { entries.closeSync(); }
    const state = path.join(dir,'last-oxide.json');
    const stat = fs.lstatSync(state,{throwIfNoEntry:false});
    if (!stat) return;
    if (!stat.isFile() || stat.nlink!==1 || stat.size>512) throw Error('oxide-pin-state');
    const fd = fs.openSync(state,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {
        const actual=fs.fstatSync(fd);
        if (!actual.isFile() || actual.nlink!==1 || actual.dev!==stat.dev || actual.ino!==stat.ino ||
            actual.size!==stat.size) throw Error('oxide-pin-state');
        const buf=Buffer.alloc(513);
        if (fs.readSync(fd,buf,0,buf.length,0)!==actual.size) throw Error('oxide-pin-state');
        let previous;
        try { previous=JSON.parse(buf.toString('utf8',0,actual.size)); }
        catch { throw Error('oxide-invalid-pin'); }
        if (!validPin(previous)) throw Error('oxide-invalid-pin');
        return previous;
    } finally { fs.closeSync(fd); }
}

function checkStop(log) {
    if (log.cancelled?.()) throw Error('prelaunch-interrupted');
}

// Drain any request queued during synchronous network or archive I/O.
async function checkpoint(log) {
    if (log.cancelled) {
        await yieldOnce();
        await yieldOnce();
    }
    checkStop(log);
}

async function install(root,build,policy,log,deps={latest,inspect,delay,commit:oxide.commitFiles}) {
    checkStop(log);
    const dir = path.join(root,'.rust-france'), state = path.join(dir,'last-oxide.json');
    const previous = preflight(root);
    const deadline = Date.now()+190000;
    for (let attempt=1; attempt<=3; attempt++) {
        checkStop(log);
        if (attempt>1) log.progress?.retryOxide(attempt);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'rust-france-'));
        let committing = false;
        try {
            const pin = release(deps.latest(log.history,log,attempt),policy.minimum,previous);
            log({phase:'oxide-release',build,attempt,...pin});
            await checkpoint(log);
            const {stage,files} = deps.inspect(root,tmp,pin,log,attempt);
            await checkpoint(log);
            const current=preflight(root);
            if (previous?.tag!==current?.tag || previous?.sha256!==current?.sha256)
                throw Error('oxide-pin-state');
            log({phase:'oxide-installing',build,tag:pin.tag});
            checkStop(log);
            // Once publication starts, never turn a failed write into a clean stop.
            log.beforeCommit?.();
            committing = true;
            deps.commit(root,stage,files);
            const next = path.join(dir,'last-oxide.next-'+randomBytes(16).toString('hex'));
            fs.writeFileSync(next,JSON.stringify({...pin,build}),{flag:'wx',mode:0o600,flush:true});
            fs.renameSync(next,state);
            if (policy.guard) {
                // A fresh cache for this boot only. Never fetch a different release during recovery.
                fs.mkdirSync('/tmp/rf-boot',{mode:0o700});
                fs.copyFileSync(path.join(tmp,'release.zip'),'/tmp/rf-boot/release.zip', fs.constants.COPYFILE_EXCL);
                fs.writeFileSync('/tmp/rf-boot/pin.json',JSON.stringify({...pin,build}),{mode:0o600,flag:'wx'});
            }
            log({phase:'oxide-installed',build,tag:pin.tag,sha256:pin.sha256,verified:Object.keys(files).length});
            return;
        } catch (err) {
            const reason = safeReason(err);
            if (!committing && reason==='prelaunch-interrupted') throw err;
            const cancelled = !committing && log.cancelled?.();
            const retry = !committing && !cancelled && attempt<3 && retryable.test(reason) && Date.now()+70000<deadline;
            log({phase:'oxide-attempt',attempt,reason,retry});
            if (cancelled && retryable.test(reason)) checkStop(log);
            if (!retry) throw err;
        } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
        try {
            if (log.signal) await deps.delay(15000,undefined,{signal:log.signal});
            else await deps.delay(15000);
        } catch (err) {
            checkStop(log);
            throw err;
        }
    }
}
module.exports = {preflight,install,validPin,release,inspect,latest};
