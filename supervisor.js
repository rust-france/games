'use strict';
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {performance} = require('node:perf_hooks');
const steam = require('./steam');
const oxide = require('./oxide');
const auto = require('./oxide-auto');
const archive = require('./oxide-archive');
const runtime = require('./runtime');
const early = require('./early');

const root = '/home/container', dir = root+'/.rust-france', kit = '/tmp/rf-boot';
let reports;
const stopMs=90000;
const healthSocket = '/tmp/rf-guard.sock';
function regular(file,limit) {
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.nlink!==1 || s.size>limit) throw Error('guard-state-file');
    return s;
}
function state() {
    const s = fs.lstatSync(dir);
    if (!s.isDirectory() || s.uid!==process.getuid() || (s.mode & 0o077)) throw Error('guard-state-dir');
    return regular(dir+'/pending',0);
}
function getPin() {
    const readJSON = file => {
        regular(file,512);
        return JSON.parse(fs.readFileSync(file,'utf8'));
    };
    const pin = readJSON(kit+'/pin.json'), saved = readJSON(dir+'/last-oxide.json');
    if (!auto.validPin(pin) || !auto.validPin(saved) || !Number.isSafeInteger(pin.size) ||
        pin.size<1 || pin.size>64*1024*1024 || pin.build!==steam.installation(root,'public') ||
        ['build','tag','size','sha256'].some(key => pin[key]!==saved[key]))
        throw Error('guard-release');
    return pin;
}
function restore(pin,log) {
    if (regular(kit+'/release.zip',pin.size).size!==pin.size) throw Error('guard-archive-size');
    const stage = fs.mkdtempSync('/tmp/rf-repair-')+'/stage';
    const files = archive.unpack(kit+'/release.zip',stage,pin.sha256);
    oxide.validateReceipt({...pin,files});
    if (archive.compareModules(root+'/RustDedicated_Data/Managed',stage).length)
        throw Error('oxide-module-mismatch');
    oxide.commitFiles(root,stage,files);
    log({phase:'runtime-installed',tag:pin.tag,verified:Object.keys(files).length});
}

// The wrapper can exit on WebRCON disconnect while Unity is still saving.
function gameAlive() {
    for (const pid of fs.readdirSync('/proc').filter(s => /^\d+$/.test(s))) {
        try {
            const stat = fs.readFileSync('/proc/'+pid+'/stat','utf8');
            if (stat[stat.lastIndexOf(')')+2]==='Z') continue;
            if (stat.includes('(RustDedicated)') ||
                /^\/home\/container\/RustDedicated( \(deleted\))?$/.test(fs.readlinkSync('/proc/'+pid+'/exe')))
                return true;
        } catch (e) { if (e.code!=='ENOENT' && e.code!=='ESRCH') throw e; }
    }
    return false;
}

// RCON becomes available before Rust has finished reading the .sav.
// A quit while it is still reading can rotate a zero-byte save into place.
function stopGate(send) {
    let connected=false, loaded=false, requested=false, sent=false;
    function flush() {
        if (connected && loaded && requested && !sent) {
            sent=true;
            send();
        }
    }
    return {
        observe(text) {
            for (const line of text.split('\n')) {
                if (early.connected(line)) connected=true;
                if (line==='Server startup complete') loaded=true;
            }
            flush();
            return connected && loaded;
        },
        missing:()=>!connected && !loaded ? 'RCON and startup completion' :
            !connected ? 'RCON' : !loaded ? 'startup completion' : '',
        request() { requested=true; flush(); }
    };
}

