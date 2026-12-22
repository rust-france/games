'use strict';
const network = require('./oxide-network');
const fs = require('node:fs');

// Only a full, verified offline recipe writes an image version. Never trust a
// panel variable, the writable game volume or a previous report for this value.
function recipeIdentity(text) {
    if (text==='1.0.3 debian36-no-npm-no-xml\n') return {image:'1.0.3',recipe:'debian36-no-npm-no-xml'};
    if (text==='1.0.2 debian36-no-npm-no-xml\n') return {image:'1.0.2',recipe:'debian36-no-npm-no-xml'};
    if (text==='1.0.1 debian36-no-npm-no-xml\n') return {image:'1.0.1',recipe:'debian36-no-npm-no-xml'};
    // The first published image predates the semantic version label.
    if (text==='RC06 debian36-no-npm-no-xml\n') return {image:'1.0.0',recipe:'debian36-no-npm-no-xml'};
    const match = /^(RC05(?:\.[1-9])?) (debian36-no-npm)\n$/.exec(text);
    if (match) return {image:match[1],recipe:match[2]};
    const generic = /^unqualified (direct|debian(?:32|34|36)(?:-no-npm)?)\n$/.exec(text);
    return {image:'unqualified',recipe:generic ? generic[1] : 'unknown'};
}
const identity = Object.freeze((()=>{
    try { return recipeIdentity(fs.readFileSync('/opt/rust-france/recipe','utf8')); }
    catch { return recipeIdentity(''); }
})());

// Optional diagnostics only. None of these observations authorizes a restart or a repair.
const DLLS = Object.freeze([
    'Assembly-CSharp.dll', 'Facepunch.Console.dll', 'Facepunch.Rcon.dll',
    'Facepunch.UnityEngine.dll', 'Facepunch.Network.dll', 'Facepunch.Sqlite.dll',
    'Rust.Clans.Local.dll', 'System.Data.dll', 'System.Drawing.dll',
    'System.Runtime.Serialization.dll', 'System.Transactions.dll',
    'Oxide.Rust.dll', 'Oxide.CSharp.dll', 'Oxide.Core.dll'
]);
const points = new Map([
    ['before-steam','before Steam'], ['after-steam','after Steam'], ['archive','in the ZIP'],
    ['after-install','after installation'], ['before-launch','before launch'],
    ['before-repair','before repair'], ['after-repair','after repair'],
    ['on-failure','after failure']
]);

