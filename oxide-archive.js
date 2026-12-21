'use strict';
// Deliberately narrow support for the layout of the official Linux bundles.
// Never pass archive-controlled paths or extraction options to a filesystem tool.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const layout = require('./oxide-layout.json');
const prefix = 'RustDedicated_Data/Managed/';
const directories = ['RustDedicated_Data/', prefix, prefix+'x64/', prefix+'x86/'];
const members = new Set([...directories, ...layout.map(name => prefix + name)]);
const MiB = 1024 * 1024;
const hash = data => crypto.createHash('sha256').update(data).digest('hex');

function unpack(zip, stage, expected) {
    if (fs.statSync(zip).size > 64*MiB) throw Error('oxide-archive-size');
    const data = fs.readFileSync(zip);
    if (hash(data) !== expected) throw Error('oxide-archive-sha256');
    const check = valid => { if (!valid) throw Error('oxide-zip-layout'); };
    const u16 = pos => data.readUInt16LE(pos), u32 = pos => data.readUInt32LE(pos);
    const end = data.length - 22;
    check(end > 0 && u32(end) === 0x06054b50 && !u32(end+4) && !u16(end+20));
    const count = u16(end+10);
    let pos = u32(end+16), local = 0, total = 0;
    const central = pos;
    check(count === members.size && u16(end+8) === count && pos + u32(end+12) === end);
    const left = new Set(members), files = Object.create(null);
    for (let i=0; i<count; i++) {
        check(pos+46 <= end && u32(pos) === 0x02014b50 && u32(pos+42) === local);
        const length = u16(pos+28), extra = u16(pos+30);
        check(pos+46+length+extra <= end && !u16(pos+32) && !u16(pos+34));
        // NTFS timestamp metadata only. Reject alternate Unicode names and ZIP64.
        check(!extra || (extra===36 && u16(pos+46+length)===10 && u16(pos+48+length)===32));
        const raw = data.subarray(pos+46,pos+46+length), name = raw.toString('latin1');
        check(left.delete(name));
        const dir = directories.includes(name);
        const crc = u32(pos+16), packed = u32(pos+20), size = u32(pos+24);
        check(u32(pos+38) === (dir ? 16 : 32) && !u16(pos+8) && u16(pos+10) === (dir ? 0 : 8));
        check(local+30+length+packed <= central && u32(local) === 0x04034b50);
        check(data.subarray(local+4,local+28).equals(data.subarray(pos+6,pos+30)) &&
              !u16(local+28) && raw.equals(data.subarray(local+30,local+30+length)));
        local += 30+length;
        if (dir) check(!packed && !size && !crc);
        else {
            total += size;
            if (!size || !packed || size>64*MiB || total>256*MiB) throw Error('oxide-size');
            const file = name.slice(prefix.length);
            const bytes = zlib.inflateRawSync(data.subarray(local,local+packed), {maxOutputLength:size});
            if (bytes.length!==size || zlib.crc32(bytes)!==crc) throw Error('oxide-zip-crc');
            const target = path.join(stage,file);
            fs.mkdirSync(path.dirname(target), {recursive:true, mode:0o700});
            fs.writeFileSync(target,bytes,{flag:'wx',mode:0o600});
            files[file] = {size,sha256:hash(bytes)};
        }
        local += packed;
        pos += 46+length+extra;
    }
    check(!left.size && local===central && pos===end);
    return files;
}

// Read the single Module row and its MVID from the CLI metadata, without loading code.
function moduleId(data) {
    const requireValid = value => { if (!value) throw Error('oxide-module-format'); };
    const u16 = pos => data.readUInt16LE(pos), u32 = pos => data.readUInt32LE(pos);
    const pe = u32(60), optional = pe+24;
    requireValid(u16(0)===0x5a4d && u32(pe)===0x4550 && [0x10b,0x20b].includes(u16(optional)));
    const directory = optional + (u16(optional)===0x10b ? 96 : 112);
    const sections = optional+u16(pe+20);
    function offset(rva, size) {
        for (let i=0; i<u16(pe+6); i++) {
            const base = sections+i*40, delta = rva-u32(base+12);
            if (delta>=0 && delta+size<=u32(base+16)) {
                const pos = u32(base+20)+delta;
                requireValid(pos+size<=data.length);
                return pos;
            }
        }
        throw Error('oxide-module-section');
    }
    const cli = offset(u32(directory+14*8),16), size = u32(cli+12);
    const md = offset(u32(cli+8),size);
    requireValid(u32(md)===0x424a5342);
    let pos = md+16+u32(md+12);
    const count = u16(pos+2), streams = new Map();
    pos += 4;
    requireValid(count<=16);
    for (let i=0;i<count;i++) {
        const start = u32(pos), length = u32(pos+4);
        const stop = data.indexOf(0,pos+8);
        requireValid(stop>=pos+8 && stop<pos+40 && stop<md+size && start+length<=size);
        const name = data.toString('latin1',pos+8,stop);
        requireValid(!streams.has(name));
        streams.set(name,{pos:md+start,length});
        pos += 8 + Math.ceil((stop-(pos+8)+1)/4)*4;
    }
    const guid = streams.get('#GUID'), tables = streams.get('#~');
    requireValid(guid && guid.length===16 && tables && tables.length>=30);
    const t = tables.pos;
    let valid = data.readBigUInt64LE(t+8), row = t+24;
    requireValid((valid&1n) && u32(row)===1);
    for (;valid;valid>>=1n) if (valid&1n) row+=4;
    const mvid = row+2+((data[t+6]&1) ? 4 : 2);
    requireValid(mvid+4<=t+tables.length && ((data[t+6]&2) ? u32(mvid) : u16(mvid))===1);
    const id = data.toString('hex',guid.pos,guid.pos+16);
    requireValid(!/^0+$/.test(id));
    return id;
}

const patched = ['Assembly-CSharp','Facepunch.Console','Facepunch.Network','Facepunch.Rcon',
                 'Facepunch.Sqlite','Facepunch.UnityEngine','Rust.Clans.Local'];
function compareModules(managed, stage) {
    const mismatch = [];
    for (const name of patched) {
        const file = name + '.dll';
        const ids = [managed,stage].map(dir => {
            const fd = fs.openSync(path.join(dir,file),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
            try {
                const info = fs.fstatSync(fd);
                if (!info.isFile() || info.size>64*MiB) throw Error('oxide-module-file');
                return moduleId(fs.readFileSync(fd));
            } finally { fs.closeSync(fd); }
        });
        if (ids[0]!==ids[1]) mismatch.push(file);
    }
    return mismatch;
}
module.exports = {unpack, moduleId, compareModules};