function launch(panel,fresh,tag,required,notify) {
    if (gameAlive()) throw Error('rust-still-running');
    const readWorld=()=>panel.world(root+'/server',false);
    const world=panel.world(root+'/server',fresh);
    const witnesses=panel.witnesses(root);
    let previous=world && fs.statSync(world,{bigint:true});
    const initialSize=previous?.size;
    const began=performance.now();
    const evidence=early.detector(tag,required,phase=>{
        try {
            notify(phase, Math.round(performance.now()-began));
            if (phase==='runtime-early') console.log('Rust-France: Oxide confirmed before RCON.');
        } catch { failed=true; }
    },witnesses,panel.observeAll);
    const child = spawn('/wrapper/wrapper.js',[panel.command],{env:panel.env,stdio:['pipe','pipe','inherit']});
    let started, closed=false, loading=true, stopping=false, failed=false, quitWritten=false;
    let stopAlert, saveFault=false;
    const gate=stopGate(()=>{
        clearTimeout(stopAlert);
        if (closed) return;
        // An earlier autosave is not evidence that the final quit flushed the world.
        try {
            const active=panel.world(root+'/server',!world);
            if (active) previous=fs.statSync(active,{bigint:true});
        } catch { failed=true; }
        // A previous autosave and an exit code of zero cannot prove delivery of quit.
        try {
            child.stdin.write('quit\n', err=>{
                if (err) failed=true;
                else quitWritten=true;
            });
        } catch { failed=true; }
    });
    const startup = new Promise(resolve => { started=resolve; });
    const exit = new Promise(resolve => child.once('close',code => {
        closed=true;
        clearTimeout(stopAlert);
        started(false);
        resolve(!failed && code===0);
    }));
    child.on('error',() => { failed=true; });
    child.stdin.on('error',() => { failed=true; });
    const readLine=early.frameLines(line=>{
        if (loading) {
            reports?.compiler(line,witnesses);
            evidence.observe(line);
            if (gate.observe(line)) {
                loading=false;
                started(true);
            }
        }
        // A later "Saving complete" can follow an actual write failure.
        // Never let an unrelated plugin error interrupt an ordinary launch.
        if ((stopping || /\.sav(?:\b|$)/i.test(line)) &&
            /IOException\b|UnauthorizedAccessException\b|no space left|disk (?:is )?full|quota exceeded|input\/output error|write (?:failed|error)|failed to (?:save|write)|error (?:saving|writing)/i.test(line))
            saveFault=true;
        if (line.includes('Main game process exited with code ') ||
            line.includes('IOException: Sharing violation')) failed=true;
    });
    child.stdout.on('data',readLine);
    child.stdout.pipe(process.stdout,{end:false});
    function stop() {
        if (!stopping && loading && !closed) {
            console.error('Rust-France: shutdown deferred until RCON is available and startup completes.');
            const since=performance.now();
            stopAlert=setTimeout(()=>{
                if (!closed && loading) console.error('Rust-France: shutdown still deferred after '+
                    Math.floor((performance.now()-since)/1000)+' s, waiting for '+gate.missing()+
                    '. Admin review required. Do not force shutdown.');
            },30000);
            stopAlert.unref();
        }
        stopping=true;
        gate.request();
    }
    const observed=proof=>proof===undefined ? evidence.seen() : proof?.active;
    return {
        startup, exit, stop, evidence:evidence.result,
        pluginEvidence:proof=>reports?.plugins(observed(proof) ?? [],witnesses),
        report:proof=>Array.isArray(observed(proof)) ? {seen:observed(proof).length,total:witnesses.length} : undefined,
        running:() => !closed && !failed && !stopping && gameAlive(),
        forward:line => { if (!closed && !stopping) child.stdin.write(line+'\n'); },
        async stopped() {
            // Count only the flush after quit. Loading a slow map cannot force a stop.
            // startup also resolves (false) if the wrapper closes before the gate.
            if (stopping) await startup;
            const deadline=performance.now()+stopMs;
            const clean=await within(exit,stopMs,false);
            while (gameAlive()) {
                if (performance.now()>=deadline) return false;
                await delay(250);
            }
            if (!clean || !quitWritten || failed || saveFault) return false;
            const saved=readWorld();
            const after=fs.statSync(saved,{bigint:true});
            if (previous && after.ino===previous.ino && after.mtimeNs===previous.mtimeNs)
                throw Error('world-save-unchanged');
            // Heuristic veto only, never a proof of validity, and never a Start condition.
            // Compare across inode rotations as well as an in-place update.
            if (after.size<2n || [initialSize,previous?.size].some(size=>size && after.size*2n<=size))
                throw Error('world-save-incomplete');
            return (world===null || saved===world) && !failed;
        }
    };
}

