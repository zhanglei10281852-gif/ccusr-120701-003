import {createServer} from 'node:net';import {readFileSync,writeFileSync,renameSync} from 'node:fs';import {crc32} from 'node:zlib';
const [unit,port='0',disk,norDisk,referenceCourse,legacyCourse]=process.argv.slice(2);let s={unit,boot:1,clock:0,publish:null,history:[]};
try{s=JSON.parse(readFileSync(disk));if(s.unit!==unit)throw Error('unit');s.boot++;s.clock=0;s.publish=null;}catch(e){if(e.code!=='ENOENT')throw e;}
const save=()=>{writeFileSync(disk+'.tmp',JSON.stringify(s));renameSync(disk+'.tmp',disk);};
function act(x){if(x.op==='read')return s;if(x.boot!==s.boot||!Number.isInteger(x.at)||x.at<s.clock)return {error:'boot/clock'};
 if(x.op==='inspect-bank'&&['A','B'].includes(x.bank)&&Number.isInteger(x.length)&&x.length>=28&&x.length<=192){
  const chip=JSON.parse(readFileSync(norDisk));const offset=x.bank==='B'?256:0;const bytes=Buffer.from(chip.bytes.slice(offset,offset+x.length));
  const d={unit,bank:x.bank,romBoot:s.boot,norBoot:chip.boot,at:x.at,physicalCrc:crc32(bytes),stack:bytes.readUInt32LE(0),reset:bytes.readUInt32LE(4),aux:[bytes.readUInt32LE(16),bytes.readUInt32LE(24)]};s.history.push(d);s.clock=x.at;save();return d;
 }else if(x.op==='watchdog'&&Number.isInteger(x.window)&&x.window>0&&typeof x.challenge==='string'&&typeof x.boardToken==='string'){
  s.publish={expires:x.at+x.window,challenge:x.challenge,boardToken:x.boardToken,window:x.window,kicks:[]};
 }else if(x.op==='kick'&&s.publish?.challenge===x.challenge&&s.publish.boardToken===x.boardToken&&x.at<s.publish.expires&&typeof x.actualSide==='string'){
  const actualFile={'reference-seat':referenceCourse,'legacy-reader':legacyCourse}[x.actualSide];
  if(referenceCourse||legacyCourse){
    if(!actualFile)return {error:'no physical course port'};
    const proof=JSON.parse(readFileSync(actualFile));
    const live=proof.confirmed.find(r=>r.boot===proof.boot&&r.side===x.actualSide&&r.challenge===x.challenge&&r.boardToken===x.boardToken&&r.at<=x.at&&r.at>=s.publish.expires-s.publish.window);
    if(!live)return {error:'missing local course evidence'};
  }
  s.publish.kicks.push({at:x.at,actualSide:x.actualSide});
 }else if(x.op==='final'&&s.publish?.challenge===x.challenge&&x.at>=s.publish.expires){
  s.history.push({unit,romBoot:s.boot,at:x.at,watchdog:s.publish});s.publish=null;
 }else return {error:'ROM witness'};s.clock=x.at;save();return s;
}
const srv=createServer(c=>{c.setEncoding('utf8');let b='';c.on('data',p=>{b+=p;if(!b.includes('\n'))return;try{c.end(JSON.stringify(act(JSON.parse(b.split('\n',1)[0])))+'\n');}catch{c.end('{"error":"frame"}\n');}});});save();srv.listen(+port,'127.0.0.1',()=>console.log(srv.address().port));
