'use strict';
// Check a clean copy of a trusted revision. This file is never run by the game.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const count = 36;
const root = __dirname;
const debs = path.join(root, 'debs');
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
function check(condition, message) {
    if (!condition) throw new Error(message);
}

function read(dir, name, limit = 1024 * 1024) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    check(stat.isFile() && stat.size <= limit, 'Type ou taille du fichier inattendu');
    return fs.readFileSync(file);
}

function lines(name) {
    const value = read(root, name).toString('utf8');
    check(value.endsWith('\n') && !value.includes('\r'), 'Fin de ligne incorrecte');
    return value.slice(0, -1).split('\n');
}

function checkSources(withDebs) {
    const allowed = lines('.gitignore');
    check(allowed.shift() === '/*', 'Règle Git initiale incorrecte');
    const names = allowed.map(line => {
        check(/^!\/[A-Za-z0-9._-]+$/.test(line) && !['!/.','!/..','!/.git'].includes(line),
            'Nom interdit dans la liste Git');
        return line.slice(2);
    });
    const files = fs.readdirSync(root).filter(name => name !== '.git' && !(withDebs && name === 'debs'));
    check(names.includes('SHA256SUMS') && new Set(names).size === names.length &&
        names.length === files.length && files.every(name => names.includes(name)),
        'Fichier manquant ou inattendu à la racine');
    const sums = names.filter(name => name !== 'SHA256SUMS').sort()
        .map(name => sha(read(root, name)) + '  ' + name);
    check(lines('SHA256SUMS').join('\n') === sums.join('\n'), 'Manifeste des sources incorrect');
    return names.length;
}

function checkPackages(withDebs) {
    const pins = lines('debian12.lock');
    const sums = lines('debian12.sha256');
    const remaining = new Set(pins);
    const packages = new Set();
    check(remaining.size === count && pins.length === count && sums.length === count,
        'Nombre de paquets incorrect ou doublon');
    if (withDebs) {
        check(fs.lstatSync(debs).isDirectory() && fs.readdirSync(debs).length === count,
            'Dossier debs incorrect');
    }
    for (const line of sums) {
        const match = /^([a-f0-9]{64})  \.\/(([a-z0-9+.-]+)_((?:[0-9]+%3a)?[A-Za-z0-9.+~-]+)_(amd64|i386|all)\.deb)$/.exec(line);
        check(match, 'Format de la liste des paquets incorrect');
        const [, hash, file, name, version, arch] = match;
        const key = name + ':' + arch;
        const suffix = '=' + version.replace('%3a', ':');
        check(!packages.has(key) && (remaining.delete(key + suffix) ||
            (arch !== 'i386' && remaining.delete(name + suffix))), 'Paquet incompatible avec debian12.lock');
        packages.add(key);
        if (withDebs) {
            check(sha(read(debs, file, 128 * 1024 * 1024)) === hash, 'Empreinte du paquet incorrecte');
        }
    }
    check(remaining.size === 0, 'Liste Debian incomplète');
}

try {
    const withDebs = process.argv[2] === '--debs';
    check(process.argv.length === (withDebs ? 3 : 2), 'Usage : node verify.cjs [--debs]');
    const files = checkSources(withDebs);
    checkPackages(withDebs);
    console.log(files + ' fichiers dans le dépôt. ' + count + ' références Debian concordantes.');
    console.log(withDebs ? 'Archives Debian vérifiées.' : 'Contrôle des sources seules, sans archives Debian.');
} catch (error) {
    console.error('Contrôle interrompu — ' + (error.code || error.message));
    process.exitCode = 1;
}
