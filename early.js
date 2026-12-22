'use strict';

// A wrapper chunk can split the echoed command line at any byte. Reserve control
// text even inside a longer argument. Do not edit messages in the live console.
const controls=[
    'Connected to RCON.', 'Server startup complete', 'WebSocket RCON Started on ', 'Asset Warmup (',
    'Main game process exited with code ', 'IOException: Sharing violation',
    '[CrashSessionMarker]', 'Loading Oxide Core ', 'Loaded extension ', 'Unloaded extension ',
    'Loaded plugin ', 'Unloaded plugin ',
    "Success! App '258550'", "Error! App '258550'", 'Done updating uMod!', 'Starting Rust',
    'SteamServer Connected', 'Rust-France: runtime ', 'Rust-France: Oxide confirmed before RCON.',
    'Rust-France | Steam OK |', 'Rust-France | Oxide ',
    '[Rust-France] Starting Docker image', '[Rust-France] SteamCMD',
    '[Rust-France] Oxide', '[Rust-France] Preparation completed',
    '[Rust-France] Next step', 'Rust-France: preparation stopped', 'Rust-France: preparation blocked',
    // Keep rejecting control strings accepted by monitoring tools for older images.
    'Rust-France: Oxide confirme avant RCON.', '[Rust-France] Initialisation de l’image',
    '[Rust-France] Préparation terminée'
];
function reservedConsoleText(value) {
    // Keep literal line breaks and tabs in ordinary descriptions.
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\r(?!\n)/.test(value) ||
        controls.some(token=>value.includes(token));
}

// Only the current wrapper's stdout. Never replay a previous Oxide logfile.
// Drop an oversize line in full (including its suffix), without filtering stdout.
function frameLines(emit) {
    const line=Buffer.alloc(16384);
    let used=0, drop=false;
    return data=>{
        for (let from=0; from<data.length;) {
            const lf=data.indexOf(10,from);
            const end=lf<0 ? data.length : lf;
            if (used+end-from>line.length) drop=true;
            if (!drop) used+=data.copy(line,used,from,end);
            if (lf<0) return;
            if (!drop) emit(line.toString('utf8',0,used).replace(/\r$/,''));
            used=0;
            drop=false;
            from=end+1;
        }
    };
}

function connected(line) {
    return line==='Connected to RCON.' ||
        line==='Connected to RCON. Generating the map now. Please wait until the server status switches to "Running".';
}

function detector(tag,required,notify,witnesses=[],observeAll=false) {
    const tracked=new Set([...required,...witnesses]);
    const loaded=new Set();
    let marker=false, vanilla=false, conflict=false, core=false, csharp=false;
    let extension=false, confirmed=false, closed=false, uncertain=false, rcon=false;
    const prefix='[CrashSessionMarker]';
    const author=' by Oxide Team and Contributors';
    const rustPlugin='Loaded plugin Rust v'+tag+author;
    const rustExtension='Loaded extension Rust v'+tag+author;
    function contradictsFramework(line) {
        if (/^Loaded plugin Rust v\d/.test(line)) return line!==rustPlugin;
        if (/^Loaded extension Rust v\d/.test(line)) return line!==rustExtension;
        if (line.startsWith(prefix)) {
            try {
                const tags=JSON.parse(line.slice(prefix.length))?.Tags;
                return tags?.modded==='false' || tags?.modded===false ||
                    (tags?.mod_framework!==undefined && tags.mod_framework!=='oxide');
            } catch { return false; }
        }
        return false;
    }
    function observe(line) {
        // The two gate signals may arrive in either order. Stop counting witnesses
        // at startup complete, but accept a contradiction until both have arrived.
        if (closed && rcon) return;
        if (connected(line)) rcon=true;
        if (/^Unloaded (?:plugin Rust|extension (?:Rust|CSharp))(?:$| v\d)/.test(line))
            conflict=true;
        if (confirmed) {
            if (conflict || contradictsFramework(line)) {
                // A previous positive observation can never become evidence of
                // vanilla. Require an independent probe without authorizing repair.
                confirmed=false;
                conflict=uncertain=true;
                loaded.clear();
                notify('runtime-uncertain');
                return;
            }
            if (line==='Server startup complete') closed=true;
            if (closed || (!tracked.size && !observeAll)) return;
            const match=/^(Loaded|Unloaded) plugin (.{1,180}?) v\d+(?:\.\d+){1,3} by .+$/.exec(line);
            if (match && (tracked.has(match[2]) || (observeAll && !['Unity','Rust'].includes(match[2]) && loaded.size<4096))) {
                if (match[1]==='Loaded') loaded.add(match[2]);
                else loaded.delete(match[2]);
            }
            return;
        }
        if (uncertain) {
            // The early window has closed. Contrary evidence can still veto a repair.
            if (line==='Server startup complete') { closed=true; return; }
            if (/^(?:Loading Oxide Core |Loaded extension (?:Rust|CSharp) |Loaded plugin Rust v)/.test(line))
                conflict=true;
            if (line.startsWith(prefix)) {
                try {
                    const tags=JSON.parse(line.slice(prefix.length))?.Tags;
                    if (tags?.modded!=='false' || tags?.mod_framework) conflict=true;
                } catch { conflict=true; }
            }
            return;
        }
        if (/^Asset Warmup \(\d+\/\d+\)$|^WebSocket RCON Started on /.test(line) ||
            connected(line) || line==='Server startup complete') {
            uncertain=true;
            closed=line==='Server startup complete';
            notify('runtime-uncertain');
            return;
        }
        if (line.startsWith(prefix)) {
            let tags;
            try { tags=JSON.parse(line.slice(prefix.length))?.Tags; }
            catch { return; }
            if (tags?.scene==='Bootstrap' || tags?.scene==='AssetScene-bootstrap') {
                if (tags.modded==='true' && tags.mod_framework==='oxide') marker=true;
                else if (tags.modded==='false' && !tags.mod_framework) vanilla=true;
                else conflict=true;
            }
        } else if (line.startsWith('Loading Oxide Core ')) {
            if (marker && !core && /^Loading Oxide Core v\d+\.\d+\.\d+\.\.\.$/.test(line)) core=true;
            else conflict=true;
        } else if (line.startsWith('Loaded extension CSharp ')) {
            if (core && /^Loaded extension CSharp v\d+\.\d+\.\d+ by Oxide Team and Contributors$/.test(line)) csharp=true;
            else conflict=true;
        } else if (line.startsWith('Loaded extension Rust ')) {
            if (csharp && line===rustExtension) extension=true;
            else conflict=true;
        } else if (line.startsWith('Loaded plugin Rust v')) {
            if (extension && !conflict && !vanilla && line===rustPlugin) {
                confirmed=true;
                notify('runtime-early');
            } else conflict=true;
        }
    }
    return {
        observe,
        seen:()=>observeAll ? [...loaded] : witnesses.filter(name=>loaded.has(name)),
        result:()=>({confirmed,plugins:required.every(name=>loaded.has(name)),
                     vanilla:vanilla && !marker && !conflict})
    };
}
module.exports={frameLines,connected,detector,reservedConsoleText};
