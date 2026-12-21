'use strict';
// Linux only. The caller owns the entrypoint's volume lock. Never follow a volume
// symlink, traverse a foreign subtree or remove a directory recursively.
const fs = require('node:fs');
const {randomBytes} = require('node:crypto');
const C = fs.constants;
const READ = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
const DAY = 86400000;
const LIMIT = 50 * 1024 * 1024;
const JSON_MAX = 96 * 1024, TXT_MAX = 16 * 1024;
const {identity}=require('./startup-report');
const SIGNATURE = 'Rust-France | RC05 | ';
const LEGACY = 'Rust-France | RC04 | ';
const SCHEMA = 'rust-france/startup-v1';
const marker = id => JSON.stringify({schema:SCHEMA,id}).slice(0,-1)+',"events":[';
const stamp = date => date.toISOString().replace('T','_').replace(/[:.]/g,'-');
function newId(date) { return stamp(date)+'_'+randomBytes(8).toString('hex'); }
function timestamp(id) {
    if (typeof id!=='string' || !/^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-\d{3}Z_[a-f0-9]{16}$/.test(id)) return NaN;
    const time = Date.parse(id.slice(0,10)+'T'+id.slice(11,19).replaceAll('-',':')+'.'+id.slice(20,24));
    return Number.isFinite(time) && stamp(new Date(time))===id.slice(0,24) ? time : NaN;
}
function ensure(ok) { if (!ok) throw Error('startup-storage'); }
const direct = fd => '/proc/self/fd/'+fd;
function directory(path, init, fn) {
    if (init) {
        try { fs.mkdirSync(path,{mode:0o700}); }
        catch (err) { if (err.code!=='EEXIST') throw err; }
    }
    const fd = fs.openSync(path,READ | C.O_DIRECTORY);
    try { return fn(direct(fd),fs.fstatSync(fd)); }
    finally { fs.closeSync(fd); }
}
function tree(root, init, fn) {
    return directory(root,false,(volume,base)=>{
        // Leave blocks and inodes for mandatory recovery records, even before mkdir.
        const space=fs.statfsSync(volume);
        ensure(space.bavail*space.bsize>=8*1024*1024 && (!space.files || space.ffree>=128));
        return directory(volume+'/logs',init,(logs,parent)=>{
            ensure(base.dev===parent.dev);
            return directory(logs+'/startup',init,(out,s)=>{
                ensure(s.dev===base.dev && s.uid===process.getuid());
                return directory(out+'/history',init,(history,h)=>{
                    ensure(h.dev===base.dev && h.uid===s.uid);
                    return fn(out,history,h.dev);
                });
            });
        });
    });
}
// Read a small header before replacing/removing an existing object. An unexpected
// file, symlink, pipe, extra hardlink or non-project payload is never adopted.
function owned(path, dev, max, prefix, optional=false) {
    const s = fs.lstatSync(path,{throwIfNoEntry:false});
    if (optional && !s) return;
    ensure(s && s.isFile() && s.dev===dev && s.uid===process.getuid() && s.nlink===1 && s.size<=max);
    const fd=fs.openSync(path,READ);
    try {
        const f=fs.fstatSync(fd);
        ensure(s.dev===f.dev && s.ino===f.ino && f.nlink===1 && f.size===s.size);
        const header=Buffer.alloc(160);
        const n=fs.readSync(fd,header,0,header.length,0);
        const data=header.subarray(0,n).toString('utf8');
        // Older reports used the same schema and identifier with a different text prefix.
        const actual=prefix.startsWith(SIGNATURE) && data.startsWith(LEGACY)
            ? LEGACY+prefix.slice(SIGNATURE.length) : prefix;
        ensure(data.startsWith(actual));
        if (prefix===SIGNATURE) ensure(Number.isFinite(timestamp(data.split('\n',1)[0].slice(actual.length))));
        return s;
    } finally { fs.closeSync(fd); }
}
function replace(base,name,dev,data,max,prefix) {
    const file=base+'/'+name, tmp=base+'/.rf-'+randomBytes(12).toString('hex')+'.tmp';
    ensure(Buffer.byteLength(data)<=max && data.startsWith(prefix));
    owned(file,dev,max,prefix,true);
    const fd=fs.openSync(tmp,'wx',0o600);
    let renamed=false;
    try {
        fs.writeFileSync(fd,data);
        fs.fsyncSync(fd);
        fs.renameSync(tmp,file);
        renamed=true;
    } finally {
        try { if (!renamed) fs.unlinkSync(tmp); }
        finally { fs.closeSync(fd); }
    }
}
function entries(folder,max) {
    const dir=fs.opendirSync(folder);
    const names=[];
    try {
        let item;
        while ((item=dir.readSync())) {
            ensure(names.length<max);
            names.push(item.name);
        }
    } finally { dir.closeSync(); }
    return names;
}
function inspect(history,dev,id,remove=false) {
    const path=history+'/'+id;
    const size=directory(path,false,(folder,d)=>{
        ensure(d.dev===dev && d.uid===process.getuid());
        const names=entries(folder,2);
        ensure(names.length===2 && names.includes('rapport.txt') && names.includes('diagnostic.json'));
        const json=folder+'/diagnostic.json', txt=folder+'/rapport.txt';
        const a=owned(json,dev,JSON_MAX,marker(id));
        const b=owned(txt,dev,TXT_MAX,SIGNATURE+id+'\n');
        if (remove) {
            fs.unlinkSync(json);
            fs.unlinkSync(txt);
        }
        return a.size+b.size;
    });
    if (remove) fs.rmdirSync(path);
    return size;
}
function rotate(history,dev,now,limit) {
    const records=[];
    let used=0;
    const names=entries(history,4096);
    for (const id of names) {
        const time=timestamp(id);
        if (!Number.isFinite(time)) continue;
        let size;
        try { size=inspect(history,dev,id); }
        catch { continue; } // Leave foreign or incomplete sets untouched.
        used+=size;
        records.push({id,time,size});
    }
    const allowance=limit-JSON_MAX-3*TXT_MAX; // new history plus both summaries
    let count=names.length;
    for (const r of records.sort((a,b)=>a.time-b.time)) {
        if (now-r.time<30*DAY && used<=allowance && (count<4096 || names.length!==records.length)) break;
        inspect(history,dev,r.id,true);
        used-=r.size;
        count--;
    }
    ensure(count<4096 && used<=allowance);
}

