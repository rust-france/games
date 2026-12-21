'use strict';
// A pending attempt is never assumed stale. Only the previous owner can grant one
// more preparation. The entrypoint holds an exclusive flock on the volume for life.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');

const exists=p=>fs.lstatSync(p,{throwIfNoEntry:false})!==undefined;
const allowed=/^(?:clean-startup-stop|steam-interrupted|prelaunch-interrupted|oxide-api-http-(?:429|5\d\d)|oxide-(?:api-curl|fetch)-(?:6|7|18|28|52|56)(?:-http-\d{3})?)$/;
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

function latch(dir) {
    const s=fs.lstatSync(path.join(dir,'pending'),{bigint:true});
    if (!s.isFile() || s.nlink!==1n || s.size!==0n || (s.mode&0o077n) || s.uid!==BigInt(process.getuid()))
        throw Error('previous-attempt-pending');
    return [s.ino,s.ctimeNs].join('/');
}

function session(root,panel,held=inheritedLock(root)) {
    const dir=path.join(root,'.rust-france'), pending=path.join(dir,'pending');
    const ticket=path.join(dir,'resume.json'), spent=path.join(dir,'resume-spent.json');

    let consumed=false;
    function validate(file) {
        if (!held) throw Error('previous-attempt-pending');
        const fd=fs.openSync(file,flags);
        let rec;
        try {
            const s=fs.fstatSync(fd);
            if (!s.isFile() || s.nlink!==1 || s.size>4096 || (s.mode&0o077) || s.uid!==process.getuid())
                throw Error('resume-record');
            const buf=Buffer.alloc(4097);
            if (fs.readSync(fd,buf,0,buf.length,0)!==s.size) throw Error('resume-record');
            rec=JSON.parse(buf.toString('utf8',0,s.size));
        } finally { fs.closeSync(fd); }
        if (rec?.version!==1 || typeof rec.reason!=='string' || !allowed.test(rec.reason) ||
            rec.latch!==latch(dir) || JSON.stringify(rec.world)!==JSON.stringify(world(root,panel,true)))
            throw Error('resume-mismatch');
        return rec.reason;
    }

    function begin() {
        let fd;
        if (exists(ticket) && !exists(pending)) throw Error('resume-orphan');
        try { fd=fs.openSync(pending,'wx',0o600); }
        catch (err) {
            if (err.code!=='EEXIST') throw err;
            if (!exists(ticket) || exists(spent)) throw Error('previous-attempt-pending');
            let reason;
            try { reason=validate(ticket); } catch { throw Error('previous-attempt-pending'); }
            // Consume before starting any command. Keep pending through runtime-ready.
            fs.renameSync(ticket,spent);
            consumed=true;
            syncDirectory(dir);
            return reason;
        }
        fs.closeSync(fd);
        if (exists(spent)) fs.renameSync(spent,path.join(dir,'previous-resume.json'));
        syncDirectory(dir);
        consumed=false;
        return null;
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
        if (consumed || !held || !allowed.test(reason) || exists(spent) || exists(ticket) || !initial ||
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
            validate(spent);
            consumed=true;
        }
    }
    return {begin,allow,afterStop,repairCheckpoint,confirmRepair,checkBeforeLaunch,
        latch:()=>latch(dir),baseline:()=>baseline(root,panel)};
}

module.exports={session,syncDirectory};
