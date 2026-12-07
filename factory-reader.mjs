import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {crc32} from 'node:zlib';
const [file,unit]=process.argv.slice(2);const p=readFileSync(file);assert.equal(p.length%16,0);const out=[];
for(let i=0;i<p.length;i+=16){const b=p.subarray(i,i+16);assert.equal(crc32(b.subarray(0,12)),b.readUInt32LE(12));assert.equal(b[3],1);if(b.readUInt16LE(0)!==Number(unit))continue;
const record={unit:b.readUInt16LE(0),channel:b[2],slope:b.readUInt16LE(4),offset:b.readInt16LE(6),raw:[b.readUInt16LE(8),b.readUInt16LE(10)]};assert.ok(record.raw[0]<record.raw[1]);out.push(record);}
assert.equal(out.length,2);console.log(JSON.stringify(out));
