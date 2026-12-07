import { createServer } from 'node:net';
import { readFileSync,writeFileSync,renameSync } from 'node:fs';
const [port='0',file]=process.argv.slice(2);
const total=512,sector=64;
let state={boot:1,clock:0,bytes:Array(total).fill(255),busyUntil:0,eraseCount:Array(total/sector).fill(0),journal:[]};
try{state=JSON.parse(readFileSync(file));state.boot++;state.clock=0;state.busyUntil=0;}catch(e){if(e.code!=='ENOENT')throw e;}
function save(){writeFileSync(file+'.tmp',JSON.stringify(state));renameSync(file+'.tmp',file);}
function op(x){
 if(x.op==='status')return {...state,bytes:undefined};
 if(x.op==='read'&&Number.isInteger(x.address)&&Number.isInteger(x.length)&&x.address>=0&&x.address+x.length<=total)
   return {hex:Buffer.from(state.bytes.slice(x.address,x.address+x.length)).toString('hex')};
 if(x.boot!==state.boot)return {error:'stale generation'};
 if(x.op==='tick'&&Number.isInteger(x.to)&&x.to>=state.clock)state.clock=x.to;
 else if(state.clock<state.busyUntil)return {error:'busy'};
 else if(x.op==='program'&&Number.isInteger(x.address)&&x.address>=0&&typeof x.hex==='string'&&/^(?:[a-f0-9]{2})+$/i.test(x.hex)){
    let src=Buffer.from(x.hex,'hex'), end=x.address+src.length;
    if(end>total||Math.floor(x.address/16)!==Math.floor((end-1)/16)||src.some((v,i)=>(state.bytes[x.address+i]&v)!==v))return {error:'page violation'};
    let n=x.cut_after??src.length;if(!Number.isInteger(n)||n<0||n>src.length)return {error:'bad cut'};
    for(let i=0;i<n;i++)state.bytes[x.address+i]&=src[i];
    state.journal.push({boot:state.boot,address:x.address,kind:'program',physical_n:n,at:state.clock});
    state.busyUntil=state.clock+2;
 }else if(x.op==='erase'&&Number.isInteger(x.address)&&x.address>=0&&x.address<total&&x.address%sector===0){
    const n=x.cut_after??sector;if(!Number.isInteger(n)||n<0||n>sector)return {error:'bad cut'};
    state.bytes.fill(255,x.address,x.address+n);state.eraseCount[x.address/sector]++;
    state.journal.push({boot:state.boot,address:x.address,kind:'erase',physical_n:n,at:state.clock});state.busyUntil=state.clock+18;
 }else return {error:'unsupported'};
 save();return {boot:state.boot,clock:state.clock,busyUntil:state.busyUntil};
}
const server=createServer(sock=>{sock.setEncoding('utf8');let buf='';sock.on('data',p=>{buf+=p;if(!buf.includes('\n'))return;
  try{sock.end(JSON.stringify(op(JSON.parse(buf.split('\n',1)[0])))+'\n');}catch{sock.end('{"error":"bad frame"}\n');}
});});save();server.listen(+port,'127.0.0.1',()=>console.log(server.address().port));
