'use strict';
// A passive observer. No state in logs/ is an input to an update, stop or repair.
const fs=require('node:fs');
const {createHash}=require('node:crypto');
const {project,render,DLLS}=require('./startup-report');
const store=require('./startup-store');
const steam=require('./steam');
const scratch='/tmp/rf-boot';
const warning='Rust-France: startup history is incomplete or unavailable.';
const quiet=()=>{};
const disabled=Object.freeze({record:quiet, handoff:quiet, compiler:quiet, plugins:quiet, archive:quiet});
const utc=()=>new Date().toISOString();
function optional(fn) { try { return fn(); } catch { return null; } }

function read(dir,name,max,consume) {
    const fd=fs.openSync(dir+'/'+name,store.READ);
    try {
        const s=fs.fstatSync(fd);
        if (!s.isFile() || s.size>max || s.nlink!==1) throw Error('diagnostic-input');
        const buf=Buffer.alloc(Math.min(s.size,65536));
        let offset=0;
        while (offset<s.size) {
            const n=fs.readSync(fd,buf,0,Math.min(s.size-offset,buf.length),offset);
            if (!n) throw Error('diagnostic-short');
            consume(buf.subarray(0,n));
            offset+=n;
        }
        const end=fs.fstatSync(fd);
        if (end.mtimeMs!==s.mtimeMs || end.size!==s.size) throw Error('diagnostic-changed');
        return s.size;
    } finally { fs.closeSync(fd); }
}
function bytes(dir,name,max) {
    const parts=[];
    read(dir,name,max,chunk=>parts.push(Buffer.from(chunk)));
    return Buffer.concat(parts).toString('utf8');
}
function before(root) {
    return {
        phase:'begin',
        beforeBuild:optional(()=>store.directory(root+'/steamapps',false,dir=>
            steam.parseManifest(bytes(dir,'appmanifest_258550.acf',1024*1024),'public'))),
        beforeOxide:optional(()=>store.directory(root+'/.rust-france',false,dir=>
            JSON.parse(bytes(dir,'last-oxide.json',512)).tag))
    };
}
function fingerprints(root) {
    const files={};
    // Only 14 known basenames. Bound aggregate work, including sparse files.
    let remaining=96*1024**2;
    optional(()=>store.directory(root+'/RustDedicated_Data',false,base=>
        store.directory(base+'/Managed',false,dir=>{
            for (const name of DLLS) {
                try {
                    const hash=createHash('sha256');
                    read(dir,name,Math.min(64*1024**2,remaining),chunk=>{
                        remaining-=chunk.length;
                        hash.update(chunk);
                    });
                    files[name]=hash.digest('hex');
                } catch (e) { files[name]=e.code==='ENOENT' ? 'absent' : 'unknown'; }
            }
        })));
    return files;
}

// Only report plugin identifiers corroborated by a source file. Do not copy
// arbitrary Unity output, plugin messages, authors, arguments or exception text.
function pluginNames(loaded,sources,env) {
    const secrets=Object.entries(env).filter(([k,v])=>v && /pass|secret|token|key|webhook|auth/i.test(k))
        .map(([,v])=>v.toLowerCase());
    const present=new Set(loaded.map(s=>s.replace(/ /g,'').toLowerCase()));
    return sources.filter(name=>/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) &&
        present.has(name.toLowerCase()) && !secrets.some(s=>name.toLowerCase().includes(s)))
        .sort().slice(0,128);
}

