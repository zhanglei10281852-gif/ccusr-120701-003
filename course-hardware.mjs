import {createServer} from 'node:http';import {readFileSync,writeFileSync,renameSync} from 'node:fs';import {crc32} from 'node:zlib';
const [side,port='0',path,eeprom,reference,oldArchive]=process.argv.slice(2);
if(!['reference-seat','legacy-reader'].includes(side)||!eeprom||!reference||!oldArchive)throw Error('needs original devices');
let s={side,boot:1,confirmed:[]};
try{s=JSON.parse(readFileSync(path));if(s.side!==side)throw Error('side');s.boot++;}catch(e){if(e.code!=='ENOENT')throw e;}
const save=()=>{writeFileSync(path+'.tmp',JSON.stringify(s));renameSync(path+'.tmp',path);};
function verify(x){const p=JSON.parse(readFileSync(eeprom));if(p.unit!==String(x.unit))return false;
 if(!Number.isInteger(x.calSlot)||![32,80].includes(x.calSlot))return false;
 const installed=Buffer.from(p.bytes.slice(x.calSlot,x.calSlot+48));
 for(let i=0;i<2;i++){const b=installed.subarray(24*i,24*i+24);if(b[0]!==x.format||b[1]!==i||b.readUInt16LE(2)!==x.unit||b.readUInt16LE(4)!==x.mount||crc32(b.subarray(0,20))!==b.readUInt32LE(20))return false;}
 if(side==='legacy-reader'){
  const b=readFileSync(oldArchive);let found=0;for(let i=0;i<b.length;i+=16){const r=b.subarray(i,i+16);if(r.readUInt16LE(0)===x.oldUnit&&r[3]===1&&crc32(r.subarray(0,12))===r.readUInt32LE(12))found++;}
  if(found!==2)return false;
 }else{
  const rr=readFileSync(reference,'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const rev=rr.at(-1)?.generation;const done=rr.filter(r=>r.kind==='commit'&&r.device===String(x.unit)&&r.generation===rev&&r.certificate===x.certificate);
  if(![0,1].every(ch=>{
    const b=installed.subarray(24*ch,24*(ch+1));
    if(b.readUInt16LE(18)!==rev)return false;
    return ['low','high'].every((point,n)=>{
      const commit=done.find(r=>r.channel===ch&&r.point===point);
      const raw=rr.find(r=>r.kind==='read'&&r.channel===ch&&r.device===String(x.unit)&&r.generation===rev&&r.certificate===x.certificate&&r.point===point);
      return commit&&raw&&raw.raw===b.readUInt16LE(6+n*2)&&raw.reference===b.readInt32LE(10+n*4)&&Number.isFinite(commit.corrected);
    });
  }))return false;
 }
 return true;
}
const srv=createServer(async(req,res)=>{try{
 if(req.url!=='/course')res.statusCode=404;
 else if(req.method==='POST'){const b=[];for await(const p of req)b.push(p);const x=JSON.parse(Buffer.concat(b));
  if(x.boot!==s.boot||typeof x.challenge!=='string'||typeof x.boardToken!=='string'||!Number.isInteger(x.at)||!verify(x))res.statusCode=409;
  else{s.confirmed.push({side,boot:s.boot,challenge:x.challenge,boardToken:x.boardToken,at:x.at,unit:x.unit,format:x.format,actualRoot:x.certificate});save();}
 }else if(req.method!=='GET')res.statusCode=405;
}catch{res.statusCode=422;}res.setHeader('content-type','application/json');res.end(JSON.stringify(s));});save();srv.listen(+port,'127.0.0.1',()=>console.log(srv.address().port));