// safeReason() is intended for private logs. Here even a syntactically valid arbitrary
// string is forbidden. Only explicit machine codes or tightly typed variants survive.
const codes = new Set((
    'EACCES EPERM ENOSPC ENOENT EIO EROFS EEXIST ELOOP ENOTDIR EISDIR EFBIG EPIPE '+
    'disk-full disk-write access-denied controller-internal-error clean-startup-stop '+
    'steam-build-mismatch steam-build-ambiguous oxide-pin-pending prelaunch-interrupted preparation-timeout '+
    'steam-content-mismatch steam-network steam-command-failed steam-verdict-ambiguous steam-log-type '+
    'steam-log-limit steam-log-short-read steam-log-rotated steam-output-limit steam-timeout '+
    'steam-unexpected-stop steam-interrupted steam-spawn steam-strategy-required '+
    'manifest-file manifest-changed manifest-short-read '+
    'manifest-key manifest-root manifest-state manifest-incomplete manifest-duplicate-key '+
    'manifest-branch manifest-value game-file-truncated game-assembly-pe game-elf-amd64 '+
    'oxide-release-metadata oxide-asset-pending oxide-asset-metadata oxide-invalid-pin oxide-build-unapproved '+
    'oxide-older-release oxide-republished-tag oxide-api-json oxide-asset-length oxide-pin-state '+
    'oxide-module-mismatch oxide-module-file oxide-module-format oxide-module-section '+
    'oxide-archive-sha256 oxide-archive-size oxide-zip-crc oxide-zip-layout oxide-staging-sha256 '+
    'oxide-installed-sha256 oxide-member-sha256 oxide-destination-type oxide-fetch-timeout '+
    'oxide-size oxide-inventory oxide-receipt oxide-redirect oxide-redirect-limit '+
    'oxide-version-unconfirmed oxide-branch-unconfirmed rust-version-unconfirmed '+
    'rcon-config rcon-cleanup plugins-list-format plugins-list-duplicate plugins-list-incomplete '+
    'required-plugins-unconfirmed startup-unconfirmed game-exited stop-unconfirmed unexpected-exit '+
    'guard-release guard-state-dir guard-state-file guard-state-changed guard-archive-size '+
    'rust-still-running world-save-directory world-save-incomplete world-save-ambiguous world-save-unchanged '+
    'previous-attempt-pending resume-orphan resume-not-consumed resume-missing resume-map-unknown '+
    'resume-mismatch resume-record release-build resume-lock resume-profile resume-proof-changed '+
    'resume-marker-unsafe resume-marker-changed resume-save-changed resume-map-changed '+
    'resume-world-unsafe resume-world-ambiguous resume-world-changed state-permissions '+
    'pilot-environment framework-unqualified bot-profile-update-disabled release-policy-unqualified '+
    'panel-profile panel-console-marker panel-rcon panel-variable-missing panel-duplicate panel-number '+
    'panel-command panel-identity panel-port panel-option panel-option-value panel-world panel-map-url '+
    'panel-executable panel-address panel-extra panel-variable panel-quotes panel-secret'
).split(' '));
function reason(value) {
    if (typeof value !== 'string' || value.length > 64) return 'unknown';
    if (/^previous-attempt-pending-(?:spent|no-ticket|lock|record|marker-unsafe|marker-changed|missing|unsafe|profile|map-unknown|world-unsafe|world-ambiguous|world-changed|save-changed|map-changed|mismatch)$/.test(value)) return value;
    if (codes.has(value) || /^steam-state-0x[a-f0-9]{1,8}$/.test(value) ||
        /^oxide-(?:api-)?http-(?:\d{3}|unknown)$/.test(value) ||
        /^oxide-(?:api-curl|fetch)-(?:\d{1,3}|error|interrupted)(?:-http-\d{3})?$/.test(value) ||
        /^rcon-(?:timeout|send|closed|unavailable)-(?:rust-version|oxide-version|oxide-plugins|rust-confirm)$/.test(value))
        return value;
    return 'unknown';
}

// Canonicalize signed zero as JSON does, including on the first projection.
const number = (v, max, min=0) => Number.isSafeInteger(v) && v >= min && v <= max ? (v || 0) : null;
const buildId = v => typeof v === 'string' && /^[1-9]\d{0,11}$/.test(v) ? v : null;
const version = v => typeof v === 'string' && /^2\.0\.[1-9]\d{0,7}$/.test(v) ? v : null;
const sha = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v) ? v : null;
const bool = v => typeof v === 'boolean' ? v : null;

// Only return a fixed, known file name. Never copy a path or a line of Steam output.
function cancelledFile(raw) {
    if (DLLS.includes(raw.dll)) return raw.dll;
    if (Array.isArray(raw.details)) {
        for (const line of raw.details.slice(-8)) {
            if (typeof line !== 'string' || line.length > 320 ||
                !line.includes('AppID 258550 update canceled')) continue;
            const name = DLLS.find(n => line.endsWith('/Managed/' + n + '"'));
            if (name) return name;
        }
    }
    return null;
}

