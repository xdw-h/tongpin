const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const EXT=/\.(zip|7z|pdf|docx?|xlsx?|pptx?|csv|txt|md|json|html|svg|png|jpe?g|webp)$/i;
function allowed(file,roots){return EXT.test(file)&&!/(^|[\\/])(private|\.git|\.ssh|\.codex|node_modules|credentials)([\\/]|$)/i.test(file)&&roots.some(root=>{const rel=path.relative(root,file);return rel&&!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel);});}
class ResultFiles{
 constructor(){this.files=new Map();}
 register(threadId,source,roots){try{if(typeof source!=='string'||source.startsWith('\\\\')||!path.isAbsolute(source))return null;const file=fs.realpathSync(source),resolvedRoots=roots.filter(Boolean).flatMap(r=>{try{return [fs.realpathSync(r)];}catch{return [];}});if(!allowed(file,resolvedRoots))return null;const stat=fs.statSync(file);if(!stat.isFile()||stat.size>100*1024*1024)return null;const id=createHash('sha256').update(threadId+'\0'+file).digest('hex');this.files.set(id,{id,threadId,path:file,roots:resolvedRoots,name:path.basename(file),size:stat.size});if(this.files.size>10000)this.files.delete(this.files.keys().next().value);return {id,name:path.basename(file),size:stat.size};}catch{return null;}}
 decorate(data,threadId,roots=[]){
  return data.map(item=>{
   if(item.type!=='agentMessage')return item;
   const text=String(item.text||'').replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g,''),artifacts=[];
   const sources=[...text.matchAll(/(?<!!)\[[^\]\n]*\]\((?:<([^>]+)>|([^\s)]+))\)/g)].map(match=>match[1]||match[2]);
   for(const citation of text.matchAll(/:{1,2}codex-file-citation\{([^}]*)\}/g)){
    const source=citation[1].match(/\bpath="([^"]+)"/)?.[1];
    if(source)sources.push(source);
   }
   for(let source of sources){
    try{source=decodeURI(source);}catch{}
    source=source.replace(/:([0-9]+)(?::[0-9]+)?$/,'');
    if(/^\/[A-Za-z]:[\\/]/.test(source))source=source.slice(1);
    const file=this.register(threadId,source,roots);
    if(file&&!artifacts.some(f=>f.id===file.id))artifacts.push(file);
   }
   return {...item,artifacts};
  });
 }
 resolve(threadId,id){const file=/^[a-f0-9]{64}$/.test(id||'')&&this.files.get(id);if(!file||file.threadId!==threadId||fs.realpathSync(file.path)!==file.path||!allowed(file.path,file.roots))throw Error('产物不存在或不属于当前任务');const stat=fs.statSync(file.path);if(!stat.isFile()||stat.size>100*1024*1024)throw Error('产物不可用');return {...file,size:stat.size,mime:'application/octet-stream'};}
}
module.exports={ResultFiles};
