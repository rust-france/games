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
        '[Rust-France] Oxide | Checking the latest stable release and verifying the archive...',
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
