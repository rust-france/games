'use strict';
// Synthetic inputs only. No live SteamCMD, downloads, game process or RCON.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const steam = require('./steam');
const {release} = require('./oxide-auto');
const {verify} = require('./runtime');
const {detector, frameLines, reservedConsoleText} = require('./early');
const {stopGate} = require('./supervisor');
const {render, project, recipeIdentity} = require('./startup-report');
const policy = require('./policy.json');

const problem = steam.assess(0, steam.SUCCESS + "\nError! App '258550' state is 0x486 after update job.", '');
function runSteam(results) {
    const calls = [], output = [], log = [];
    const result = steam.update(policy.strategy, async validate => {
        calls.push(validate);
        return results[calls.length - 1];
    }, () => '42', line => output.push(line), row => log.push(row));
    return {calls, output, log, result};
}

test('Steam retries 0x486 even on exit code zero and announces success once', async () => {
    const run = runSteam([problem, steam.assess(0, steam.SUCCESS, 'AppID 258550 finished update (BuildID 42)')]);
    assert.equal(await run.result, '42');
    assert.deepEqual(run.calls, [true, true]);
    assert.deepEqual(run.output, [steam.SUCCESS]);
    assert.deepEqual(run.log.map(row => row.reason), ['steam-state-0x486', 'ok']);
});

test('Steam stops after two failed attempts', async () => {
    const run = runSteam([problem, problem]);
    await assert.rejects(run.result, /steam-state-0x486/);
    assert.deepEqual(run.calls, [true, true]);
    assert.deepEqual(run.output, []);
});

test('Steam stops immediately when the disk is full', async () => {
    const run = runSteam([steam.assess(0, steam.CURRENT, 'No space left on device')]);
    await assert.rejects(run.result, /disk-full/);
    assert.deepEqual(run.calls, [true]);
    assert.deepEqual(run.output, []);
});

test('Steam reports no success when the log and manifest disagree', async () => {
    const run = runSteam([steam.assess(0, steam.SUCCESS, 'AppID 258550 finished update (BuildID 43)')]);
    await assert.rejects(run.result, /steam-build-mismatch/);
    assert.deepEqual(run.output, []);
});

const {tag, sha256} = policy.minimum;
const repo = 'https://github.com/OxideMod/Oxide.Rust/releases/';
const name = 'Oxide.Rust-linux.zip';
const asset = {name, state: 'uploaded', size: 1024, digest: 'sha256:' + sha256,
    browser_download_url: repo + 'download/' + tag + '/' + name};
const doc = {draft: false, prerelease: false, tag_name: tag, html_url: repo + 'tag/' + tag, assets: [asset]};

test('Oxide checks the stable release, download origin and digest', () => {
    assert.deepEqual(release(doc, policy.minimum), {tag, sha256, size: asset.size});
    assert.throws(() => release({...doc, prerelease: true}, policy.minimum), /oxide-release-metadata/);
    assert.throws(() => release({...doc, assets: [{...asset, browser_download_url: 'https://example.invalid/'}]},
        policy.minimum), /oxide-asset-metadata/);
    assert.throws(() => release({...doc, assets: [{...asset, digest: 'sha256:' + '0'.repeat(64)}]},
        policy.minimum), /oxide-republished-tag/);
});

test('Oxide rejects releases with missing or duplicate ZIP archives', () => {
    assert.throws(() => release({...doc, assets: []}, policy.minimum), /oxide-asset-pending/);
    assert.throws(() => release({...doc, assets: [asset, asset]}, policy.minimum), /oxide-asset-metadata/);
});

test('Oxide can be confirmed early from fragmented lines without third-party plugins', () => {
    const phases = [];
    const proof = detector(tag, [], phase => phases.push(phase));
    const read = frameLines(proof.observe);
    const lines = [
        '[CrashSessionMarker]{"Tags":{"mod_framework":"oxide","modded":"true","scene":"Bootstrap"}}',
        'Loading Oxide Core v2.0.4157...',
        'Loaded extension CSharp v2.0.4162 by Oxide Team and Contributors',
        'Loaded extension Rust v' + tag + ' by Oxide Team and Contributors',
        'Loaded plugin Rust v' + tag + ' by Oxide Team and Contributors'
    ];
    for (const byte of Buffer.from(lines.join('\r\n') + '\r\n')) read(Buffer.from([byte]));
    assert.equal(proof.result().confirmed, true);
    assert.deepEqual(phases, ['runtime-early']);
});

