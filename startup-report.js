'use strict';
const fs = require('node:fs');

// Only a full, verified offline recipe writes a candidate identity. Never trust a
// panel variable, the writable game volume or a previous report for this value.
function recipeIdentity(text) {
    if (text==='RC06 debian36-no-npm-no-xml\n') return {image:'RC06',recipe:'debian36-no-npm-no-xml'};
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
    ['before-steam','avant Steam'], ['after-steam','après Steam'], ['archive','dans le ZIP'],
    ['after-install','après installation'], ['before-launch','avant lancement'],
    ['before-repair','avant réparation'], ['after-repair','après réparation'],
    ['on-failure','après anomalie']
]);

// safeReason() is intended for private logs. Here even a syntactically valid arbitrary
// string is forbidden. Only explicit machine codes or tightly typed variants survive.
const codes = new Set((
    'EACCES EPERM ENOSPC ENOENT EIO EROFS EEXIST ELOOP ENOTDIR EISDIR EFBIG EPIPE '+
    'disk-full disk-write access-denied controller-internal-error clean-startup-stop '+
    'steam-build-mismatch steam-build-ambiguous oxide-pin-pending prelaunch-interrupted preparation-timeout '+
    'steam-content-mismatch steam-command-failed steam-verdict-ambiguous steam-log-type '+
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
    'resume-mismatch resume-record release-build '+
    'resume-world-unsafe resume-world-ambiguous resume-world-changed state-permissions '+
    'pilot-environment framework-unqualified bot-profile-update-disabled release-policy-unqualified '+
    'panel-profile panel-console-marker panel-rcon panel-variable-missing panel-duplicate panel-number '+
    'panel-command panel-identity panel-port panel-option panel-option-value panel-world panel-map-url '+
    'panel-executable panel-address panel-extra panel-variable panel-quotes panel-secret'
).split(' '));
function reason(value) {
    if (typeof value !== 'string' || value.length > 64) return 'unknown';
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
    const n = r.attempt ?? '?', seconds = r.elapsed_ms == null ? '?' : (r.elapsed_ms / 1000).toFixed(3).replace('.',',');
    const why = r.reason === 'unknown' ? 'motif non identifié' : r.reason;
    switch (r.phase) {
    case 'begin':
        return 'Avant mise à jour  |  Rust ' + (r.beforeBuild ?? 'inconnu') +
            '  |  Dernier Oxide enregistré ' + (r.beforeOxide ?? 'inconnu');
    case 'resume': return 'Reprise au démarrage suivant  |  ' + why;
    case 'steam': return 'Début de la vérification SteamCMD';
    case 'steam-attempt': {
        const validate = r.validate == null ? '?' : r.validate ? 'oui' : 'non';
        const outcome = why === 'ok' ? 'OK, build ' + r.build : ['steam-interrupted','prelaunch-interrupted'].includes(why) ?
            'arrêt demandé' : 'ÉCHEC ' + why + (r.dll ? ' sur ' + r.dll : '');
        return 'Steam ' + n + '/2  |  ' + outcome + '  |  validate ' + validate +
            (r.finishedBuild ? '  |  manifeste ' + (r.build ?? '?') + ' / journal ' + r.finishedBuild : '') +
            '  |  code ' + (r.code ?? '?') + '  |  ' + seconds + ' s';
    }
    case 'oxide-cancelled': return 'Arrêt demandé pendant la requête Oxide ' + r.source.toUpperCase();
    case 'oxide-http': return 'Oxide ' + r.source.toUpperCase() + '  |  HTTP ' + r.status;
    case 'oxide-release': return 'Oxide proposé ' + (r.tag ?? '?') + '  |  tentative ' + n + '/3';
    case 'oxide-fetch': return 'Échec du téléchargement Oxide  |  ' + why;
    case 'oxide-attempt':
        return 'Oxide ' + n + '/3  |  ÉCHEC ' + why +
            (r.reason==='oxide-archive-sha256' ? ' (empreinte du ZIP incorrecte)' : '') + (r.retry ? '  |  nouvel essai prévu' : '');
    case 'oxide-downloaded': return 'ZIP téléchargé  |  ' + (r.bytes ?? '?') + ' octets';
    case 'oxide-extracted': return 'ZIP vérifié et extrait  |  ' + (r.verified ?? '?') + ' fichiers';
    case 'oxide-modules':
        if (!r.mismatch) return 'Compatibilité des modules inconnue';
        return r.mismatch.length ? 'Modules incompatibles  |  ' + r.mismatch.join(', ') : 'Modules compatibles';
    case 'oxide-installing': return 'Début de l’installation Oxide';
    case 'oxide-installed':
        return 'Oxide ' + (r.tag ?? '?') + ' installé  |  ' + (r.verified ?? '?') +
            ' fichiers vérifiés  |  SHA-256 du ZIP ' + (r.sha256 ?? 'inconnu');
    case 'static-checks-complete': return 'Vérifications avant lancement terminées';
    case 'blocked': return 'Préparation arrêtée  |  ' + why;
    case 'interrupted': return 'Préparation interrompue';
    case 'compiler':
        if (r.status === 'download-failed') return 'Échec du téléchargement d’Oxide.Compiler';
        if (r.status === 'start-failed') return 'Échec du démarrage d’Oxide.Compiler';
        if (r.status === 'plugin-error') return 'Erreur de compilation d’un plugin';
        return r.status === 'started' ? 'Oxide.Compiler démarré' : 'Erreur signalée par Oxide.Compiler';
    case 'runtime-start': return 'Lancement de Rust ' + n + '/2';
    case 'runtime-early': return 'Oxide ' + (r.tag ?? '?') + ' détecté avant RCON en ' + seconds + ' s';
    case 'runtime-uncertain': return 'Chargement précoce d’Oxide non confirmé';
    case 'runtime-probe': return 'Échec du contrôle RCON ' + (r.check ?? '?') + '  |  ' + why;
    case 'runtime-failed': return 'Démarrage non confirmé  |  ' + why;
    case 'runtime-stopped': return 'Arrêt de Rust confirmé';
    case 'runtime-repair': return 'Début de la réparation d’Oxide';
    case 'runtime-installed':
        return 'Oxide ' + (r.tag ?? '?') + ' réinstallé  |  ' + (r.verified ?? '?') + ' fichiers vérifiés';
    case 'runtime-ready': return 'Démarrage confirmé  |  Rust ' + r.build + '  |  Oxide ' + r.tag + ' actif' +
        (r.method==='rcon' ? '  |  contrôle RCON' : r.method==='early' ? '  |  contrôle précoce' : '');
    case 'runtime-cancelled': return 'Arrêt demandé avant disponibilité';
    case 'runtime-blocked': return 'Lancement bloqué  |  ' + why;
    }
}

