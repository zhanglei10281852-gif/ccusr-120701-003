import {createServer} from 'node:net';import {readFileSync,writeFileSync,renameSync} from 'node:fs';
const [port='0',path]=process.argv.slice(2);let s={boot:1,clock:0,holder:null,energy:0,observations:[]};
try{s=JSON.parse(readFileSync(path));s.boot++;s.clock=0;}catch(e){if(e.code!=='ENOENT')throw e;}
function save(){writeFileSync(path+'.tmp',JSON.stringify(s));renameSync(path+'.tmp',path);}
function apply(x){if(x.op==='read')return s;if(x.boot!==s.boot||!Number.isInteger(x.at)||x.at<s.clock)return {error:'boot/time'};
 if(x.op==='attach'&&s.holder===null&&typeof x.chip==='string'&&typeof x.lead==='string'&&x.witness==='contact-closed')s.holder={chip:x.chip,lead:x.lead,at:x.at};
 else if(x.op==='sample'&&s.holder?.chip===x.chip&&s.holder.lead===x.lead&&Number.isFinite(x.mv)&&Number.isFinite(x.ma)&&x.ma>=0){s.observations.push({...x});}
 else if(x.op==='detach'&&s.holder?.chip===x.chip&&s.holder.lead===x.lead&&x.witness==='contact-open'){s.observations.push({...x});s.holder=null;}
 else return {error:'local contact'};s.clock=x.at;save();return s;}
const srv=createServer(c=>{c.setEncoding('utf8');let b='';c.on('data',s=>{b+=s;if(!b.includes('\n'))return;try{c.end(JSON.stringify(apply(JSON.parse(b.split('\n',1)[0])))+'\n');}catch{c.end('{"error":"input"}\n');}});});save();srv.listen(+port,'127.0.0.1',()=>console.log(srv.address().port));