test('Missing Oxide output proves neither success nor absence', () => {
    const proof = detector(tag, [], () => {});
    proof.observe('Server startup complete');
    assert.equal(proof.result().confirmed, false);
    assert.equal(proof.result().vanilla, false);
});

const rust = 'Protocol: 1234.1';
const oxide = 'Oxide.Rust Version: ' + tag + '\nOxide.Rust Branch: master';
test('An empty plugin list is valid only when no plugins are required', () => {
    const empty = 'No plugins are currently available';
    verify(rust, oxide, empty, tag, []);
    assert.throws(() => verify(rust, oxide, empty, tag, ['Example']), /required-plugins-unconfirmed/);
    assert.throws(() => verify(rust, '', empty, tag, []), /oxide-version-unconfirmed/);
});

test('A compilation error cannot count as a loaded plugin', () => {
    const active = 'Listing 1 plugin:\n1 "Example" (1.0.0) by Test - Example.cs';
    const failed = 'Listing 1 plugin:\n1 Example - Failed to compile: missing reference';
    verify(rust, oxide, active, tag, ['Example']);
    assert.throws(() => verify(rust, oxide, failed, tag, ['Example']), /required-plugins-unconfirmed/);
});

test('The report retains the download failure even when a local compiler starts', () => {
    const id = '2026-01-01_00-00-00-000Z_0123456789abcdef';
    const result = render(id, [
        {utc: '2026-01-01T00:00:01.000Z', phase: 'compiler', status: 'download-failed'},
        {utc: '2026-01-01T00:00:02.000Z', phase: 'compiler', status: 'started'},
        {utc: '2026-01-01T00:00:03.000Z', phase: 'runtime-ready', attempt: 1,
            build: '42', tag, witnesses: {seen: 2, total: 2}}
    ]);
    assert.equal(result.incident, true);
    assert.match(result.text, /STARTUP CONFIRMED WITH WARNINGS/);
    assert.match(result.text, /Oxide\.Compiler download failed.*Oxide\.Compiler started.*2\/2/s);
});

test('Stop requests wait for the startup marker and are forwarded only once', () => {
    let count = 0;
    const gate = stopGate(() => count++);
    gate.request();
    gate.observe('Connected to RCON.');
    gate.observe('chat: Server startup complete');
    assert.equal(count, 0);
    gate.observe('Server startup complete');
    gate.observe('Server startup complete');
    assert.equal(count, 1);
});

test('Steam reports elapsed time and clears the timer after failures and retries', async () => {
    const lines = [];
    let now = 0, tick = null, token, unrefCount = 0;
    const timers = {
        setInterval(fn, ms) {
            assert.equal(tick, null);
            assert.equal(ms, 15000);
            tick = fn;
            token = {unref() { unrefCount++; }};
            return token;
        },
        clearInterval(handle) {
            assert.equal(handle, token);
            tick = null;
        }
    };
    const progress = require('./panel').progress(line => lines.push(line), {now: () => now}, timers);
    const error = Error("Error! App '258550' state is 0x486 after update job.");
    await assert.rejects(progress.steam(async () => {
        now = 15000;
        tick();
        throw error;
    }), error);
    assert.equal(tick, null);
    assert.equal(lines.at(-1), '[Rust-France] SteamCMD in progress... 15 s | attempt 1/2');
    assert.doesNotMatch(lines.join('\n'), /0x486|Steam OK|Done updating uMod!|completed/i);
    const result = await progress.steam(async () => {
        now = 30000;
        tick();
        return '42';
    });
    assert.equal(result, '42');
    assert.equal(tick, null);
    assert.equal(unrefCount, 2);
    assert.equal(lines.filter(line => line.includes('in progress...')).length, 2);
    assert.equal(lines.at(-1), '[Rust-France] SteamCMD in progress... 15 s | attempt 2/2');
    progress.oxide();
    now = 35000;
    progress.oxideComplete();
    progress.complete();
    assert.deepEqual(lines.slice(-4), [
        '[Rust-France] SteamCMD completed in 30 s',
        '[Rust-France] Oxide | Checking the latest stable release and verifying the archive... | attempt 1/3',
        '[Rust-France] Oxide | Installation and verification completed in 5 s',
        '[Rust-France] Preparation completed in 35 s'
    ]);
    for (const line of lines) assert.ok(reservedConsoleText('description ' + line));
    assert.equal(reservedConsoleText('Weekly map rotation and friendly chat'), false);
});