// Re-projectable across the preparation/supervisor boundary. No raw fields spread.
function project(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const {utc} = raw;
    if (typeof utc !== 'string' || utc.length !== 24 || !Number.isFinite(Date.parse(utc)) ||
        new Date(utc).toISOString() !== utc) return null;
    let {phase} = raw;
    if (phase === undefined && raw.attempt !== undefined)
        phase = typeof raw.validate === 'boolean' ? 'steam-attempt' : 'oxide-fetch';
    const row = {phase, utc};
    const tag = version(raw.tag), build = buildId(raw.build), verified = number(raw.verified, 256, 1);
    const attempt = number(raw.attempt, 2, 1), elapsed_ms = number(raw.elapsed_ms, 0x7fffffff);
    switch (phase) {
    case 'begin':
        return {...row, beforeBuild:buildId(raw.beforeBuild), beforeOxide:version(raw.beforeOxide)};
    case 'fingerprint': {
        if (!points.has(raw.point) || !raw.files || typeof raw.files !== 'object') return null;
        const files = {};
        for (const name of DLLS) {
            const v = raw.files[name];
            if (Object.hasOwn(raw.files, name)) files[name] = sha(v) || (v === 'absent' ? v : 'unknown');
        }
        return {...row, point:raw.point, files};
    }
    case 'steam':
        return {...row, strategy:['initial','conditional'].includes(raw.strategy) ? raw.strategy : null};
    case 'steam-attempt': {
        const code = number(raw.code, 255);
        const ok = raw.reason === 'ok' && code === 0 && build && attempt;
        return {...row, attempt, validate:bool(raw.validate), code, elapsed_ms, build,
            ...(raw.reason==='steam-build-mismatch' ? {finishedBuild:buildId(raw.finishedBuild)} : {}),
            reason:ok ? 'ok' : reason(raw.reason), dll:cancelledFile(raw)};
    }
    case 'oxide-cancelled':
        return ['api','zip'].includes(raw.source) ? {...row,source:raw.source} : null;
    case 'oxide-http':
        if (!['api','zip'].includes(raw.source) || raw.status !== 200) return null;
        return {...row, source:raw.source, status:200,
            ...(number(raw.attempt,3,1) ? {attempt:raw.attempt} : {})};
    case 'oxide-request':
        return network.projectRequest(raw,row,number);
    case 'oxide-release':
        return {...row, build, tag, attempt:number(raw.attempt,3,1), size:number(raw.size,67108864,1),
            sha256:sha(raw.sha256)};
    case 'oxide-fetch':
    case 'oxide-attempt':
        return {...row, attempt:number(raw.attempt,3,1), reason:reason(raw.reason), retry:bool(raw.retry)};
    case 'oxide-downloaded':
        return {...row, bytes:number(raw.bytes,67108864,1)};
    case 'oxide-extracted':
        return {...row, verified};
    case 'oxide-modules': {
        const list = raw.mismatch;
        const names = Array.isArray(list) && list.length <= 7 ? [...list] : null;
        return {...row, mismatch:names?.every(name => DLLS.includes(name)) ? names : null};
    }
    case 'oxide-installing':
        return {...row, build, tag};
    case 'oxide-installed':
        return {...row, build, tag, verified, sha256:sha(raw.sha256)};
    case 'compiler':
        if (raw.status==='plugin-error' && typeof raw.plugin==='string' && /^[a-z][a-z0-9_]{0,63}$/i.test(raw.plugin))
            return {...row, status:raw.status, plugin:raw.plugin};
        return ['started','download-failed','start-failed','plugin-error','error'].includes(raw.status) ? {...row, status:raw.status} : null;
    case 'runtime-start':
    case 'runtime-repair':
    case 'runtime-stopped':
        return {...row, attempt};
    case 'runtime-uncertain':
    case 'runtime-early':
        return {...row, attempt, tag, elapsed_ms};
    case 'runtime-probe':
    case 'runtime-failed':
        return {...row, attempt, reason:reason(raw.reason), check:number(raw.check,2,1)};
    case 'runtime-installed':
        return {...row, tag, verified};
    case 'runtime-ready': {
        const seen = number(raw.witnesses?.seen,4096), total = number(raw.witnesses?.total,1000000);
        const witnesses = seen !== null && total !== null ? {seen,total} : null;
        return attempt && tag && build ? {...row, attempt, build, tag, witnesses,
            ...(['early','rcon'].includes(raw.method) ? {method:raw.method} : {})} : null;
    }
    case 'resume':
    case 'blocked':
        return {...row, reason:reason(raw.reason),
            ...(['restart','review'].includes(raw.action) ? {action:raw.action} : {})};
    case 'runtime-blocked':
        return {...row, reason:reason(raw.reason)};
    case 'static-checks-complete':
    case 'runtime-cancelled':
    case 'interrupted':
        return row;
    default:
        return null;
    }
}