function render(id, events) {
    if (typeof id !== 'string' || !/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}Z_[a-f0-9]{16}$/.test(id))
        throw Error('startup-report-id');
    const lines = [];
    let incident = false, warning = false, repaired = false, archive;
    let status = 'EN COURS OU INCOMPLET';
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
                    log('Écart avec le ZIP ' + points.get(r.point) + '  |  ' + changed.join(', '));
                    warning = incident = true;
                }
            }
            continue;
        }
        log(describe(r));
        switch (r.phase) {
        case 'steam-attempt':
            if (['steam-interrupted','prelaunch-interrupted'].includes(r.reason)) status = 'ARRÊT DEMANDÉ';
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
            status = 'ARRÊT DEMANDÉ';
            break;
        case 'interrupted':
            if (status !== 'ARRÊT DEMANDÉ') {
                incident = true;
                status = 'INTERROMPU';
            }
            break;
        case 'blocked':
        case 'runtime-blocked':
            if (r.reason === 'steam-interrupted' || r.reason === 'prelaunch-interrupted') status = 'ARRÊT DEMANDÉ';
            else {
                status = 'ÉCHEC';
                incident = true;
            }
            break;
        case 'runtime-ready':
            if (r.witnesses) {
                const {seen,total} = r.witnesses;
                if (seen !== total) warning = incident = true;
                log((seen === total ? '' : 'ATTENTION  |  ') + 'Plugins observés / fichiers .cs  |  ' +
                    seen + '/' + total + (!seen && !total ? ' (aucun fichier détecté)' : ''));
            } else log('Nombre de plugins non disponible');
            status = warning ? 'DÉMARRAGE CONFIRMÉ AVEC AVERTISSEMENT' :
                repaired ? 'SUCCÈS APRÈS RÉPARATION' : incident ? 'SUCCÈS APRÈS REPRISE' : 'SUCCÈS';
            break;
        }
    }
    const image = identity.image==='unqualified' ? 'NON QUALIFIÉE' : identity.image;
    // RC05 is the file format signature read by the previous image during rollback.
    const header = 'Rust-France | RC05 | ' + id + '\nRésultat  |  ' + status + '\nImage  |  ' + image +
        '\nRecette  |  ' + identity.recipe + '\n\nChronologie en UTC\n';
    const note = '[Début de chronologie abrégé]\n';
    let body = '';
    for (let i=lines.length-1;i>=0;i--) {
        const line = lines[i] + '\n';
        if (Buffer.byteLength(header + note + line + body) > 16 * 1024) return {text:header + note + body, incident};
        body = line + body;
    }
    return {text:header + body, incident};
}

module.exports = {DLLS, project, render, identity, recipeIdentity};