test('Preparation includes the checks and only a confirmed startup gets a total time',()=>{
    const id='2026-01-01_00-00-00-000Z_0123456789abcdef';
    const events=[
        {phase:'begin',utc:'2026-01-01T00:00:00.000Z'},
        {phase:'runtime-start',attempt:1,utc:'2026-01-01T00:00:15.500Z'}
    ];
    assert.doesNotMatch(render(id,events).text,/Total elapsed/);
    events.push({phase:'runtime-ready',attempt:1,tag,build:'42',witnesses:{seen:0,total:0},
        utc:'2026-01-01T00:06:30.000Z'});
    const {incident,text}=render(id,events);
    assert.equal(incident,false);
    assert.match(text,/Preparation before Rust .*15\.500 s/);
    assert.match(text,/Total elapsed .*6 min 30\.000 s/);
    assert.match(text,/No \.cs files/);
});

test('Only known build recipes identify the current or previous release', () => {
    const recipe = 'debian36-no-npm-no-xml';
    assert.deepEqual(recipeIdentity('1.0.3 ' + recipe + '\n'), {image: '1.0.3', recipe});
    assert.deepEqual(recipeIdentity('1.0.2 ' + recipe + '\n'), {image: '1.0.2', recipe});
    assert.deepEqual(recipeIdentity('1.0.1 ' + recipe + '\n'), {image: '1.0.1', recipe});
    assert.deepEqual(recipeIdentity('RC06 ' + recipe + '\n'), {image: '1.0.0', recipe});
    assert.equal(recipeIdentity('1.0.1 ' + recipe + '\nextra').image, 'unqualified');
    assert.equal(recipeIdentity('1.0.1 direct\n').image, 'unqualified');
});

test('Diagnostics exclude arbitrary output, secrets and unverifiable plugin names', () => {
    const id = '2026-01-01_00-00-00-000Z_0123456789abcdef';
    const utc = '2026-01-01T00:00:00.000Z';
    const entries = [
        {phase: 'blocked', utc, reason: 'PrivateExample'},
        {phase: 'steam-attempt', utc, attempt: 1, code: 0, validate: true, reason: 'steam-state-0x486',
            details: ['AppID 258550 update canceled "/PrivateExample/Managed/Assembly-CSharp.dll"']},
        {phase: 'compiler', utc, status: 'plugin-error', plugin: 'Example', message: 'PrivateExample'}
    ];
    const projected = entries.map(project);
    assert.equal(projected[0].reason, 'unknown');
    assert.equal(projected[1].dll, 'Assembly-CSharp.dll');
    assert.doesNotMatch(JSON.stringify(projected), /PrivateExample/);
    const report = render(id, entries);
    assert.equal(report.incident, true);
    assert.doesNotMatch(report.text, /PrivateExample/);
    assert.match(report.text, /Example\.cs/);
    const {pluginNames} = require('./startup-history');
    const names = ['Working', 'Example', 'Invisible', 'PrivateExample'];
    assert.deepEqual(pluginNames(names, ['Working', 'PrivateExample', 'Other'], {RCON_PASS: 'privateexample'}), ['Working']);
});

test('A summary never reports negative or missing preparation times', () => {
    const id = '2026-01-01_00-00-00-000Z_0123456789abcdef';
    const start = {phase: 'begin', utc: '2026-01-01T00:00:01.000Z'};
    const launch = {phase: 'runtime-start', attempt: 1, utc: '2026-01-01T00:00:00.000Z'};
    for (const events of [[launch], [start, launch], [launch, start]]) {
        assert.doesNotMatch(render(id, events).text, /Preparation before Rust|Total elapsed|NaN/);
    }
});

