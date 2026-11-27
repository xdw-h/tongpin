const {spawn} = require('node:child_process');
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {ReceiptStore} = require('./receipt-store.cjs');

function version(goal) {
 return createHash('sha256').update(JSON.stringify(goal ? [goal.objective,goal.status,goal.createdAt] : null)).digest('hex');
}

class GoalControl {
 constructor({owner,desktop,ledgerPath,executable}={}) {
  this.owner=owner;
  this.desktop=desktop;
  this.store=new ReceiptStore(ledgerPath);
  const directory=path.join(os.homedir(),'AppData/Local/OpenAI/Codex/bin');
  let bundled;
  try {
   bundled=fs.readdirSync(directory).map(name=>path.join(directory,name,'codex.exe'))
    .filter(file=>fs.existsSync(file)).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs)[0];
  } catch {}
  this.executable=executable||process.env.AI_TEAM_CODEX_BIN||bundled||'codex';
  this.pending=new Map();
  this.busy=new Set();
  this.sequence=0;
 }
 async connect() {
  if(this.ready)return;
  if(this.connecting)return this.connecting;
  this.connecting=(async()=>{
   const child=spawn(this.executable,['app-server','--listen','stdio://'],{windowsHide:true,stdio:['pipe','pipe','ignore']});
   this.child=child;
   const lines=readline.createInterface({input:child.stdout});
   lines.on('line',line=>{
    let message;
    try { message=JSON.parse(line); } catch { return; }
    const request=this.pending.get(message.id);
    if(!request)return;
    this.pending.delete(message.id);
    if(message.error){
     const ownerConflict=/already has an active writer/i.test(message.error.message||'');
     request.reject(Object.assign(Error(ownerConflict?'目标正由 Codex 桌面独占，接口拒绝了操作。请在桌面原任务中操作目标。':'Codex 目标操作失败，请刷新状态后核对'),{definitiveRejection:true,ownerConflict}));
    }
    else request.resolve(message.result);
   });
   const closed=()=>{
    if(this.child!==child)return;
    this.child=null;this.ready=false;
    for(const request of this.pending.values())request.reject(Error('目标连接已断开，请刷新状态'));
    this.pending.clear();lines.close();
   };
   child.on('error',closed);
   child.on('exit',closed);
   await this.call('initialize',{clientInfo:{name:'tongpin_goal_control',version:'1'},capabilities:{experimentalApi:true}});
   child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
   this.ready=true;
  })().finally(()=>{this.connecting=null;});
  return this.connecting;
 }
 call(method,params) {
  return new Promise((resolve,reject)=>{
   const id=++this.sequence;
   const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('目标请求超时，请核对状态'));},15000);
   this.pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
   try { this.child.stdin.write(JSON.stringify({id,method,params})+'\n'); }
   catch(error) { this.pending.delete(id);clearTimeout(timer);reject(error); }
  });
 }
 async read(threadId) {
  await this.connect();
  const {goal}=await this.call('thread/goal/get',{threadId});
  return {goal,version:version(goal),source:'live',canControl:false,controlReason:'继续和删除目标尚未接通桌面控制通道'};
 }
 async act(input) {
  const old=this.store.get(input.requestId);
  if(old) {
   if(old.threadId!==input.threadId||old.action!==input.action||old.version!==input.version)throw Error('操作编号冲突，请刷新');
   return old;
  }
  if(this.busy.has(input.threadId))throw Error('此任务的目标操作正在处理，请核对状态');
  this.busy.add(input.threadId);
  try {
   const current=await this.read(input.threadId);
   if(!current.goal||current.version!==input.version)throw Error('目标已变化，请刷新后重新操作');
   if(input.action==='resume') {
    if(!['paused','blocked'].includes(current.goal.status))throw Error('当前目标无法继续，请刷新状态');
    const summary=await this.desktop.summary(input.threadId);
    const status=typeof summary.liveStatus==='object'?summary.liveStatus.type:summary.liveStatus;
    if(['active','running','needsAttention'].includes(status)||summary.latestTurn?.status==='inProgress')throw Error('任务正在执行或等待确认，请先处理当前轮次');
    await this.owner.discover(input.threadId);
   }
   const job={...input,state:'sending',createdAt:new Date().toISOString()};
   const reservation=this.store.reserve(job);
   if(!reservation.created){
    if(reservation.job.threadId!==input.threadId||reservation.job.action!==input.action||reservation.job.version!==input.version)throw Error('操作编号冲突，请刷新');
    return reservation.job;
   }
   let goalChanged=false;
   try {
    if(input.action==='clear') {
     await this.call('thread/goal/clear',{threadId:input.threadId,origin:'user'});
     goalChanged=true;
     if((await this.read(input.threadId)).goal)throw Error('目标删除尚未确认');
    } else {
     await this.call('thread/goal/set',{threadId:input.threadId,status:'active',origin:'user'});
     goalChanged=true;
     if((await this.read(input.threadId)).goal?.status!=='active')throw Error('目标状态尚未确认');
     // Continue through the desktop owner so the existing task retains its permissions and tools.
     const result=await this.owner.start(input.threadId,[{type:'text',text:'继续执行当前任务目标，按原任务已有约束推进。'}]);
     if(!result?.turn?.id&&!result?.result?.turn?.id)throw Error('原任务未确认继续执行');
    }
    job.state='accepted';
   } catch(error) {
    job.state=!goalChanged&&error.definitiveRejection?'rejected':'unknown';
    job.error=error.message;
   }
   job.updatedAt=new Date().toISOString();
   try { this.store.update(job); } catch { job.state='unknown'; }
   return job;
  } finally { this.busy.delete(input.threadId); }
 }
}

function createGoalApi({owner,desktop,ledgerPath},json,body) {
 const control=new GoalControl({owner,desktop,ledgerPath:ledgerPath?ledgerPath+'.goals':undefined});
 return async(req,res,url)=>{
  if(url.pathname!=='/api/codex/desktop/goal')return false;
  try {
   const input=req.method==='GET'?{threadId:url.searchParams.get('id')}:await body(req);
   if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(input.threadId||''))throw Error('任务编号无效');
   if(req.method==='GET'){
    const requestId=url.searchParams.get('requestId');
    let receipt;
    if(requestId){
     receipt=control.store.get(requestId);
     if(receipt&&receipt.threadId!==input.threadId)throw Error('操作不属于当前任务');
    }
    json(res,200,{...await control.read(input.threadId),receipt:receipt?{state:receipt.state,action:receipt.action}:null});
   }
   else if(req.method==='POST') {
    if(!['resume','clear'].includes(input.action)||!/^[a-f0-9]{64}$/.test(input.version||'')||!/^[a-zA-Z0-9-]{8,80}$/.test(input.requestId||''))throw Error('目标操作参数无效');
    // The separate app-server cannot acquire a task already owned by the desktop.
    // Keep mutations unavailable until an owner-routed goal protocol is supported.
    json(res,409,{state:'rejected',error:'继续和删除目标尚未接通桌面控制通道'});
    return true;
   } else json(res,405,{error:'请求方法无效'});
  } catch(error) { json(res,409,{error:error.message}); }
  return true;
 };
}
module.exports={GoalControl,createGoalApi};