function describe(r) {
    const n = r.attempt ?? '?', seconds = r.elapsed_ms == null ? '?' : (r.elapsed_ms / 1000).toFixed(3);
    const why = r.reason === 'unknown' ? 'unknown reason' : r.reason;
    switch (r.phase) {
    case 'begin':
        return 'Before update  |  Rust ' + (r.beforeBuild ?? 'unknown') +
            '  |  Last recorded Oxide version ' + (r.beforeOxide ?? 'unknown');
    case 'resume': return 'Resumed after world verification  |  ' + why;
    case 'steam': return 'SteamCMD verification started';
    case 'steam-attempt': {
        const validate = r.validate == null ? '?' : r.validate ? 'yes' : 'no';
        const outcome = why === 'ok' ? 'OK, build ' + r.build : ['steam-interrupted','prelaunch-interrupted'].includes(why) ?
            'stop requested' : 'FAILED ' + why + (r.dll ? ' on ' + r.dll : '');
        return 'Steam ' + n + '/2  |  ' + outcome + '  |  validate ' + validate +
            (r.finishedBuild ? '  |  manifest ' + (r.build ?? '?') + ' / log ' + r.finishedBuild : '') +
            '  |  exit code ' + (r.code ?? '?') + '  |  ' + seconds + ' s';
    }
    case 'oxide-cancelled': return 'Stop requested during Oxide request for ' + r.source.toUpperCase();
    case 'oxide-http':
    case 'oxide-request': return network.describeRequest(r);
    case 'oxide-release': return 'Available Oxide version ' + (r.tag ?? '?') + '  |  attempt ' + n + '/3';
    case 'oxide-fetch': return 'Oxide download failed  |  ' + why;
    case 'oxide-attempt':
        return 'Oxide ' + n + '/3  |  FAILED ' + why +
            (r.reason==='oxide-archive-sha256' ? ' (ZIP checksum mismatch)' : '') + (r.retry ? '  |  will retry' : '');
    case 'oxide-downloaded': return 'ZIP downloaded  |  ' + (r.bytes ?? '?') + ' bytes';
    case 'oxide-extracted': return 'ZIP verified and extracted  |  ' + (r.verified ?? '?') + ' files';
    case 'oxide-modules':
        if (!r.mismatch) return 'Module compatibility unknown';
        return r.mismatch.length ? 'Incompatible modules  |  ' + r.mismatch.join(', ') : 'Compatible modules';
    case 'oxide-installing': return 'Oxide installation started';
    case 'oxide-installed':
        return 'Oxide ' + (r.tag ?? '?') + ' installed  |  ' + (r.verified ?? '?') +
            ' files verified  |  ZIP SHA-256 ' + (r.sha256 ?? 'unknown');
    case 'static-checks-complete': return 'Pre-launch checks complete';
    case 'blocked': return 'Preparation stopped  |  ' + why;
    case 'interrupted': return 'Preparation interrupted';
    case 'compiler':
        if (r.status === 'download-failed') return 'Oxide.Compiler download failed';
        if (r.status === 'start-failed') return 'Oxide.Compiler failed to start';
        if (r.status === 'plugin-error') return 'Plugin compilation failed' + (r.plugin ? '  |  '+r.plugin+'.cs' : '');
        return r.status === 'started' ? 'Oxide.Compiler started' : 'Oxide.Compiler reported an error';
    case 'runtime-start': return 'Starting Rust ' + n + '/2';
    case 'runtime-early': return 'Oxide ' + (r.tag ?? '?') + ' detected before RCON in ' + seconds + ' s';
    case 'runtime-uncertain': return 'Early Oxide detection inconclusive';
    case 'runtime-probe': return 'Failed RCON check ' + (r.check ?? '?') + '  |  ' + why;
    case 'runtime-failed': return 'Startup unconfirmed  |  ' + why;
    case 'runtime-stopped': return 'Rust shutdown confirmed';
    case 'runtime-repair': return 'Oxide repair started';
    case 'runtime-installed':
        return 'Oxide ' + (r.tag ?? '?') + ' reinstalled  |  ' + (r.verified ?? '?') + ' files verified';
    case 'runtime-ready': return 'Startup confirmed  |  Rust ' + r.build + '  |  Oxide ' + r.tag + ' active' +
        (r.method==='rcon' ? '  |  RCON check' : r.method==='early' ? '  |  early check' : '');
    case 'runtime-cancelled': return 'Stop requested before the server was ready';
    case 'runtime-blocked': return 'Startup blocked  |  ' + why;
    }
}