// The store uses Linux directory handles under /proc/self/fd.
test('Existing 1.0.0 reports survive upgrades and rotate at 30 days', {skip: process.platform !== 'linux'}, t => {
    const fs = require('node:fs');
    const {tmpdir} = require('node:os');
    const {join} = require('node:path');
    const store = require('./startup-store');
    const root = fs.mkdtempSync(join(tmpdir(), 'rust-startup-test-'));
    const output = join(root, 'logs', 'startup');
    const history = join(output, 'history');
    const latest = join(output, 'dernier-demarrage.txt');
    const incident = join(output, 'dernier-incident.txt');
    const old = '2026-01-01_00-00-00-000Z_0123456789abcdef';
    const oldText = 'Rust-France | RC05 | ' + old + '\n';
    const folder = join(history, old);
    const folders = [folder];
    t.after(() => {
        for (const dir of folders) {
            for (const name of ['diagnostic.json', 'rapport.txt']) {
                const file = join(dir, name);
                if (fs.existsSync(file)) fs.unlinkSync(file);
            }
            if (fs.existsSync(dir)) fs.rmdirSync(dir);
        }
        for (const file of [latest, incident]) if (fs.existsSync(file)) fs.unlinkSync(file);
        for (const dir of [history, output, join(root, 'logs'), root]) if (fs.existsSync(dir)) fs.rmdirSync(dir);
    });
    fs.mkdirSync(folder, {recursive: true});
    for (const file of [latest, incident, join(folder, 'rapport.txt')]) fs.writeFileSync(file, oldText);
    fs.writeFileSync(join(folder, 'diagnostic.json'), JSON.stringify({schema: 'rust-france/startup-v1', id: old, events: []}));
    const utc = '2026-01-30T23:59:59.999Z';
    const id = store.create(root, new Date(utc));
    folders.push(join(history, id));
    const events = [{phase: 'runtime-ready', attempt: 1, utc, build: '42', tag, witnesses: {seen: 0, total: 0}}];
    const report = render(id, events);
    assert.equal(report.incident, false);
    store.save(root, id, events, report);
    assert.ok(report.text.startsWith('Rust-France | RC05 | ' + id + '\n'));
    assert.equal(fs.readFileSync(latest, 'utf8'), report.text);
    assert.equal(fs.readFileSync(incident, 'utf8'), oldText);
    assert.equal(fs.readFileSync(join(folder, 'rapport.txt'), 'utf8'), oldText);
    const next = store.create(root, new Date('2026-01-31T00:00:00.000Z'));
    folders.push(join(history, next));
    assert.equal(fs.existsSync(folder), false);
    assert.equal(fs.readFileSync(join(history, id, 'rapport.txt'), 'utf8'), report.text);
    assert.deepEqual(JSON.parse(fs.readFileSync(join(history, id, 'diagnostic.json'), 'utf8')).events, events);
    assert.equal(fs.readFileSync(incident, 'utf8'), oldText);
});

const {latest} = require('./oxide-auto');
const {fetchArchive} = require('./oxide');
const netId = '2026-01-01_00-00-00-000Z_0123456789abcdef';
const netTime = '2026-01-01T00:00:00.000Z';
const metrics = 'RF1 0.001 0.002 0.003 0.005 12';
const signed = 'https://release-assets.githubusercontent.com/private-path?sig=private-value';
function requests() {
    const rows = [];
    const log = r => rows.push({...r,utc:netTime});
    log.history = {record:log};
    return {log,rows};
}
function failCurl(status,stdout) {
    throw Object.assign(Error('private-error'),{status,stdout,stderr:'private-stderr'});
}

test('Each API and ZIP hop records the attempted host, attempt, status and elapsed time', () => {
    const {log,rows} = requests();
    assert.deepEqual(latest(log.history,log,2,()=>'{\n"ok":true\n}\n'+metrics+' 200'),{ok:true});
    const replies = ['302\n'+signed+'\n'+metrics,'307\nhttps://objects.githubusercontent.com/private-file\n'+metrics,
        '200\n\n'+metrics];
    fetchArchive({tag},'stub',log,()=>replies.shift(),1,2);
    assert.equal(rows.filter(r=>r.phase==='oxide-http').length,1);
    const hops = rows.filter(r=>r.phase==='oxide-request');
    assert.deepEqual(hops.map(r=>[r.attempt,r.domain,r.hop,r.status,r.stage]),[
        [2,'api.github.com',0,200,'complete'],[2,'github.com',0,302,'redirect'],
        [2,'release-assets.githubusercontent.com',1,307,'redirect'],[2,'objects.githubusercontent.com',2,200,'complete']]);
    for (const r of hops) {
        assert.deepEqual(project(project(r)),r);
        assert.ok(Number.isInteger(r.elapsed_ms) && r.elapsed_ms>=0);
    }
    const report = render(netId,rows);
    assert.equal(report.incident,false);
    assert.doesNotMatch(JSON.stringify({report,rows}),/private-|https:|sig=|Last failed/);
    assert.equal(report.text.match(/HTTP 200/g).length,2);
});

