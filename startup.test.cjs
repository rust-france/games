'use strict';
// Synthetic inputs only. No live SteamCMD, downloads, game process or RCON.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const steam = require('./steam');
const {release} = require('./oxide-auto');
const {verify} = require('./runtime');
const {detector, frameLines} = require('./early');
const {stopGate} = require('./supervisor');
const {render} = require('./startup-report');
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

test('Steam · reprise de 0x486 malgré un code zéro, une seule annonce de succès', async () => {
    const run = runSteam([problem, steam.assess(0, steam.SUCCESS, 'AppID 258550 finished update (BuildID 42)')]);
    assert.equal(await run.result, '42');
    assert.deepEqual(run.calls, [true, true]);
    assert.deepEqual(run.output, [steam.SUCCESS]);
    assert.deepEqual(run.log.map(row => row.reason), ['steam-state-0x486', 'ok']);
});

test('Steam · échec persistant après deux tentatives', async () => {
    const run = runSteam([problem, problem]);
    await assert.rejects(run.result, /steam-state-0x486/);
    assert.deepEqual(run.calls, [true, true]);
    assert.deepEqual(run.output, []);
});

test('Steam · erreur disque prioritaire sur la reprise', async () => {
    const run = runSteam([steam.assess(0, steam.CURRENT, 'No space left on device')]);
    await assert.rejects(run.result, /disk-full/);
    assert.deepEqual(run.calls, [true]);
    assert.deepEqual(run.output, []);
});

test('Steam · aucun succès si le journal et le manifeste divergent', async () => {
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

test('Oxide · version stable, origine et empreinte attendues', () => {
    assert.deepEqual(release(doc, policy.minimum), {tag, sha256, size: asset.size});
    assert.throws(() => release({...doc, prerelease: true}, policy.minimum), /oxide-release-metadata/);
    assert.throws(() => release({...doc, assets: [{...asset, browser_download_url: 'https://example.invalid/'}]},
        policy.minimum), /oxide-asset-metadata/);
    assert.throws(() => release({...doc, assets: [{...asset, digest: 'sha256:' + '0'.repeat(64)}]},
        policy.minimum), /oxide-republished-tag/);
});

test('Oxide · un ZIP absent ou en double ne valide pas la publication', () => {
    assert.throws(() => release({...doc, assets: []}, policy.minimum), /oxide-asset-pending/);
    assert.throws(() => release({...doc, assets: [asset, asset]}, policy.minimum), /oxide-asset-metadata/);
});

test('Oxide · confirmation précoce sans plugin externe, même si les lignes sont fragmentées', () => {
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

test('Oxide · le silence ne prouve ni le succès ni une absence certaine', () => {
    const proof = detector(tag, [], () => {});
    proof.observe('Server startup complete');
    assert.equal(proof.result().confirmed, false);
    assert.equal(proof.result().vanilla, false);
});

const rust = 'Protocol: 1234.1';
const oxide = 'Oxide.Rust Version: ' + tag + '\nOxide.Rust Branch: master';
test('Console · une liste vide convient uniquement sans exigence de plugin', () => {
    const empty = 'No plugins are currently available';
    verify(rust, oxide, empty, tag, []);
    assert.throws(() => verify(rust, oxide, empty, tag, ['Example']), /required-plugins-unconfirmed/);
    assert.throws(() => verify(rust, '', empty, tag, []), /oxide-version-unconfirmed/);
});

test('Console · échec de compilation et plugin actif restent distincts', () => {
    const active = 'Listing 1 plugin:\n1 "Example" (1.0.0) by Test - Example.cs';
    const failed = 'Listing 1 plugin:\n1 Example - Failed to compile: missing reference';
    verify(rust, oxide, active, tag, ['Example']);
    assert.throws(() => verify(rust, oxide, failed, tag, ['Example']), /required-plugins-unconfirmed/);
});

test('Rapport · conserver la trace du téléchargement raté même si le compilateur local démarre', () => {
    const id = '2026-01-01_00-00-00-000Z_0123456789abcdef';
    const result = render(id, [
        {utc: '2026-01-01T00:00:01.000Z', phase: 'compiler', status: 'download-failed'},
        {utc: '2026-01-01T00:00:02.000Z', phase: 'compiler', status: 'started'},
        {utc: '2026-01-01T00:00:03.000Z', phase: 'runtime-ready', attempt: 1,
            build: '42', tag, witnesses: {seen: 2, total: 2}}
    ]);
    assert.equal(result.incident, true);
    assert.match(result.text, /DÉMARRAGE CONFIRMÉ AVEC AVERTISSEMENT/);
    assert.match(result.text, /Échec du téléchargement d’Oxide\.Compiler.*Oxide\.Compiler démarré.*2\/2/s);
});

test('Arrêt · attendre le signal de fin du démarrage, transmettre une seule fois', () => {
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