// The clock starts in the image. Never infer the time Wings spent pulling it.
// Missing or reversed markers must not manufacture a speed or a successful boot.
function duration(ms) {
    if (!Number.isSafeInteger(ms) || ms < 0) return null;
    const s = Math.floor(ms / 1000);
    const rest = (ms % 60000 / 1000).toFixed(3);
    return (s >= 60 ? Math.floor(s/60) + ' min ' : '') + rest + ' s';
}
function nextStep(action) {
    return action==='restart' ?
        'Rust did not start. Use Stop in Pterodactyl, then Start once the issue is resolved. No file renaming needed.' :
        'Use Stop in Pterodactyl. Check the last step before retrying. Keep .rust-france/ intact.';
}

function overview(rows) {
    const first = phase => rows.find(r=>r.phase===phase);
    const begin = first('begin'), launch = first('runtime-start'), ready = first('runtime-ready');
    const attempts = rows.filter(r=>r.phase==='steam-attempt');
    const steam = attempts.at(-1), oxide = first('oxide-installed');
    const lines = [], times = [];
    function interval(label, start, end) {
        if (!start || !end || rows.indexOf(start)>=rows.indexOf(end)) return;
        const value = duration(Date.parse(end.utc) - Date.parse(start.utc));
        if (value) times.push(label + '  |  ' + value);
    }
    const blocked = first('blocked');
    if (blocked?.action) lines.push('Next step  |  '+nextStep(blocked.action));
    const failed = rows.findLast(row=>row.phase==='oxide-request' &&
        !['complete','redirect','interrupted'].includes(row.stage));
    if (failed) lines.push('Last failed Oxide request  |  '+network.describeRequest(failed));
    if (begin) lines.push('Started (UTC)  |  '+begin.utc.slice(0,19).replace('T',' '));
    if (steam) {
        const validation = attempts.every(row=>row.validate===true) ? '  |  validate yes' : '';
        const result = steam.reason==='ok' ? 'build '+steam.build : 'see timeline';
        lines.push('SteamCMD  |  '+result+'  |  '+attempts.length+' attempt'+(attempts.length>1?'s':'')+validation);
        if (attempts.length<=2 && attempts.every(r=>r.elapsed_ms!==null))
            times.push('SteamCMD (all attempts)  |  '+duration(attempts.reduce((sum,r)=>sum+r.elapsed_ms,0)));
        if (steam.reason==='ok') interval('From Steam verification to Oxide installation',steam,oxide);
    }
    if (oxide || ready) {
        const tag = ready?.tag ?? oxide?.tag ?? '?';
        lines.push('Oxide  |  '+tag+(ready ? ' active' : ' installed on disk')+
            (oxide?.verified && oxide.tag===tag ? '  |  '+oxide.verified+' files verified' : ''));
    }
    // Compilation and early detection belong to the current launch, not a previous repair.
    const current = rows.slice(Math.max(0,rows.findLastIndex(r=>r.phase==='runtime-start')));
    const compiler = current.filter(r=>r.phase==='compiler');
    const issue = compiler.find(r=>r.status==='plugin-error');
    // The observer emits each state at most once per launch. Keep their order so a
    // failed download followed by a local compiler start is immediately understandable.
    const states = [...new Set(compiler.filter(r=>r.status!=='plugin-error').map(describe))];
    for (const state of states) lines.push('Compiler  |  '+state);
    if (ready?.witnesses) {
        const {seen,total}=ready.witnesses;
        lines.push('Plugins  |  '+(!seen && !total ? 'No .cs files detected' :
            seen+'/'+total+'  |  Observed loads / .cs files'));
    }
    if (issue) lines.push('First compilation error  |  '+(issue.plugin ? issue.plugin+'.cs' : 'unknown plugin')+
        '\nLook for "Error while compiling" in oxide/logs/ for details.');
    else if (ready?.witnesses && ready.witnesses.seen!==ready.witnesses.total)
        lines.push('Check oxide/logs/ for the cause of the plugin count mismatch.');
    interval('Preparation before Rust',begin,launch);
    interval('From first Rust launch to confirmation',launch,ready);
    interval('Total elapsed since report start',begin,ready);
    if (times.length) lines.push('', 'Measured durations (preparation includes Steam and Oxide)', ...times);
    return lines.join('\n');
}