test('API errors are separate from archive failures and invalid release documents', () => {
    for (const status of [403,429,503]) {
        const {log,rows} = requests();
        assert.throws(()=>latest(log.history,log,3,()=> 'private-body\n'+metrics+' '+status),
            {message:'oxide-api-http-'+status});
        assert.equal(rows[0].status,status);
        assert.equal(rows[0].stage,'http');
        assert.equal(rows[0].attempt,3);
        assert.doesNotMatch(JSON.stringify(rows),/private-/);
    }
    const {log,rows} = requests();
    assert.throws(()=>latest(log.history,log,1,()=> 'private-body\n'+metrics+' 200'),/oxide-api-json/);
    assert.equal(rows[0].stage,'complete');
    assert.throws(()=>latest(log.history,log,2,()=>failCurl(6,Buffer.from('\nRF1 0 0 0 0 0 000'))),
        {message:'oxide-api-curl-6'});
    assert.equal(rows.at(-1).stage,'dns');
    assert.equal(rows.at(-1).status,null);
});

test('Timeout classification uses the last observed milestone and preserves the retry reason', () => {
    for (const [info,stage] of [['RF1 0 0 0 0 0','timeout'],['RF1 0.1 0 0 0 0','connect-or-tls-timeout'],
        ['RF1 0.1 0.2 0 0 0','tls-timeout'],['RF1 0.1 0.2 0.3 0 0','response-timeout'],
        [metrics,'transfer-timeout'],['private-unknown','timeout']]) {
        const {log,rows} = requests();
        assert.throws(()=>latest(log.history,log,1,()=>failCurl(28,'private-body\n'+info+' 000')),
            {message:'oxide-api-curl-28'});
        assert.equal(rows[0].stage,stage);
        assert.equal(rows[0].status,null);
        assert.equal(rows[0].curl,28);
        if (stage==='connect-or-tls-timeout') {
            assert.match(render(netId,rows).text,/timeout after DNS \(TCP or TLS\)/);
        }
    }
});

test('An interrupted response with HTTP 200 is a failed download, never a successful ZIP', () => {
    const {log,rows} = requests();
    let calls = 0;
    fetchArchive({tag},'stub',log,()=>{
        if (++calls===1) return '302\n'+signed+'\n'+metrics;
        if (calls===2) failCurl(28,'200\n\n'+metrics);
        return '200\n\n'+metrics;
    });
    assert.equal(calls,3);
    assert.equal(rows[1].stage,'transfer-timeout');
    assert.equal(rows[2].reason,'oxide-fetch-28-http-200');
    assert.equal(rows[3].attempt,2);
    assert.equal(rows[3].domain,'github.com');
    const report = render(netId,rows);
    assert.equal(report.incident,true);
    assert.match(report.text,/Last failed Oxide request.*ZIP redirect 1.*release-assets\.githubusercontent\.com.*HTTP 200.*timeout.*curl 28/);
    assert.doesNotMatch(JSON.stringify({report,rows}),/private-|https:|sig=/);
});

test('Connection, TLS and transfer errors never disclose signed URLs or process output', () => {
    for (const [code,stage] of [[6,'dns'],[7,'connect'],[18,'partial'],[22,'http'],[23,'write'],[35,'tls'],
        [52,'empty'],[56,'receive'],[60,'certificate'],[63,'size'],[99,'unknown'],[null,'interrupted']]) {
        const {log,rows} = requests();
        const status = code===22 ? '503' : '000';
        let calls = 0;
        assert.throws(()=>fetchArchive({tag},'stub',log,()=> ++calls===1 ?
            '302\n'+signed+'\n'+metrics : failCurl(code,status+'\n\n'+metrics),1),
            {message:'oxide-fetch-'+(code||'interrupted')+'-http-'+status});
        assert.equal(rows[1].stage,stage);
        assert.equal(rows[1].status,code===22 ? 503 : null);
        assert.doesNotMatch(JSON.stringify({rows,text:render(netId,rows).text}),/private-|https:|sig=/);
    }
});

test('Redirect restrictions and the limit still apply before contacting the next host', () => {
    for (const target of ['http://github.com/x','https://invalid.example/x','https://github.com:444/x',
        'https://private-user@github.com','https://github.com.invalid.example','private-invalid']) {
        const {log,rows} = requests();
        let calls = 0;
        assert.throws(()=>fetchArchive({tag},'stub',log,()=>{ calls++; return '302\n'+target+'\n'+metrics; }),
            {message:'oxide-redirect'});
        assert.equal(calls,1);
        assert.doesNotMatch(JSON.stringify(rows),/invalid|private-|https:/);
    }
    const {log,rows} = requests();
    assert.throws(()=>fetchArchive({tag},'stub',log,()=> '302\n'+signed+'\n'+metrics),/oxide-redirect-limit/);
    assert.deepEqual(rows.filter(r=>r.phase==='oxide-request').map(r=>r.hop),[0,1,2,3]);
});