function create(root,date=new Date(),limit=LIMIT) {
    const id=newId(date);
    tree(root,true,(_,history,dev)=>{
        rotate(history,dev,date.getTime(),limit);
        fs.mkdirSync(history+'/'+id,{mode:0o700});
    });
    return id;
}
function save(root,id,events,report) {
    ensure(Number.isFinite(timestamp(id)));
    // Version 1.0.0 and older builds expect this exact prefix when rotating history.
    // Pretty-print the events only. Near the byte limit prefer the complete compact record.
    const pretty=JSON.stringify(events,null,2);
    let data=marker(id)+pretty.slice(1)+',\n  "image": '+JSON.stringify(identity.image)+
        ',\n  "recipe": '+JSON.stringify(identity.recipe)+'\n}\n';
    if (Buffer.byteLength(data)>JSON_MAX)
        data=JSON.stringify({schema:SCHEMA,id,events,...identity})+'\n';
    tree(root,false,(out,history,dev)=>{
        directory(history+'/'+id,false,(folder,d)=>{
            ensure(d.dev===dev && d.uid===process.getuid());
            replace(folder,'diagnostic.json',dev,data,JSON_MAX,marker(id));
            replace(folder,'rapport.txt',dev,report.text,TXT_MAX,SIGNATURE+id+'\n');
        });
        replace(out,'dernier-demarrage.txt',dev,report.text,TXT_MAX,SIGNATURE);
        if (report.incident) replace(out,'dernier-incident.txt',dev,report.text,TXT_MAX,SIGNATURE);
    });
}
module.exports={create,save,timestamp,directory,READ,JSON_MAX};
