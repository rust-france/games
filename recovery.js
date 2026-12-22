'use strict';
// A pending attempt is never assumed stale. Only the previous owner can grant one
// more preparation. The entrypoint holds an exclusive flock on the volume for life.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');

const exists=p=>fs.lstatSync(p,{throwIfNoEntry:false})!==undefined;
const network=/^(?:oxide-api-http-(?:429|5\d\d)|oxide-(?:api-curl|fetch)-(?:6|7|18|28|52|56)(?:-http-\d{3})?)$/;
const allowed=reason=>typeof reason==='string' && (network.test(reason) ||
    ['clean-startup-stop','steam-interrupted','prelaunch-interrupted'].includes(reason));
const flags=fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;

function syncDirectory(dir) {
    const fd=fs.openSync(dir,fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function inheritedLock(root) {
    // Match the descriptor inherited from Bash. A standalone diagnostic has no lease.
    try {
        const a=fs.fstatSync(9,{bigint:true}), b=fs.statSync(root,{bigint:true});
        return a.isDirectory() && a.ino===b.ino && a.dev===b.dev;
    } catch { return false; }
}

function fingerprint(p,hash) {
    const fd=fs.openSync(p,flags);
    try {
        const info=()=>{
            const s=fs.fstatSync(fd,{bigint:true});
            if (!s.isFile() || s.nlink!==1n || !s.size || s.size>4096n*1024n*1024n)
                throw Error('resume-world-unsafe');
            return [s.ino,s.ctimeNs,s.mtimeNs,s.size].join('/');
        };
        const before=info();
        if (!hash) return before;
        const h=crypto.createHash('sha256'),buf=Buffer.alloc(256*1024);
        for (;;) {
            const n=fs.readSync(fd,buf,0,buf.length,null);
            if (!n) break;
            h.update(buf.subarray(0,n));
        }
        if (info()!==before) throw Error('resume-world-changed');
        return before+'/'+h.digest('hex');
    } finally { fs.closeSync(fd); }
}

function world(root,panel,hash) {
    if (!panel.recovery) throw Error('resume-map-unknown');
    const save=panel.world(path.join(root,'server'),true);
    if (!save) {
        const folder=path.join(root,'server',panel.recovery.identity);
        if (exists(folder) && fs.readdirSync(folder).some(n=>/\.sav(?:\.|$)|\.map$/i.test(n)))
            throw Error('resume-world-ambiguous');
        return {profile:panel.recovery,empty:true};
    }
    const map=save.slice(0,-4)+'.map';
    return {profile:panel.recovery,name:path.basename(save),
        save:fingerprint(save,hash),map:fingerprint(map,hash)};
}

// No full-file reads on the ordinary path. An ineligible world still gets
// normal panel preflight, but can never confer authority for a later retry.
function baseline(root,panel) {
    try { return JSON.stringify(world(root,panel,false)); } catch { return null; }
}

function latchInfo(dir) {
    const s=fs.lstatSync(path.join(dir,'pending'),{bigint:true});
    if (!s.isFile() || s.nlink!==1n || s.size!==0n || (s.mode&0o077n) || s.uid!==BigInt(process.getuid()))
        throw Error('resume-marker-unsafe');
    return s;
}
const stamp=s=>[s.ino,s.ctimeNs].join('/');
const latch=dir=>stamp(latchInfo(dir));

// A permissions refresh can change ctime even when chmod repeats the same mode.
// Never relax inode, last write, size or content. Ignore ctime only across boots
// after a network failure. Keep the v1 receipt readable in both directions.
function sameFile(previous,current) {
    if (typeof previous!=='string' || !/^\d+\/\d+\/\d+\/\d+\/[a-f0-9]{64}$/.test(previous)) return false;
    const a=previous.split('/'), b=current.split('/');
    return a[0]===b[0] && a[2]===b[2] && a[3]===b[3] && a[4]===b[4];
}
function sameMarker(previous,s) {
    if (typeof previous!=='string' || !/^\d+\/\d+$/.test(previous)) return false;
    const [inode,time]=previous.split('/');
    // Reject a recycled inode or a rewritten marker. No birth time means
    // continuity cannot be established after a change to the marker itself.
    return inode===String(s.ino) && s.birthtimeNs>0n && s.birthtimeNs<=BigInt(time) && s.mtimeNs<=BigInt(time);
}
function verifyWorld(old,current,relax) {
    if (JSON.stringify(old)===JSON.stringify(current)) return;
    if (!relax) throw Error('resume-mismatch');
    if (!old || JSON.stringify(old.profile)!==JSON.stringify(current.profile)) throw Error('resume-profile');
    if (Object.keys(old).sort().join('/')!==Object.keys(current).sort().join('/')) throw Error('resume-world-changed');
    if (old.empty || current.empty || old.name!==current.name) throw Error('resume-world-changed');
    if (!sameFile(old.save,current.save)) throw Error('resume-save-changed');
    if (!sameFile(old.map,current.map)) throw Error('resume-map-changed');
}

function session(root,panel,held=inheritedLock(root)) {
    const dir=path.join(root,'.rust-france'), pending=path.join(dir,'pending');
    const ticket=path.join(dir,'resume.json'), spent=path.join(dir,'resume-spent.json');

    let consumed=false, proof, source, owned;
    function validate(file,expected) {
        if (!held) throw Error('resume-lock');
        const fd=fs.openSync(file,flags);
        let rec;
        try {
            const s=fs.fstatSync(fd,{bigint:true});
            if (!s.isFile() || s.nlink!==1n || s.size>4096n || (s.mode&0o077n) || s.uid!==BigInt(process.getuid()))
                throw Error('resume-record');
            const buf=Buffer.alloc(4097);
            if (fs.readSync(fd,buf,0,buf.length,0)!==Number(s.size)) throw Error('resume-record');
            const now=fs.lstatSync(file,{bigint:true});
            if (now.ino!==s.ino || now.dev!==s.dev || now.ctimeNs!==s.ctimeNs) throw Error('resume-record');
            try { rec=JSON.parse(buf.toString('utf8',0,Number(s.size))); }
            catch { throw Error('resume-record'); }
        } finally { fs.closeSync(fd); }
        if (rec?.version!==1 || !allowed(rec.reason)) throw Error('resume-record');
        const relax=network.test(rec.reason);
        const marker=latchInfo(dir);
        if (rec.latch!==stamp(marker) && !(relax && sameMarker(rec.latch,marker))) throw Error('resume-marker-changed');
        const before=baseline(root,panel);
        const current=world(root,panel,true);
        if (!before || before!==baseline(root,panel)) throw Error('resume-world-changed');
        verifyWorld(rec.world,current,relax);
        if (stamp(marker)!==latch(dir)) throw Error('resume-marker-changed');
        // Pin this boot's exact state (including ctime) across the process handoff.
        const digest=crypto.createHash('sha256').update(JSON.stringify([rec,stamp(marker),current])).digest('hex');
        if (expected!==undefined && digest!==expected) throw Error('resume-proof-changed');
        return {reason:rec.reason,digest};
    }

    function begin() {
        if (!held) throw Error(exists(pending) ? 'previous-attempt-pending-lock' : 'resume-lock');
        let fd;
        if (exists(ticket) && !exists(pending)) throw Error('resume-orphan');
        try { fd=fs.openSync(pending,'wx',0o600); }
        catch (err) {
            if (err.code!=='EEXIST') throw err;
            if (exists(spent)) throw Error('previous-attempt-pending-spent');
            if (!exists(ticket)) throw Error('previous-attempt-pending-no-ticket');
            try {
                const checked=validate(ticket);
                source=checked.reason;
                proof=checked.digest;
            } catch (e) {
                const detail=/^resume-[a-z-]+$/.test(e.message) ? e.message.slice(7) :
                    e.code==='ENOENT' ? 'missing' : 'unsafe';
                throw Error('previous-attempt-pending-'+detail);
            }
            // Consume before starting any command. Keep pending through runtime-ready.
            fs.renameSync(ticket,spent);
            consumed=true;
            syncDirectory(dir);
            owned=latch(dir);
            return source;
        }
        fs.closeSync(fd);
        if (exists(spent)) fs.renameSync(spent,path.join(dir,'previous-resume.json'));
        syncDirectory(dir);
        consumed=false;
        source=proof=undefined;
        owned=latch(dir);
        return null;
    }

    // Only the active controller can finish an unsuccessful preparation. Seal
    // this option before the first live Oxide write, even if that write fails.
    function seal() { owned=undefined; }

    function releaseBeforeInstall() {
        if (!held || !owned || exists(ticket) || owned!==latch(dir)) return false;
        if (consumed) {
            // Preserve the original cross-boot restrictions. Never issue a new
            // ticket for a changed world or replace an unrelated receipt.
            validate(spent,proof);
            if (exists(ticket) || owned!==latch(dir)) return false;
            fs.renameSync(spent,ticket);
        } else {
            if (exists(spent)) return false;
            fs.unlinkSync(pending);
        }
        seal();
        syncDirectory(dir);
        return true;
    }

    // Only the save may rotate on quit. A newly generated map needs an
    // initially empty world and the complete pair at stop.
    function afterStop(initial) {
        const after=baseline(root,panel);
        if (!initial || !after) return null;
        const a=JSON.parse(initial), b=JSON.parse(after);
        if (b.empty || JSON.stringify(a.profile)!==JSON.stringify(b.profile)) return null;
        return a.empty || (a.name===b.name && a.map===b.map) ? after : null;
    }

    // Same-boot repairs do not consume a cross-boot ticket. Require continuity
    // across quit, then bind BOTH files to this specific stopped world. A custom
    // map or ambiguous baseline never proves that an automatic retry is safe.
    function repairCheckpoint(initial) {
        const after=afterStop(initial);
        if (!after) throw Error('resume-world-unsafe');
        const proof=JSON.stringify(world(root,panel,true));
        if (after!==baseline(root,panel)) throw Error('resume-world-changed');
        return proof;
    }

    function confirmRepair(proof) {
        if (!proof || proof!==JSON.stringify(world(root,panel,true)))
            throw Error('resume-world-changed');
    }

    function allow(reason,expectedLatch,initial) {
        if (!held || consumed || !allowed(reason) || exists(ticket) || exists(spent) || !initial ||
            latch(dir)!==expectedLatch || initial!==baseline(root,panel)) return false;
        const record={version:1,reason,latch:expectedLatch,world:world(root,panel,true)};
        if (initial!==baseline(root,panel) || latch(dir)!==expectedLatch) return false;
        fs.writeFileSync(ticket,JSON.stringify(record),{mode:0o600,flag:'wx',flush:true});
        syncDirectory(dir);
        return true;
    }

    function checkBeforeLaunch(expected=false) {
        if (exists(ticket)) throw Error('resume-not-consumed');
        if (expected || consumed || exists(spent)) {
            if (!exists(spent)) throw Error('resume-missing');
            const bound=typeof expected==='string' ? expected : proof;
            const checked=validate(spent,bound);
            if (network.test(checked.reason) && !bound) throw Error('resume-proof-changed');
            consumed=true;
        }
    }
    return {begin,seal,releaseBeforeInstall,allow,bootProof:()=>proof,afterStop,repairCheckpoint,confirmRepair,checkBeforeLaunch,
        latch:()=>latch(dir),baseline:()=>baseline(root,panel)};
}

module.exports={session,syncDirectory};