test('History rejects forged domains, stages and attempts and ignores untrusted fields', () => {
    const r = {phase:'oxide-request',utc:netTime,source:'api',domain:'api.github.com',hop:0,attempt:1,
        status:200,stage:'complete',curl:0,elapsed_ms:4};
    assert.deepEqual(project({...r,url:signed,stderr:'private-stderr'}),r);
    for (const fields of [{domain:signed},{source:'zip'},{hop:1},{attempt:4},{stage:'private-stage'},
        {domain:'github.com'},{domain:'api.github.com\nprivate-domain'}]) assert.equal(project({...r,...fields}),null);
    const old = {phase:'oxide-http',utc:netTime,source:'zip',status:200};
    assert.deepEqual(project(old),old);
    assert.match(render(netId,[old]).text,/Oxide ZIP  \|  HTTP 200/);
});

test('A requested stop during either download stays a stop, with no retry or incident', () => {
    for (const api of [true,false]) {
        const {log,rows} = requests();
        log.cancelled = ()=>true;
        const cancel = ()=>{ throw Object.assign(Error('private-stop'),{signal:'SIGTERM',status:null}); };
        assert.throws(()=>api ? latest(log.history,log,1,cancel) : fetchArchive({tag},'stub',log,cancel),
            {message:'prelaunch-interrupted'});
        assert.deepEqual(rows.map(r=>r.phase),['oxide-request','oxide-cancelled']);
        log({phase:'blocked',reason:'prelaunch-interrupted'});
        const report = render(netId,rows);
        assert.equal(report.incident,false);
        assert.doesNotMatch(report.text,/Last failed|private-stop/);
    }
});

// Recovery uses Linux file descriptors, link counts and nanosecond timestamps.
const linuxTest=process.platform==='linux' ? test : test.skip;
const timeoutReason='oxide-api-curl-28';

