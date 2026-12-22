'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const steam = require('./steam');
const oxide = require('./oxide');
const auto = require('./oxide-auto');

function profile(env) {
    if (['carbon','oxide-staging'].includes(env.FRAMEWORK)) throw Error('framework-unqualified');
    if (env.FRAMEWORK !== 'oxide' && env.OXIDE !== '1') throw Error('framework-unqualified');
    if (env.AUTO_UPDATE && env.AUTO_UPDATE !== '1') throw Error('bot-profile-update-disabled');
}

function checkPolicy(policy, env) {
    if (policy.schema === 2) {
        if (policy.source !== 'github-stable' || policy.strategy !== 'initial' ||
            policy.branch !== 'public' || (env.SRCDS_BETAID || 'public') !== 'public' ||
            env.SRCDS_BETAPASS || !auto.validPin(policy.minimum)) throw Error('release-policy-unqualified');
        return;
    }
    if (policy.schema !== 1 || !['initial','conditional'].includes(policy.strategy) ||
        policy.branch !== (env.SRCDS_BETAID || 'public') || !policy.builds ||
        !Object.keys(policy.builds).length) throw Error('release-policy-unqualified');
    for (const [build, receipt] of Object.entries(policy.builds)) {
        if (!/^[1-9]\d*$/.test(build)) throw Error('release-build');
        oxide.validateReceipt(receipt);
    }
}

async function prepare(root, policy, env, log, emit, finish, deps = {steam,oxide}) {
    profile(env);
    checkPolicy(policy, env);
    const build = await deps.steam.update(policy.strategy, v => {
        if (log.cancelled?.()) throw Error('prelaunch-interrupted');
        const run=()=>deps.steam.runSteam(root, v, env);
        return log.progress ? log.progress.steam(run) : run();
    },
        () => deps.steam.installation(root, policy.branch), emit, log);
    log.progress?.oxide();
    if (policy.schema===2) {
        await (deps.auto || auto).install(root,build,policy,log);
    } else {
        const r = policy.builds[build];
        if (!r) throw Error('oxide-build-unapproved');
        log({phase:'oxide', build, tag:r.tag, sha256:r.sha256});
        deps.oxide.install(root, r, log);
    }
    log.progress?.oxideComplete();
    finish();
    log.progress?.complete();
    emit('Done updating uMod!');
}

const {safeReason} = steam;

const {session,syncDirectory}=require('./recovery');

const report=require('./startup-report');
let reports, action='review';
async function main() {
    if (process.getuid() === 0) throw Error('pilot-environment');
    const panels=require('./panel');
    const progress=panels.progress?.(console.log);
    const root = '/home/container';
    reports = require('./startup-history').begin(root);
    const policy = JSON.parse(fs.readFileSync('/opt/rust-france/policy.json', 'utf8'));
    profile(process.env);
    checkPolicy(policy, process.env);
    const panel=panels.configure(policy,process.env,os.hostname());
    panel.preflight(root);
    const dir = path.join(root, '.rust-france');
    try { fs.mkdirSync(dir, {mode:0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('state-permissions');
    syncDirectory(root);
    auto.preflight(root);
    // Only the entrypoint marks an operator request. timeout sends TERM too.
    const control='/tmp/rf-preparing';
    fs.mkdirSync(control,{mode:0o700});
    const stop=new AbortController();
    const requested=()=>fs.existsSync(control+'/stop');
    const cancel=()=>stop.abort();
    process.on('SIGINT',cancel);
    process.on('SIGTERM',cancel);
    const recovery=session(root,panel);
    const resumed=recovery.begin();
    const latch=recovery.latch(), before=recovery.baseline();
    const current = path.join(dir, 'attempt.jsonl');
    let fd;
    const summary = panel.diagnostic?.(console.log);
    const log = row => {
        fs.writeSync(fd, JSON.stringify({utc:new Date().toISOString(), ...row}) + '\n');
        fs.fsyncSync(fd);
        // Once the last pre-commit cancellation check is reached, let the atomic
        // publication finish. A slow fsync must not become an operator's KILL.
        if (row.phase==='oxide-installing')
            fs.writeFileSync(control+'/publishing','1',{mode:0o600,flag:'wx'});
        summary?.(row);
        if (row.phase==='oxide-attempt' || row.retry===true) progress.failure(row);
        reports.record(row);
    };
    log.beforeCommit=recovery.seal;
    log.history={
        archive:reports.archive,
        record(row) {
            if (row.phase==='oxide-request') progress.failure(row);
            reports.record(row);
        }
    };
    log.progress=progress;
    log.signal=stop.signal;
    log.cancelled=()=>{
        if (requested()) return true;
        if (stop.signal.aborted) throw Error('preparation-timeout');
        return false;
    };
    try {
        if (fs.existsSync(current)) fs.renameSync(current, path.join(dir,'previous.jsonl'));
        fd = fs.openSync(current, 'wx', 0o600);
        if (resumed) {
            log({phase:'resume',reason:resumed});
            console.log('Rust-France | Previous start recovered | world verified | Steam validation');
        }
        log({phase:'steam', strategy:policy.strategy});
        await prepare(root, policy, process.env, log, console.log, () => {
            // The supervisor runs in a new process. Retain the requirement
            // independently of the mutable volume, in this boot's private tmpfs.
            if (resumed && policy.guard)
                fs.writeFileSync('/tmp/rf-boot/resumed',recovery.bootProof(),{mode:0o600,flag:'wx'});
            log({phase:'static-checks-complete'});
            if (!policy.guard) fs.unlinkSync(path.join(dir,'pending'));
            syncDirectory(dir);
            if (policy.guard) {
                reports.handoff();
                // Published only after a fully verified commit and before the public marker.
                fs.writeFileSync(control+'/prepared',JSON.stringify({latch,before}),{mode:0o600,flag:'wx'});
            }
        });
    } catch (e) {
        const reason=safeReason(e)==='steam-interrupted' && !requested() ? 'steam-timeout' : safeReason(e);
        // A settled failure before installation needs no new cross-boot ticket.
        // Never unlock another boot, an incomplete publication or a live game.
        try { if (recovery.releaseBeforeInstall()) action='restart'; }
        catch { console.error('Rust-France | Automatic recovery could not be confirmed.'); }
        const blocked={phase:'blocked',reason,action};
        try { if (fd!==undefined) log(blocked); else reports.record(blocked); }
        catch { reports.record(blocked); console.error('Rust-France | Private journal incomplete.'); }
        if (requested() && ['steam-interrupted','prelaunch-interrupted'].includes(reason)) return;
        if (reason!==safeReason(e)) throw Error(reason);
        throw e;
    }
    finally { if (fd!==undefined) fs.closeSync(fd); }
}

if (require.main === module) main().catch(e => {
    const reason=report.reason(safeReason(e));
    reports?.record({phase:'blocked',reason,action});
    console.error('Rust-France: preparation blocked (' + reason + ').');
    console.error('[Rust-France] Next step | '+report.nextStep(action));
    process.exitCode = 1;
});
module.exports = {prepare, profile, checkPolicy, safeReason};
