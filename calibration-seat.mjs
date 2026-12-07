import {createServer} from 'node:net';import {readFileSync,appendFileSync} from 'node:fs';
const [rig,port='0',disk]=process.argv.slice(2);let rows=[];
try{rows=readFileSync(disk,'utf8').split('\n').filter(Boolean).map(JSON.parse);}catch(e){if(e.code!=='ENOENT')throw e;}
let generation=(rows.at(-1)?.generation??0)+1;
function append(row){rows.push(row);appendFileSync(disk,JSON.stringify(row)+'\n');}
append({kind:'start',generation});
function apply(x){
 if(x.kind==='inspect')return {rig,generation,rows};
 if(x.generation!==generation||typeof x.device!=='string'||!Number.isInteger(x.channel)||typeof x.certificate!=='string')return {error:'bad sample identity'};
 if(x.kind==='read'||x.kind==='commit'){
    const prior=rows.filter(r=>r.kind==='read'&&r.device===x.device&&r.channel===x.channel&&r.certificate===x.certificate&&r.generation===generation&&(x.point===undefined||r.point===x.point)).at(-1);
    if(x.kind==='commit'&&(!prior||prior.generation!==generation||!Number.isFinite(x.corrected)))return {error:'not sampled locally'};
    if(x.kind==='read'&&(!Number.isFinite(x.raw)||!Number.isFinite(x.reference)))return {error:'missing raw sample'};
    const r={...x,generation,seq:rows.length};append(r);return r;
 }
 return {error:'bad operation'};
}
const server=createServer(s=>{s.setEncoding('utf8');let b='';s.on('data',p=>{b+=p;if(!b.includes('\n'))return;try{s.end(JSON.stringify(apply(JSON.parse(b.split('\n',1)[0])))+'\n');}catch{s.end('{"error":"bad request"}\n');}});});server.listen(+port,'127.0.0.1',()=>console.log(server.address().port));