async function within(work,ms,fallback) {
    let timer;
    try {
        return await Promise.race([work,new Promise(resolve => { timer=setTimeout(()=>resolve(fallback),ms); })]);
    } finally { clearTimeout(timer); }
}
const missingOxide = new Set(['rcon-timeout-oxide-version','oxide-version-unconfirmed','oxide-branch-unconfirmed']);
async function supervise(io) {
    for (let attempt=1; attempt<=2; attempt++) {
        if (io.cancelled()) return;
        io.log({phase:'runtime-start',attempt});
        const game = io.launch(attempt);
        let reason='startup-unconfirmed', missing=0, verified;
        const startup = io.cancellation ? Promise.race([game.startup,io.cancellation]) : game.startup;
        const complete=await startup;
        if (io.cancelled()) return;
        const proof=game.evidence();
        if (complete && proof.confirmed && proof.plugins) {
            reason=null;
        } else if (complete) {
            // A missing witness gets one read-only cross-check, never an Oxide reinstall.
            const checks=proof.confirmed ? 1 : 2;
            for (let n=1; n<=checks; n++) {
                if (io.cancelled()) return;
                if (!game.running()) throw Error('game-exited');
                try {
                    verified=await io.probe() ?? null;
                    reason=null;
                    break;
                } catch (err) {
                    reason=steam.safeReason(err);
                    io.log({phase:'runtime-probe',attempt,check:n,reason});
                    if (missingOxide.has(reason)) missing++;
                    if (n<checks && !io.cancelled()) await io.pause();
                }
            }
        }
        if (io.cancelled()) return;
        // A probe may finish after the wrapper has exited. Fail closed on both paths.
        if (complete && !game.running()) throw Error('game-exited');
        if (!reason) {
            io.ready(attempt,verified);
            return;
        }
        io.log({phase:'runtime-failed',attempt,reason});
        game.stop();
        if (!await game.stopped()) throw Error('stop-unconfirmed');
        if (io.cancelled()) return;
        io.log({phase:'runtime-stopped',attempt});
        if (attempt===2 || proof.confirmed || !proof.vanilla || missing!==2) throw Error(reason);
        io.log({phase:'runtime-repair',attempt:2});
        io.repair();
        // Drain any operator stop queued during synchronous file verification.
        await new Promise(resolve=>setImmediate(()=>setImmediate(resolve)));
    }
}

// A failed wrapper can leave Unity writing. Keep PID 1 attached even after a
// cancelled, unconfirmed stop. Unreadable /proc is not evidence of termination.
async function waitForGameExit(alive=gameAlive,pause=delay) {
    for (;;) {
        try { if (!alive()) return; } catch { /* still unknown */ }
        await pause(1000);
    }
}