function render(id, events) {
    if (typeof id !== 'string' || !/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}Z_[a-f0-9]{16}$/.test(id))
        throw Error('startup-report-id');
    const lines = [], rows = [];
    let incident = false, warning = false, repaired = false, archive;
    let status = 'IN PROGRESS OR INCOMPLETE';
    // No claim about who modified a file. Compare only observed values against this ZIP.
    for (const raw of events.slice(-256)) {
        const r = project(raw);
        if (!r) continue;
        const log = line => lines.push(r.utc.slice(0,23).replace('T',' ') + '  ' + line);
        if (r.phase === 'fingerprint') {
            if (r.point === 'archive') archive = r.files;
            if (archive && !['archive','before-steam','after-steam'].includes(r.point)) {
                const changed = DLLS.filter(k => sha(archive[k]) && r.files[k] &&
                    r.files[k] !== 'unknown' && r.files[k] !== archive[k]);
                if (changed.length) {
                    log('ZIP mismatch ' + points.get(r.point) + '  |  ' + changed.join(', '));
                    warning = incident = true;
                }
            }
            continue;
        }
        // Keep the 1.0.1 success-only event in JSON for existing consumers.
        // Its preceding request already includes the HTTP status in the timeline.
        const last = rows.at(-1);
        if (r.phase==='oxide-http' && last?.phase==='oxide-request' &&
            last.source===r.source && last.stage==='complete') continue;
        rows.push(r);
        log(describe(r));
        switch (r.phase) {
        case 'steam-attempt':
            if (['steam-interrupted','prelaunch-interrupted'].includes(r.reason)) status = 'STOP REQUESTED';
            else if (r.reason !== 'ok') incident = true;
            else if (r.attempt === 2) repaired = incident = true;
            break;
        case 'resume':
            if (!['clean-startup-stop','steam-interrupted','prelaunch-interrupted'].includes(r.reason)) incident = true;
            break;
        case 'oxide-fetch':
        case 'oxide-attempt':
        case 'runtime-probe':
        case 'runtime-failed':
        case 'runtime-repair':
            incident = true;
            break;
        case 'oxide-modules':
            if (r.mismatch?.length) incident = true;
            break;
        case 'compiler':
            if (r.status !== 'started') warning = incident = true;
            break;
        case 'runtime-installed':
            repaired = incident = true;
            break;
        case 'runtime-cancelled':
            status = 'STOP REQUESTED';
            break;
        case 'interrupted':
            if (status !== 'STOP REQUESTED') {
                incident = true;
                status = 'INTERRUPTED';
            }
            break;
        case 'blocked':
        case 'runtime-blocked':
            if (r.reason === 'steam-interrupted' || r.reason === 'prelaunch-interrupted') status = 'STOP REQUESTED';
            else {
                status = 'FAILED';
                incident = true;
            }
            break;
        case 'runtime-ready':
            if (r.witnesses) {
                const {seen,total} = r.witnesses;
                if (seen !== total) warning = incident = true;
                log((seen === total ? '' : 'WARNING  |  ') + 'Observed plugins / .cs files  |  ' +
                    seen + '/' + total + (!seen && !total ? ' (no files detected)' : ''));
            } else log('Plugin count unavailable');
            status = warning ? 'STARTUP CONFIRMED WITH WARNINGS' :
                repaired ? 'SUCCESS AFTER REPAIR' : incident ? 'SUCCESS AFTER RECOVERY' : 'SUCCESS';
            break;
        }
    }
    const image = identity.image==='unqualified' ? 'UNQUALIFIED' : identity.image;
    // Keep the first line byte-compatible so 1.0.0 can update these files on rollback.
    const header = 'Rust-France | RC05 | ' + id + '\nImage  |  ' + image + '\nResult  |  ' + status +
        '\nRecipe  |  ' + identity.recipe + '  |  The first line records the report format and startup ID.' +
        '\n\n' + overview(rows) + '\n\nTimeline (UTC)\n';
    const note = '[Earlier events omitted]\n';
    let body = '';
    for (let i=lines.length-1;i>=0;i--) {
        const line = lines[i] + '\n';
        if (Buffer.byteLength(header + note + line + body) > 16 * 1024) return {text:header + note + body, incident};
        body = line + body;
    }
    return {text:header + body, incident};
}

module.exports = {DLLS, project, render, identity, recipeIdentity, nextStep, reason};
