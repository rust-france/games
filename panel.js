'use strict';
const fs=require('node:fs');
const net=require('node:net');
const os=require('node:os');
const {reservedConsoleText}=require('./early');

// This one conditional is part of both supplied Eggs. Interpret its meaning, never run it.
const mapChoice='$( [ -z ${MAP_URL} ] && printf %s "+server.worldsize \\"{{WORLD_SIZE}}\\" +server.seed \\"{{WORLD_SEED}}\\"" || printf %s "+server.levelurl {{MAP_URL}}" )';
const variable=/^(?:\{\{([A-Z][A-Z_0-9]*)\}\}|\$\{([A-Z][A-Z_0-9]*)\})$/;
const decimal=(v,limit)=>typeof v==='string' && /^[1-9]\d{0,9}$/.test(v) && Number(v)<=limit;

// Split only the template and explicitly supplied additional arguments. Each substituted
// value (including a multiline description) stays one argument, even when it contains quotes.
function words(text) {
    if (text.length>32768 || /[\0\r\n]/.test(text)) throw Error('panel-command');
    const result=[];
    let word='', quoted='', started=false;
    for (const c of text) {
        if (quoted) {
            if (c===quoted) quoted='';
            else word+=c;
        } else if (c==='"' || c==="'") {
            started=true;
            quoted=c;
        } else if (/\s/.test(c)) {
            if (started) result.push(word);
            word='';
            started=false;
        } else {
            started=true;
            word+=c;
        }
    }
    if (quoted) throw Error('panel-quotes');
    if (started) result.push(word);
    return result;
}

function argumentsFor(env) {
    const source=(env.STARTUP||'').trim();
    const map=env.MAP_URL ? '+server.levelurl {{MAP_URL}}' : '+server.worldsize {{WORLD_SIZE}} +server.seed {{WORLD_SEED}}';
    const template=source.replace(mapChoice,map).replaceAll('\\"','"');
    const tokens=words(template);
    if (!['./RustDedicated','RustDedicated','/home/container/RustDedicated'].includes(tokens.shift()))
        throw Error('panel-executable');
    const args=[];
    let extras=false;
    for (const token of tokens) {
        const match=variable.exec(token);
        if (!match) {
            if (/[|;&<>$\x60\\{}]/.test(token)) throw Error('panel-command');
            args.push(token);
            continue;
        }
        const key=match[1]||match[2];
        if (key==='ADDITIONAL_ARGS') {
            if (extras) throw Error('panel-duplicate');
            extras=true;
            const extra=words(env[key]||'');
            if (extra.length && !extra[0].startsWith('+')) throw Error('panel-extra');
            args.push(...extra);
            continue;
        }
        if (key==='RCON_PASS') {
            if (args.at(-1)!=='+rcon.password') throw Error('panel-secret');
            args.push(null);
            continue;
        }
        // Never allow the template to expand unrelated variables from the container.
        if (!/^(?:SERVER_IP|SERVER_PORT|SERVER_URL|SERVER_IMG|SERVER_LOGO|SERVER_IDENTITY|QUERY_PORT|RCON_IP|RCON_PORT|APP_PORT|APP_IP|LISTEN_IP|HOSTNAME|WORLD_SIZE|WORLD_SEED|LEVEL|DESCRIPTION|MAX_PLAYERS|SAVEINTERVAL|MAP_URL|TAGS|FPS_LIMIT|SERVER_TAGS|SERVER_NAME|IDENTITY)$/.test(key))
            throw Error('panel-variable');
        if (typeof env[key]!=='string') throw Error('panel-variable-missing');
        args.push(env[key]);
    }
    if (args.length>256) throw Error('panel-command');
    return args;
}

