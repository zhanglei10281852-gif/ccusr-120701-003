import {createServer} from 'node:net';import {readFileSync,writeFileSync,renameSync} from 'node:fs';import {crc32} from 'node:zlib';
const [port='0',file]=process.argv.slice(2);let s={boot:1,physical:[],history:[],clock:0,selected:null};
try{s=JSON.parse(readFileSync(file));s.boot++;s.clock=0;s.selected=null;}catch(e){if(e.code!=='ENOENT')throw e;}
const save=()=>{writeFileSync(file+'.tmp',JSON.stringify(s));renameSync(file+'.tmp',file);};
function apply(x){if(x.op==='read')return s;if(x.boot!==s.boot||!Number.isInteger(x.at)||x.at<s.clock||typeof x.medium!=='string')return {error:'identity/time'};
 if(x.op==='insert'&&typeof x.pack==='string'&&x.contact==='pin-seat'&&s.selected===null){s.selected={medium:x.medium,pack:x.pack};}
 else if(x.op==='remove'&&s.selected?.medium===x.medium&&x.contact==='pin-out'){s.selected=null;}
 else if(x.op==='fragment'&&s.selected?.medium===x.medium&&x.pack===s.selected?.pack&&typeof x.hex==='string'&&/^(?:[a-f0-9]{2}){20}$/i.test(x.hex)){
   const p=Buffer.from(x.hex,'hex');if(p.readUInt32LE(16)!==crc32(p.subarray(0,16)))return {error:'broken strip CRC'};
   const pIndex=s.physical.findIndex(k=>k.medium===x.medium&&k.slot===x.slot);const out={...x,physical_crc:p.readUInt32LE(16)};
   if(![0,1].includes(x.slot))return {error:'only two physical slots'};
   if(pIndex>=0)s.physical[pIndex]=out;else s.physical.push(out);s.history.push(out);
 }else if(x.op==='read-slot'&&s.selected?.medium===x.medium&&s.selected.pack===x.pack){
   return s.physical.find(k=>k.medium===x.medium&&k.slot===x.slot)??{error:'no real fragment'};
 }else return {error:'physical contact'};s.clock=x.at;save();return s;
}
const server=createServer(c=>{c.setEncoding('utf8');let b='';c.on('data',p=>{b+=p;if(!b.includes('\n'))return;try{c.end(JSON.stringify(apply(JSON.parse(b.split('\n',1)[0])))+'\n');}catch{c.end('{"error":"frame"}\n');}});});save();server.listen(+port,'127.0.0.1',()=>console.log(server.address().port));
