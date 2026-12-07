import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
async function start(t, script, args){
 const c=spawn(process.execPath,[script,...args],{stdio:['ignore','pipe','inherit']});
 t.after(()=>c.kill());const [v]=await once(c.stdout,'data');return {c,port:Number(v.toString().trim())};
}
async function rpc(port,x){const s=connect(port,'127.0.0.1',()=>s.end(JSON.stringify(x)+'\n'));let a=[];for await(const p of s)a.push(p);return JSON.parse(Buffer.concat(a));}
const post=(port,x)=>fetch('http://127.0.0.1:'+port+'/ledger',{method:'POST',body:JSON.stringify(x)});

test('ROM局部试启动必须先有实际读回',async t=>{const d=await mkdtemp(join(tmpdir(),'rom-'));const {port}=await start(t,'bootrom.mjs',['M4','0',join(d,'nv')]);
 const url='http://127.0.0.1:'+port+'/boot';const send=x=>fetch(url,{method:'POST',body:JSON.stringify(x)});
 const x={boot:1,bank:'B',build:22,format:2};assert.equal((await send({...x,op:'load',bank:'A'})).status,409);
 assert.equal((await send({...x,op:'load',witness:'read-back'})).status,200);assert.equal((await send({...x,op:'boot-trial',witness:'ROM CRC okay'})).status,200);
 assert.equal((await send({...x,op:'accept'})).status,409);assert.equal((await send({...x,op:'health',port:'reference',state:'alive',witness:'local-ok'})).status,200);
 assert.equal((await (await send({...x,op:'accept'})).json()).active,'B');});
test('旧校准读数不能做新代提交',async t=>{const d=await mkdtemp(join(tmpdir(),'cal-'));const disk=join(d,'local');const a=await start(t,'calibration-seat.mjs',['reference','0',disk]);
 const x={generation:1,device:'M4-708',channel:1,certificate:'cal-Y99'};assert.equal((await rpc(a.port,{...x,kind:'read',raw:2600,reference:12000})).kind,'read');
 a.c.kill();await once(a.c,'exit');const b=await start(t,'calibration-seat.mjs',['reference','0',disk]);
 assert.ok((await rpc(b.port,{...x,generation:2,kind:'commit',corrected:12000})).error);assert.equal((await rpc(b.port,{kind:'inspect'})).generation,2);});