function settings(args,env,interfaces) {
    const options=new Map();
    for (let i=0;i<args.length;i++) {
        const key=args[i];
        if (['-batchmode','-nographics','-silent-crashes','-disable-thp'].includes(key)) continue;
        if (typeof key!=='string' || !/^\+[a-z][a-z0-9_.]*$/i.test(key) ||
            /^(?:\+exec|\+quit|\+server\.(?:readcfg|writecfg|save)|\+.*(?:token|secret|pass|key))$/i.test(key))
            throw Error('panel-option');
        const name=key.toLowerCase();
        if (options.has(name)) throw Error('panel-duplicate');
        const value=args[++i];
        if (name==='+rcon.password') {
            if (value!==null) throw Error('panel-secret');
        } else if (typeof value!=='string' || /^[+-][a-z]/i.test(value) || value.length>16384)
            throw Error('panel-option-value');
        // Check the final arguments, including literals and ADDITIONAL_ARGS. The game
        // echoes these before RCON, when the wrapper multiplexes both game streams.
        else if (reservedConsoleText(value)) throw Error('panel-console-marker');
        options.set(name,value);
    }
    const value=k=>options.get('+'+k);
    const identity=value('server.identity');
    if (!identity || !/^[a-z0-9_-][a-z0-9_. -]{0,95}$/i.test(identity) || identity.trim()!==identity)
        throw Error('panel-identity');
    const custom=value('server.levelurl');
    let stem;
    if (custom!==undefined) {
        let url;
        try { url=new URL(custom); } catch { throw Error('panel-map-url'); }
        if (url.protocol!=='https:' || url.username || url.password || !url.hostname ||
            value('server.seed')!==undefined || value('server.worldsize')!==undefined)
            throw Error('panel-map-url');
        // A custom map may have an arbitrary save name. Never guess between saves.
        stem=null;
    } else {
        const size=value('server.worldsize'),seed=value('server.seed');
        if ((value('server.level')??'Procedural Map')!=='Procedural Map' ||
            !decimal(size,2147483647) || !decimal(seed,2147483647)) throw Error('panel-world');
        stem='proceduralmap.'+size+'.'+seed+'.';
    }
    if (value('rcon.password')!==null || !['true','1'].includes(value('rcon.web')) ||
        !env.RCON_PASS || !/^[A-Za-z0-9_.~!$&'()*+,;=:@-]{1,256}$/.test(env.RCON_PASS) ||
        /^\.{1,2}$/.test(env.RCON_PASS)) throw Error('panel-rcon');
    for (const key of ['server.port','rcon.port','server.queryport','app.port']) {
        const port=value(key);
        if (port===undefined && ['server.queryport','app.port'].includes(key)) continue;
        if (!decimal(port,65535)) throw Error('panel-port');
    }
    for (const key of ['server.maxplayers','server.saveinterval']) {
        if (value(key)!==undefined && !decimal(value(key),2147483647)) throw Error('panel-number');
    }
    const local=new Set(['127.0.0.1','0.0.0.0']);
    for (const item of Object.values(interfaces).flat()) if (item?.address) local.add(item.address);
    for (const key of ['server.ip','rcon.ip','app.listenip','app.publicip']) {
        const ip=value(key);
        if (ip!==undefined && (!net.isIPv4(ip) || (key!=='app.publicip' && !local.has(ip))))
            throw Error('panel-address');
    }
    // The original wrapper also connects to RCON. Never send its password to an external IP.
    const host=value('rcon.ip')||'127.0.0.1';
    return {identity,stem,host:host==='0.0.0.0'?'127.0.0.1':host,port:value('rcon.port')};
}

function world(server,{identity,stem},allowNew) {
    const folder=server+'/'+identity;
    for (const dir of [server,folder]) {
        const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
        if (!stat && allowNew) return null;
        if (!stat?.isDirectory()) throw Error('world-save-directory');
    }
    const names=fs.readdirSync(folder).filter(n=>stem===null || n.startsWith(stem));
    const active=names.filter(n=>stem===null ? /^.+\.sav$/i.test(n) : /^\d+\.sav$/i.test(n.slice(stem.length)));
    if (names.some(n=>/\.sav\.new$/i.test(n))) throw Error('world-save-incomplete');
    if (!active.length && allowNew && !names.some(n=>/\.sav(?:\.|$)/i.test(n))) return null;
    if (active.length!==1 || names.some(n=>/\.sav(?:\.|$)/i.test(n) && n!==active[0] &&
        !n.startsWith(active[0]+'.'))) throw Error('world-save-ambiguous');
    const file=folder+'/'+active[0];
    const stat=fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink!==1 || !stat.size) throw Error('world-save-incomplete');
    return file;
}

function witnesses(root) {
    // Files and display names can differ. Count loads, never make a plugin mandatory.
    for (const dir of [root+'/oxide',root+'/oxide/plugins']) {
        const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
        if (!stat?.isDirectory()) return [];
    }
    return fs.readdirSync(root+'/oxide/plugins',{withFileTypes:true})
        .filter(f=>f.isFile() && /\.cs$/i.test(f.name)).map(f=>f.name.slice(0,-3));
}