async function main(command) {
    const stoppedBeforeHandoff=command==='--cancel-prepared';
    if (stoppedBeforeHandoff) command='--panel';
    const controller = require('./controller');
    const policy = JSON.parse(fs.readFileSync('/opt/rust-france/policy.json','utf8'));
    if (process.getuid()===0) throw Error('pilot-environment');
    reports=require('./startup-history').resume(root,kit);
    controller.profile(process.env);
    controller.checkPolicy(policy,process.env);
    const panel=require('./panel').configure(policy,process.env,os.hostname(),command);
    const latch=state(), file=dir+'/runtime.jsonl';
    const recovery=require('./recovery').session(root,panel);
    const original=recovery.latch();
    let interruptedStart=true;
    if (fs.lstatSync(file,{throwIfNoEntry:false})) {
        regular(file,1024*1024);
        fs.renameSync(file,file+'.previous');
    }
    const fd=fs.openSync(file,'wx',0o600);
    const log = row => {
        if (row.phase==='runtime-failed' || row.phase==='runtime-ready') interruptedStart=false;
        fs.writeSync(fd,JSON.stringify({utc:new Date().toISOString(),...row})+'\n');
        fs.fsyncSync(fd);
        if (row.phase!=='runtime-ready') reports.record(row);
    };
    let current, ready=false, cancelled=false, done, buffer=process.env.RF_STOP_PREFIX || '';
    delete process.env.RF_STOP_PREFIX;
    delete panel.env.RF_STOP_PREFIX;
    const cancelledPromise=new Promise(resolve => { done=resolve; });
    function cancel() {
        ready=false;
        cancelled=true;
        current?.stop();
        done();
    }
    if (stoppedBeforeHandoff) cancel();
    process.on('SIGINT',cancel);
    process.on('SIGTERM',cancel);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data',text => {
        const lines=(buffer+text).split('\n');
        buffer=lines.pop();
        if (buffer.length>8192) buffer='[oversize]';
        for (const line of lines) {
            if (line.trim()==='quit') cancel();
            else if (ready && line.length<=8192) current.forward(line);
        }
    });
    const server=net.createServer(socket => {
        socket.on('error',()=>{});
        try { socket.end(ready && current.running() ? 'ok' : 'closed'); }
        catch { socket.destroy(); }
    });
    try {
        await new Promise((resolve,reject) => {
            server.once('error',reject);
            server.listen(healthSocket,resolve);
        });
        const resumed=kit+'/resumed';
        if (fs.lstatSync(resumed,{throwIfNoEntry:false})) {
            if (regular(resumed,64).size!==64) throw Error('resume-proof-changed');
            recovery.checkBeforeLaunch(fs.readFileSync(resumed,'utf8'));
        } else recovery.checkBeforeLaunch();
        const initialWorld=recovery.baseline();
        let repairProof;
        // Drain signals and input queued during synchronous save verification.
        await new Promise(resolve=>setImmediate(resolve));
        const pin=getPin();
        const required=panel.required;
        function unchanged() {
            const s=state();
            if (s.ino!==latch.ino || s.dev!==latch.dev ||
                JSON.stringify(getPin())!==JSON.stringify(pin)) throw Error('guard-state-changed');
        }
        await supervise({
            log, launch:attempt=>{
                if (attempt===2) {
                    unchanged();
                    recovery.confirmRepair(repairProof);
                }
                return current=launch(panel,attempt===1 && panel.fresh,
                    pin.tag,required,(phase,elapsed_ms)=>log({phase,attempt,elapsed_ms,tag:pin.tag}));
            },
            cancelled:()=>cancelled, cancellation:cancelledPromise,
            pause:()=>delay(5000), probe:()=>runtime.probe(pin.tag,required,15000,panel.env,true),
            repair:()=>{
                unchanged();
                if (gameAlive()) throw Error('rust-still-running');
                repairProof=recovery.repairCheckpoint(initialWorld);
                restore(pin,log);
            },
            ready:(attempt,verified)=>{
                unchanged();
                const report=panel.diagnostic ? current.report(verified) : undefined;
                const success={phase:'runtime-ready',attempt,tag:pin.tag,build:pin.build,witnesses:report,
                    method:verified===undefined?'early':'rcon'};
                log(success);
                fs.unlinkSync(dir+'/pending');
                const d=fs.openSync(dir,fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
                try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
                ready=true;
                current.pluginEvidence(verified);
                reports.record(success);
                if (report) {
                    console.log('Rust-France | Oxide '+pin.tag+' active | startup attempt '+attempt+'/2');
                    if (report.total) console.log('Rust-France | '+(report.seen===report.total?'':'WARNING | ')+
                        (panel.observeAll?'plugins observed / source files ':'reference plugins observed ')+report.seen+'/'+report.total);
                }
                console.log('Rust-France: runtime confirmed.');
            }
        });
        if (cancelled && !current) {
            unchanged();
            regular('/tmp/rf-preparing/prepared',4096);
            const {latch,before}=JSON.parse(fs.readFileSync('/tmp/rf-preparing/prepared','utf8'));
            if (gameAlive() || original!==latch || before!==initialWorld) throw Error('guard-state-changed');
            if (recovery.allow('prelaunch-interrupted',original,initialWorld))
                console.log('Rust-France | Stopped before Rust | recovery possible on next start.');
            else console.error('Rust-France | Automatic recovery could not be confirmed.');
        }
        if (current) {
            await Promise.race([current.exit,cancelledPromise]);
            ready=false;
            if (!await current.stopped()) throw Error('stop-unconfirmed');
            if (!cancelled) throw Error('unexpected-exit');
            // Only a clean operator stop before readiness may permit another START.
            if (interruptedStart && current.evidence().confirmed) {
                unchanged();
                if (recovery.allow('clean-startup-stop',original,recovery.afterStop(initialWorld)))
                    console.log('Rust-France | Clean shutdown | recovery possible on next start.');
            }
        }
        if (cancelled) reports.record({phase:'runtime-cancelled'});
    } catch (err) {
        ready=false;
        current?.stop();
        const reason=steam.safeReason(err);
        try { log({phase:'runtime-blocked',reason}); } catch { console.error('Rust-France: log unavailable.'); }
        console.error('Rust-France: runtime blocked.');
        await cancelledPromise;
        if (current && (reason==='stop-unconfirmed' || !await current.stopped().catch(()=>false))) {
            // Never replace files or start again. Keep the supervisor attached
            // to a live game so container teardown cannot interrupt a save.
            console.error('Rust-France: shutdown unconfirmed, operator intervention required.');
            process.exitCode=1;
            await waitForGameExit();
        }
    } finally {
        server.close();
        fs.closeSync(fd);
        process.stdin.pause();
    }
}
function health() {
    process.exitCode=1;
    const socket=net.createConnection(healthSocket);
    socket.setTimeout(1500,()=>socket.destroy());
    let reply='';
    socket.on('error',()=>{process.exitCode=1;});
    socket.on('data',chunk=>{
        reply+=String(chunk);
        if (reply.length>2) socket.destroy();
    });
    socket.on('end',()=>{ if (reply==='ok' && !socket.destroyed) process.exitCode=0; });
}
if (require.main===module) {
    if (process.argv[2]==='--health') health();
    else main(process.argv[2]).catch(e=>{
        reports?.record({phase:'runtime-blocked',reason:steam.safeReason(e)});
        console.error('Rust-France: launch refused ('+steam.safeReason(e)+').');
        process.exitCode=1;
    });
}
module.exports={supervise,stopGate,waitForGameExit};