function recoveryFixture(t, reason=timeoutReason, empty=false) {
    const fs=require('node:fs'), {join}=require('node:path');
    const root=fs.mkdtempSync(join(require('node:os').tmpdir(),'rf-resume-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const dir=join(root,'.rust-france'), folder=join(root,'server','rust');
    fs.mkdirSync(dir,{mode:0o700});
    fs.mkdirSync(folder,{recursive:true});
    const save=join(folder,'proceduralmap.3500.1234.291.sav'), map=save.slice(0,-4)+'.map';
    if (!empty) {
        fs.writeFileSync(save,'world');
        fs.writeFileSync(map,'layout');
    }
    const panel=require('./panel').configure(policy,{
        STARTUP:'./RustDedicated -batchmode +server.identity rust +server.seed 1234 +server.worldsize 3500 '+
            '+server.port 30000 +rcon.port 30002 +rcon.web 1 +rcon.password "${RCON_PASS}"',
        RCON_PASS:'fixture'
    },'test','--panel',{});
    const session=(held=true)=>require('./recovery').session(root,panel,held);
    const first=session();
    assert.equal(first.begin(),null);
    if (reason) assert.ok(first.allow(reason,first.latch(),first.baseline()));
    const refresh=file=>{
        const stat=fs.statSync(file,{bigint:true});
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15);
        fs.chmodSync(file,Number(stat.mode & 0o777n));
        assert.notEqual(stat.ctimeNs,fs.statSync(file,{bigint:true}).ctimeNs);
    };
    return {fs,save,map,panel,session,refresh,first,marker:join(dir,'pending'),
        ticket:join(dir,'resume.json'),spent:join(dir,'resume-spent.json')};
}

for (const reason of [timeoutReason,'oxide-fetch-28-http-000','oxide-api-http-503']) {
    linuxTest('Refresh permissions after '+reason+' without weakening the handoff',t=>{
        const {session,refresh,save,map,marker,ticket,fs}=recoveryFixture(t,reason);
        for (const f of [save,map,marker,ticket]) refresh(f);
        const next=session();
        assert.equal(next.begin(),reason);
        const proof=next.bootProof();
        assert.match(proof,/^[a-f0-9]{64}$/);
        assert.doesNotThrow(()=>session().checkBeforeLaunch(proof));
        assert.throws(()=>session().checkBeforeLaunch(true),/resume-proof-changed/);
        assert.throws(session().begin,/pending-spent/);
        assert.equal(next.allow(reason,next.latch(),next.baseline()),false);
        refresh(save);
        assert.throws(()=>session().checkBeforeLaunch(proof),/resume-proof-changed/);
        assert.equal(fs.readFileSync(save,'utf8'),'world');
    });
}

for (const [label,code,change] of [
    ['edited save','save-changed',v=>v.fs.writeFileSync(v.save,'WORLD')],
    ['edited map','map-changed',v=>v.fs.writeFileSync(v.map,'LAYOUT')],
    ['missing map','missing',v=>v.fs.unlinkSync(v.map)],
    ['same bytes on a new inode','save-changed',v=>{
        v.fs.renameSync(v.save,v.save+'.old'); v.fs.writeFileSync(v.save,'world');
    }],
    ['different seed','profile',v=>{v.panel.recovery.stem='proceduralmap.3500.9999.';}],
    ['symlink','unsafe',v=>{v.fs.unlinkSync(v.map); v.fs.symlinkSync(v.save,v.map);}],
    ['hard link','world-unsafe',v=>v.fs.linkSync(v.map,v.map+'.alias')],
    ['marker replaced','marker-changed',v=>{
        v.fs.renameSync(v.marker,v.marker+'.old'); v.fs.writeFileSync(v.marker,'',{mode:0o600});
    }],
    ['marker exposed','marker-unsafe',v=>v.fs.chmodSync(v.marker,0o644)],
    ['exposed ticket','record',v=>v.fs.chmodSync(v.ticket,0o644)],
    ['truncated ticket','record',v=>v.fs.writeFileSync(v.ticket,'{')],
    ['spent plus ticket','spent',v=>v.fs.copyFileSync(v.ticket,v.spent)],
    ['untrusted reason','record',v=>v.fs.writeFileSync(v.ticket,JSON.stringify({version:1,reason:'private-canary'}))],
    ['wrong SHA-256 only','save-changed',v=>{
        const doc=JSON.parse(v.fs.readFileSync(v.ticket));
        doc.world.save=doc.world.save.slice(0,-64)+'0'.repeat(64);
        v.fs.writeFileSync(v.ticket,JSON.stringify(doc)); v.refresh(v.save);
    }]
]) linuxTest('Network recovery rejects '+label,t=>{
    const v=recoveryFixture(t);
    change(v);
    const reason='previous-attempt-pending-'+code;
    assert.throws(v.session().begin,{message:reason});
    assert.ok(v.fs.existsSync(v.ticket));
    assert.equal(project({phase:'blocked',utc:netTime,reason}).reason,reason);
    assert.equal(project({phase:'blocked',utc:netTime,reason:'previous-attempt-pending-private-canary'}).reason,'unknown');
});

linuxTest('A settled pre-install failure releases only its own attempt',t=>{
    const {first,session,fs,marker,ticket,spent,save,map}=recoveryFixture(t,null);
    assert.equal(session().releaseBeforeInstall(),false);
    assert.equal(session(false).releaseBeforeInstall(),false);
    assert.throws(session().begin,/pending-no-ticket/);
    assert.equal(first.releaseBeforeInstall(),true);
    for (const f of [marker,ticket,spent]) assert.ok(!fs.existsSync(f));
    assert.equal(fs.readFileSync(save,'utf8'),'world');
    assert.equal(fs.readFileSync(map,'utf8'),'layout');
    for (let i=0;i<3;i++) {
        const next=session();
        assert.equal(next.begin(),null);
        assert.equal(first.releaseBeforeInstall(),false);
        assert.equal(next.releaseBeforeInstall(),true);
    }
});

linuxTest('A pre-install failure restores a verified legacy receipt unchanged',t=>{
    const {session,fs,spent,ticket}=recoveryFixture(t);
    const original=fs.readFileSync(ticket);
    for (let i=0;i<2;i++) {
        const next=session();
        assert.equal(next.begin(),timeoutReason);
        assert.ok(next.releaseBeforeInstall());
        assert.deepEqual(fs.readFileSync(ticket),original);
        assert.ok(!fs.existsSync(spent));
    }
    assert.equal(session().begin(),timeoutReason);
    assert.throws(session().begin,/pending-spent/);
});

linuxTest('A changed world cannot rearm a legacy receipt',t=>{
    const {session,fs,save,ticket}=recoveryFixture(t);
    const next=session();
    next.begin();
    fs.writeFileSync(save,'WORLD');
    assert.throws(next.releaseBeforeInstall,/resume-save-changed/);
    assert.ok(!fs.existsSync(ticket));
    assert.throws(session().begin,/pending-spent/);
});

for (const state of ['ticket','spent','marker','sealed']) linuxTest('Never release '+state+' on failure',t=>{
    const v=recoveryFixture(t,null);
    if (state==='sealed') v.first.seal();
    else if (state==='marker') v.refresh(v.marker);
    else v.fs.writeFileSync(v[state],'unexpected',{mode:0o600});
    assert.equal(v.first.releaseBeforeInstall(),false);
    assert.ok(v.fs.existsSync(v.marker));
    assert.throws(v.session().begin,/pending-/);
});

test('Retry only explicit transient Steam failures and bound the whole start',async()=>{
    for (const [code,line,reason] of [[1,'FAILED (No Connection)','steam-network'],
        [0,"ERROR! Failed to install app '258550' (Timeout)",'steam-network'],
        [0,'FAILED (No Connection)','steam-network'],[124,'','steam-timeout']]) {
        const bad=steam.assess(code,line,'');
        const run=runSteam([bad,bad]);
        await assert.rejects(run.result,{message:reason});
        assert.deepEqual(run.calls,[true,true]);
        assert.deepEqual(run.log.map(e=>e.retry),[true,false]);
        assert.deepEqual(run.output,[]);
        const good=runSteam([bad,steam.assess(0,steam.CURRENT,'')]);
        assert.equal(await good.result,'42');
        assert.deepEqual(good.output,[steam.CURRENT]);
    }
    for (const text of ['Access denied','disk write failure','No space left'])
        assert.equal(steam.assess(124,text,'FAILED (No Connection)').retry,false);
    assert.equal(steam.assess(1,'Unknown error','').retry,false);
    assert.equal(steam.assess(0,steam.CURRENT,'CDN connection timed out').success,steam.CURRENT);
});

test('Console uses only safe attempt fields, known domains and fixed advice',()=>{
    const lines=[];
    const ui=require('./panel').progress(line=>lines.push(line));
    const request={phase:'oxide-request',attempt:2,hop:0,domain:'api.github.com',source:'api',
        curl:28,stage:'tls-timeout',details:'private-canary',elapsed_ms:5000};
    ui.failure(request);
    ui.failure({...request,domain:'private-canary'});
    ui.failure({...request,stage:'private-canary'});
    ui.failure({phase:'oxide-attempt',attempt:2,retry:true,reason:'private-canary'});
    ui.failure({attempt:1,validate:true,retry:true,reason:'steam-state-0x486'});
    assert.equal(lines.length,4);
    assert.match(lines[1],/2\/3.*api.github.com.*TLS.*curl 28/);
    assert.match(lines[2],/Retrying in 15 s/);
    assert.match(lines[3],/Retrying with validation/);
    assert.doesNotMatch(lines.join(' '),/private-canary|0x486|Error! App/);
    const rejected=project({phase:'blocked',reason:'steam-network',utc:netTime,action:'private-canary'});
    assert.equal(rejected.action,undefined);
    assert.equal(rejected.reason,'steam-network');
    for (const action of ['review','restart']) {
        const row=project({...rejected,action});
        assert.deepEqual(project(row),row);
        assert.equal(row.action,action);
    }
});

linuxTest('Metadata tolerance is confined to network recovery with an exclusive lease',t=>{
    const v=recoveryFixture(t,'clean-startup-stop');
    v.refresh(v.save);
    assert.throws(v.session().begin,/pending-mismatch/);
    const w=recoveryFixture(t);
    assert.throws(w.session(false).begin,/pending-lock/);
    assert.equal(w.session().begin(),timeoutReason);
    w.fs.unlinkSync(w.spent);
    assert.throws(()=>w.session().checkBeforeLaunch('a'.repeat(64)),/resume-missing/);
});

linuxTest('A fresh wipe can retry while empty, never with new world remnants',t=>{
    const v=recoveryFixture(t,timeoutReason,true);
    assert.equal(v.session().begin(),timeoutReason);
    const w=recoveryFixture(t,timeoutReason,true);
    w.fs.writeFileSync(w.map,'partial');
    assert.throws(w.session().begin,/pending-world-ambiguous/);
});