function diagnostic(emit) {
    // Only controlled numeric fields reach the public console. Never pass through exceptions or Steam text.
    let attempt, build;
    return row=>{
        if (!row.phase && row.reason==='ok' && [1,2].includes(row.attempt) && /^[1-9]\d{0,11}$/.test(row.build)) {
            attempt=row.attempt;
            build=row.build;
            emit('Rust-France | Steam OK | build '+build+' | '+(attempt===2?'recovered (2/2)':'1 attempt'));
        }
        if (attempt && row.phase==='oxide-installed' && row.build===build &&
            /^2\.0\.\d{1,7}$/.test(row.tag) && Number.isSafeInteger(row.verified) && row.verified>0)
            emit('Rust-France | Oxide '+row.tag+' | '+row.verified+' files verified');
    };
}

// Time the preparation only. A heartbeat reports elapsed time, never an inferred
// download percentage or output from Steam. It must not keep the process alive.
function progress(emit, clock=performance, timers=globalThis) {
    const started=clock.now();
    const {image}=require('./startup-report').identity;
    const write=text=>emit('[Rust-France] '+text);
    const elapsed=since=>{
        const seconds=Math.floor((clock.now()-since)/1000);
        if (seconds<1) return 'less than 1 s';
        return (seconds>=60 ? Math.floor(seconds/60)+' min ' : '')+(seconds%60)+' s';
    };
    let attempts=0, steamStart, oxideStart;
    write('Starting Docker image '+image);
    return {
        async steam(run) {
            const start=clock.now();
            steamStart??=start;
            const attempt='attempt '+(++attempts)+'/2';
            write('SteamCMD | Checking Rust installation | '+attempt);
            const timer=timers.setInterval(()=>{
                write('SteamCMD in progress... '+elapsed(start)+' | '+attempt);
            },15000);
            try {
                timer.unref();
                return await run();
            } finally { timers.clearInterval(timer); }
        },
        failure(raw) {
            // Share the report's allowlist. Never print raw output, secrets or signed URLs.
            const row=require('./startup-report').project({utc:new Date().toISOString(),...raw});
            if (!row?.attempt) return;
            if (row.phase==='steam-attempt' && raw.retry===true && row.attempt===1) {
                const why=row.reason==='steam-network' ? 'Connection failed' :
                    row.reason==='steam-timeout' ? 'Time limit reached' : 'File validation failed';
                write('SteamCMD | '+why+' | Retrying with validation (2/2)');
            } else if (row.phase==='oxide-request' && !['complete','redirect','interrupted'].includes(row.stage)) {
                write(require('./oxide-network').describeRequest(row));
            } else if (row.phase==='oxide-attempt') {
                const why=row.reason==='oxide-archive-sha256' ? 'ZIP checksum mismatch' :
                    row.reason==='oxide-module-mismatch' ? 'Rust and Oxide versions do not match' :
                    row.reason==='oxide-asset-pending' ? 'Linux archive not available yet' : 'Check failed';
                write('Oxide | attempt '+row.attempt+'/3 | '+why+
                    (row.retry ? ' | Retrying in 15 s' : ' | No further attempts this start'));
            }
        },
        oxide() {
            write('SteamCMD completed in '+elapsed(steamStart));
            oxideStart=clock.now();
            write('Oxide | Checking the latest stable release and verifying the archive... | attempt 1/3');
        },
        retryOxide(attempt) {
            if (attempt===2 || attempt===3) write('Oxide | Checking release and archive | attempt '+attempt+'/3');
        },
        oxideComplete() {
            write('Oxide | Installation and verification completed in '+elapsed(oxideStart));
        },
        complete() {
            write('Preparation completed in '+elapsed(started));
        }
    };
}

function configure(policy,env,_hostname,mode,interfaces=os.networkInterfaces()) {
    if (policy.guard!=='pterodactyl-v1' || policy.schema!==2 ||
        (mode!==undefined && mode!=='--panel')) throw Error('panel-profile');
    const args=argumentsFor(env);
    const config=settings(args,env,interfaces);
    const wrapper={...env,RCON_IP:config.host,RCON_PORT:config.port};
    // ParkerVCP passes the command through /bin/sh. Only fixed non-secret variable
    // names enter that string. Double quotes preserve empty fields and special characters.
    const fields=args.map((value,i)=>{
        const key=value===null ? 'RCON_PASS' : 'RF_ARG_'+i;
        if (value!==null) wrapper[key]=value;
        return '"${'+key+'}"';
    });
    const check=(server,allowNew)=>world(server,config,allowNew);
    // A custom map URL cannot identify a unique on-disk save for automatic recovery.
    const recovery=config.stem===null ? null : {identity:config.identity,stem:config.stem};
    return {command:'./RustDedicated '+fields.join(' '),env:wrapper,diagnostic,
        fresh:true,required:[],witnesses,observeAll:true,world:check,recovery,
        preflight:root=>check(root+'/server',true)};
}
module.exports={configure,progress};
