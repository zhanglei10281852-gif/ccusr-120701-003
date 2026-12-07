import {createServer} from 'node:net';import {readFileSync,writeFileSync,renameSync} from 'node:fs';
const [unit,port='0',path]=process.argv.slice(2);let p={unit,boot:1,address:0,bytes:Array(256).fill(255),writes:[],busyTo:0,tick:0};
try{p=JSON.parse(readFileSync(path));if(p.unit!==unit)throw Error('unit');p.boot++;p.tick=0;p.busyTo=0;p.address=0;}catch(e){if(e.code!=='ENOENT')throw e;}
const save=()=>{writeFileSync(path+'.tmp',JSON.stringify(p));renameSync(path+'.tmp',path);};
function act(x){if(x.op==='inspect')return {...p,bytes:undefined};if(x.boot!==p.boot)return {error:'old boot'};
 if(x.op==='tick'&&Number.isInteger(x.to)&&x.to>=p.tick)p.tick=x.to;
 else if(x.op==='seek'&&Number.isInteger(x.address)&&x.address>=0&&x.address<256)p.address=x.address;
 else if(x.op==='read'&&Number.isInteger(x.n)&&x.n>0&&x.n<=256){const b=Buffer.from(p.bytes);const a=Buffer.alloc(x.n);for(let i=0;i<x.n;i++)a[i]=b[(p.address+i)%256];p.address=(p.address+x.n)%256;save();return {hex:a.toString('hex')};}
 else if(x.op==='write'&&p.tick>=p.busyTo&&typeof x.hex==='string'&&/^(?:[0-9a-f]{2})+$/i.test(x.hex)){
   const a=Buffer.from(x.hex,'hex');if(a.length>8)return {error:'write burst too long'};const n=x.cut_after??a.length;if(!Number.isInteger(n)||n<0||n>a.length)return {error:'cut'};
   const page=Math.floor(p.address/8)*8, offset=p.address%8;for(let i=0;i<n;i++)p.bytes[page+(offset+i)%8]=a[i];
   p.writes.push({boot:p.boot,at:p.tick,page,offset,physical_n:n});p.address=page+(offset+n)%8;p.busyTo=p.tick+5;
 }else return {error:'write busy or unknown command'};save();return {...p,bytes:undefined};}
const server=createServer(s=>{s.setEncoding('utf8');let b='';s.on('data',x=>{b+=x;if(!b.includes('\n'))return;try{s.end(JSON.stringify(act(JSON.parse(b.split('\n',1)[0])))+'\n');}catch{s.end('{"error":"frame"}\n');}});});save();server.listen(+port,'127.0.0.1',()=>console.log(server.address().port));