function observer(root,id,events,warn) {
    let ended=false, plugins;
    const compiler=new Set();
    function publish() {
        const report=render(id,events);
        const data=events.slice();
        if (plugins) data.push({phase:'plugins',utc:utc(),observed:plugins});
        store.save(root,id,data,report);
    }
    function append(raw) {
        const row=project({utc:utc(),...raw});
        if (row) events.push(row);
        return row;
    }
    function snapshot(point) {
        append({phase:'fingerprint',point,files:fingerprints(root)});
    }
    // Never let an optional I/O or formatting failure affect the mandatory journal.
    function protect(fn) {
        return (...args)=>{
            if (ended) return;
            try { fn(...args); }
            catch { ended=true; warn(); }
        };
    }
    const record=protect(raw=>{
        const row=append(raw);
        if (!row) return;
        if (row.phase==='steam') snapshot('before-steam');
        if (row.phase==='steam-attempt' && row.reason==='ok') snapshot('after-steam');
        if (row.phase==='oxide-installed') snapshot('after-install');
        if (row.phase==='runtime-start') { compiler.clear(); snapshot('before-launch'); }
        if (row.phase==='runtime-failed') snapshot('on-failure');
        if (row.phase==='runtime-repair') snapshot('before-repair');
        if (row.phase==='runtime-installed') snapshot('after-repair');
        publish();
        if (['runtime-ready','runtime-cancelled','runtime-blocked','blocked'].includes(row.phase)) ended=true;
    });
    return {
        record,
        archive:protect(files=>{
            const hashes={};
            for (const name of DLLS) if (files[name]) hashes[name]=files[name].sha256;
            append({phase:'fingerprint',point:'archive',files:hashes});
        }),
        compiler:protect((line,sources=[])=>{
            // Compiler startup exceptions can also appear without a prefix.
            // Classify the unavailable compiler before ordinary per-plugin errors.
            const message=line.replace(/^\[CSharp\] /,'');
            const status=/^Exception while starting compiler\b/i.test(message) ||
                (/^Error while compiling\b/i.test(message) && /\bcompiler couldn't be started\b/i.test(message)) ? 'start-failed' :
                /^Error while compiling\b/i.test(message) ? 'plugin-error' :
                /^\[CSharp\] Started Oxide\.Compiler\b.* successfully$/.test(line) ? 'started' :
                /^\[CSharp\] Failed to download Oxide\.Compiler\b/i.test(line) ? 'download-failed' :
                line.startsWith('[CSharp] ') && /Oxide\.Compiler/i.test(line) && /failed|error|denied/i.test(line) ? 'error' : '';
            if (status && !compiler.has(status)) {
                compiler.add(status);
                // Only the first error per launch. Do not retain compiler arguments,
                // paths or source text, even when they mention a valid filename.
                const name=status==='plugin-error' &&
                    /^Error while compiling ([a-z][a-z0-9_]{0,63})(?:\.cs)?:/i.exec(message)?.[1];
                const plugin=name ? pluginNames([name],sources,process.env)[0] : undefined;
                append({phase:'compiler',status,plugin});
                // At most one write per status per launch, even if every plugin fails.
                publish();
            }
        }),
        plugins:protect((loaded,sources)=>{ plugins=pluginNames(loaded,sources,process.env); }),
        handoff:protect((kit=scratch)=>{
            // Per-container scratch, never the editable report on the game volume.
            const data=JSON.stringify({id,events});
            if (Buffer.byteLength(data)>store.JSON_MAX) throw Error('diagnostic-size');
            store.directory(kit,false,dir=>fs.writeFileSync(dir+'/startup.json',data,{flag:'wx',mode:0o600}));
            ended=true;
        })
    };
}
function once() {
    let warned=false;
    return ()=>{ if (!warned) { warned=true; optional(()=>console.error(warning)); } };
}
function begin(root) {
    const warn=once();
    try {
        const out=observer(root,store.create(root),[],warn);
        out.record(before(root));
        return out;
    } catch { warn(); return disabled; }
}
function resume(root,kit=scratch) {
    const warn=once();
    try {
        const data=store.directory(kit,false,dir=>JSON.parse(bytes(dir,'startup.json',store.JSON_MAX)));
        if (!Number.isFinite(store.timestamp(data.id)) || !Array.isArray(data.events) || data.events.length>96)
            throw Error('diagnostic-handoff');
        const events=data.events.map(project);
        if (events.some(e=>!e || e.phase==='compiler') || events[0]?.phase!=='begin' || events.at(-1)?.phase!=='static-checks-complete')
            throw Error('diagnostic-handoff');
        return observer(root,data.id,events,warn);
    } catch (e) {
        if (e.code!=='ENOENT') warn();
        return disabled;
    }
}
module.exports={begin,resume,pluginNames,fingerprints};
