import { createServer } from 'node:http';
import { readFileSync,writeFileSync,renameSync } from 'node:fs';
const [chip,port='0',path]=process.argv.slice(2);
if(!['M4','M0'].includes(chip)||!path)throw new Error('需要实验板型号');
let d={chip,boot:1,active:'A',mode:'normal',banks:{A:{build:21,format:1},B:{build:null,format:null}},battery:100,health:[]};
try{d=JSON.parse(readFileSync(path));d.boot++;d.mode='normal';}catch(e){if(e.code!=='ENOENT')throw e;}
function save(){writeFileSync(path+'.tmp',JSON.stringify(d));renameSync(path+'.tmp',path);}
function act(x){
 if(x.boot!==d.boot)return false;
 if(x.op==='load'&&['A','B'].includes(x.bank)&&x.bank!==d.active&&Number.isInteger(x.build)&&Number.isInteger(x.format)&&d.battery>=15){
    d.banks[x.bank]={build:x.build,format:x.format,loadWitness:x.witness};d.battery-=15;
 }else if(x.op==='boot-trial'&&x.bank!==d.active&&d.banks[x.bank]?.build===x.build&&x.witness==='ROM CRC okay'){
    d.mode='trial';d.trial=x.bank;
 }else if(x.op==='health'&&d.mode==='trial'&&x.bank===d.trial&&x.build===d.banks[x.bank].build&&typeof x.port==='string'){
    d.health.push({boot:d.boot,bank:x.bank,build:x.build,port:x.port,witness:x.witness,state:x.state});
 }else if(x.op==='accept'&&d.mode==='trial'&&x.bank===d.trial&&d.health.some(h=>h.boot===d.boot&&h.bank===d.trial&&h.state==='alive')){
    d.active=d.trial;d.mode='normal';delete d.trial;
 }else if(x.op==='abort'&&d.mode==='trial'){d.mode='normal';delete d.trial;}
 else return false;
 save();return true;
}
const server=createServer(async(req,res)=>{
 try{if(req.url!=='/boot')res.statusCode=404;else if(req.method==='POST'){
    const b=[];for await(const p of req)b.push(p);if(!act(JSON.parse(Buffer.concat(b))))res.statusCode=409;
 }else if(req.method!=='GET')res.statusCode=405;}catch{res.statusCode=422;}
 res.setHeader('content-type','application/json');res.end(JSON.stringify(d));
});save();server.listen(+port,'127.0.0.1',()=>console.log(server.address().port));
