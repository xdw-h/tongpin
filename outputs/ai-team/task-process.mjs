import {collectResult} from './task-results.mjs';
import {renderMarkdown} from './message-markdown.mjs';
import {formatDate,createRequestId} from './domain.mjs';
const ProgressCard={
 props:['progress','items'],
 computed:{
  plan(){return this.progress?.plan||this.items?.findLast(i=>i.type==='plan')?.plan||[];},
  goalStatus(){return ({active:'执行中',paused:'已暂停',complete:'已完成',completed:'已完成',blocked:'受阻',budget_limited:'预算已用尽'})[this.progress?.goal?.status]||'状态待核对';}
 },
 methods:{
  updated(){return formatDate(this.progress?.updatedAt);},
  stepStatus(step){return ({pending:'待执行',in_progress:'进行中',completed:'已完成'})[step.status]||'状态待核对';}
 },
 template:`<section v-if="progress?.goal" class="result-card" aria-label="任务目标">
  <h3>任务目标 · {{goalStatus}}</h3><p>{{progress.goal.objective}}</p>
  <p v-if="progress.goal.tokensUsed!=null" class="result-caption">已用 Token {{progress.goal.tokensUsed}}</p>
  <p v-if="progress.source==='history'" class="result-caption">历史记录状态 · {{updated()}}，请结合桌面当前状态核对。</p>
 </section><section v-if="plan.length" class="result-card" aria-label="执行计划">
  <h3>执行计划 · {{plan.filter(step=>step.status==='completed').length}} / {{plan.length}}</h3>
  <ol><li v-for="(step,index) in plan" :key="index">{{stepStatus(step)}} · {{step.step}}</li></ol>
  <p v-if="progress?.source==='history'" class="result-caption">来自任务历史记录。</p>
 </section><p v-if="progress?.unavailable" class="result-caption">目标和计划数据暂不可读取。</p>`
};
export function collectProcess(items=[],runtime={}){
 const result=collectResult(items,runtime),current=result.turnId?items.filter(i=>i.turnId===result.turnId):[];
 const rows=current.filter(i=>['commandExecution','fileChange','mcpToolCall','imageGeneration'].includes(i.type)||(i.type==='agentMessage'&&i.phase==='commentary'&&i.text?.trim()&&!i.questions?.length));
 return {rows,status:runtime.requestsPending?'attention':result.status};
}
export const TaskProcess={
 props:['items','runtime','historyBusy','hasMore','progress','compact','threadId','token'],
 components:{ProgressCard},
 emits:['load-more'],
 data:()=>({goalState:null,goalLoaded:false,goalBusy:false,goalError:'',pendingGoal:null,goalEpoch:0}),
 watch:{
  threadId:{immediate:true,handler(){
   this.goalEpoch++;this.goalState=null;this.goalLoaded=false;this.goalBusy=false;this.goalError='';this.pendingGoal=null;
   try{this.pendingGoal=JSON.parse(sessionStorage.getItem('tongpin-goal-action:'+this.threadId)||'null');}catch{}
   if(this.threadId&&this.token)this.refreshGoal();
  }},
  token(value){if(value&&this.threadId)this.refreshGoal();}
 },
 computed:{
  process(){return collectProcess(this.items,this.runtime);},
  shownProgress(){return this.goalLoaded?{goal:this.goalState?.goal,source:'live'}:this.progress;},
  goalLabel(){return ({active:'执行中的目标',paused:'已暂停的目标',complete:'已完成的目标',completed:'已完成的目标',blocked:'受阻的目标',budget_limited:'预算已用尽'})[this.shownProgress?.goal?.status]||'任务目标';},
  status(){return ({attention:'待你确认',inProgress:'执行中',completed:'本轮已结束',failed:'执行失败',interrupted:'已停止'})[this.process.status]||'状态待核对';}
 },
 methods:{
  renderMarkdown,
  savePendingGoal(){
   const key='tongpin-goal-action:'+this.threadId;
   if(this.pendingGoal)sessionStorage.setItem(key,JSON.stringify(this.pendingGoal));
   else sessionStorage.removeItem(key);
  },
  async goalRequest(body){
   const query='?id='+encodeURIComponent(this.threadId)+(this.pendingGoal?'&requestId='+encodeURIComponent(this.pendingGoal.requestId):'');
   const response=await fetch('/api/codex/desktop/goal'+(body?'':query),{method:body?'POST':'GET',headers:{'x-ai-team-token':this.token,...body?{'Content-Type':'application/json'}:{}},...body?{body:JSON.stringify(body)}:{},signal:AbortSignal.timeout(30000)});
   const result=await response.json();
   if(!response.ok)throw Object.assign(Error(result.error||'目标操作失败'),{status:response.status});
   return result;
  },
  async refreshGoal(){
   if(!this.threadId||!this.token)return;
   const epoch=this.goalEpoch;
   try{
    const result=await this.goalRequest();
    if(epoch!==this.goalEpoch)return;
    this.goalState=result;this.goalLoaded=true;
    if(result.canControl===false){this.goalError='';return;}
    if(this.pendingGoal){
     if(result.receipt?.state==='accepted'){this.pendingGoal=null;this.savePendingGoal();this.goalError='操作已确认完成';}
     else this.goalError='操作结果待核对，请查看原任务；不会重复执行。';
    }else this.goalError='';
   }catch(error){if(epoch===this.goalEpoch)this.goalError=error.message;}
  },
  async actGoal(action){
   if(this.goalBusy||this.pendingGoal||!this.goalLoaded||!this.goalState?.goal)return;
   if(action==='clear'&&!confirm('确认删除这个任务的目标？'))return;
   const epoch=this.goalEpoch;
   this.goalBusy=true;this.goalError='';
   this.pendingGoal={requestId:createRequestId(),threadId:this.threadId,action,version:this.goalState.version};
   try{
    this.savePendingGoal();
   }catch{
    this.pendingGoal=null;this.goalBusy=false;this.goalError='无法保存操作编号，请允许浏览器存储后重试';return;
   }
   try{
    const result=await this.goalRequest(this.pendingGoal);
    if(epoch!==this.goalEpoch)return;
    if(result.state==='accepted'){this.pendingGoal=null;this.savePendingGoal();}
    else this.goalError='操作结果待核对，请查看原任务；不会重复执行。';
    await this.refreshGoal();
   }catch(error){
    if(epoch!==this.goalEpoch)return;
    if(error.status===409){this.pendingGoal=null;this.savePendingGoal();}
    this.goalError=error.message;
   }finally{if(epoch===this.goalEpoch)this.goalBusy=false;}
  },
  releaseGoalWait(){
   if(this.goalBusy||!this.pendingGoal)return;
   if(!confirm('确认已查看桌面原任务，这次目标操作没有生效？解除等待后可继续查看和核对状态。'))return;
   this.pendingGoal=null;this.savePendingGoal();
   this.goalError='已解除本次等待。目标操作通道尚未接通，请在 Codex 桌面操作。';
  },
  title(item){return ({agentMessage:'进度说明',commandExecution:'执行命令',fileChange:'文件变更',mcpToolCall:'工具调用',imageGeneration:'生成图片'})[item.type];},
  state(item){return ({inProgress:'进行中',completed:'已完成',failed:'失败',declined:'已拒绝'})[item.status]||'';},
  stamp(item){const value=item.startedAtMs;return formatDate(typeof value==='number'&&value<1e12?value*1000:value);},
  files(item){return (item.changes||[]).map(c=>c.path).join('\n');}
 },
 template:`<div v-if="compact&&shownProgress?.goal" class="goal-actions">
   <button v-if="['paused','blocked'].includes(shownProgress.goal.status)" type="button" @click="actGoal('resume')" :disabled="goalBusy||!!pendingGoal||!goalLoaded||!goalState?.canControl" :title="goalState?.controlReason">▶ 继续目标</button>
   <button type="button" @click="actGoal('clear')" :disabled="goalBusy||!!pendingGoal||!goalLoaded||!goalState?.canControl" :title="goalState?.controlReason">删除目标</button>
   <button type="button" @click="refreshGoal" :disabled="goalBusy">核对状态</button>
   <span v-if="goalBusy" role="status">正在处理…</span>
 </div><p v-if="compact&&shownProgress?.goal&&goalLoaded&&goalState?.canControl===false" class="receipt" role="status">{{goalState.controlReason}}</p><details v-if="compact&&shownProgress?.goal" class="goal-strip" aria-label="当前任务目标">
  <summary><strong>{{goalLabel}}</strong><span>{{shownProgress.goal.objective}}</span><small v-if="shownProgress.goal.timeUsedSeconds!=null">{{Math.floor(shownProgress.goal.timeUsedSeconds/3600)}} 小时 {{Math.floor(shownProgress.goal.timeUsedSeconds%3600/60)}} 分钟</small></summary>
  <progress-card :progress="shownProgress" :items="items"></progress-card>
 </details><section v-if="!compact" class="task-process" aria-label="本轮执行过程">
  <header class="result-heading"><h2>本轮执行过程</h2><span role="status">{{status}}</span></header>
  <progress-card :progress="shownProgress" :items="items"></progress-card>
  <p class="result-caption">查看公开进度、命令和工具记录。这里不展示模型内部推理，执行结束也不代表验收通过。</p>
  <button v-if="hasMore" class="load-more" :disabled="historyBusy" @click="$emit('load-more')">加载更早记录</button>
  <div v-if="!process.rows.length" class="result-card result-empty">{{process.status==='inProgress'?'任务正在执行，公开进度将在这里更新。':'本轮暂未提供公开执行记录。'}}</div>
  <article v-for="(item,i) in process.rows" :key="item.id||i" class="result-card process-entry">
   <header><h3>{{title(item)}}</h3><span>{{state(item)}}</span><time v-if="item.startedAtMs">{{stamp(item)}}</time></header>
   <div v-if="item.type==='agentMessage'" class="markdown-content" v-html="renderMarkdown(item.text)"></div>
   <template v-else-if="item.type==='commandExecution'"><pre class="process-command">{{item.command||'未提供命令内容'}}</pre><p v-if="item.exitCode!=null" class="process-exit" :class="{failed:item.exitCode!==0}">退出码：{{item.exitCode}}</p><details v-if="item.aggregatedOutput"><summary>查看输出片段</summary><pre>{{item.aggregatedOutput}}</pre></details></template>
   <pre v-else-if="item.type==='fileChange'">{{files(item)||'未提供文件路径'}}</pre>
   <p v-else-if="item.type==='mcpToolCall'">{{item.server}} / {{item.tool}}</p>
   <p v-else>图片生成状态：{{state(item)||'待核对'}}</p>
  </article>
 </section><p v-if="compact&&goalError" class="receipt" role="status">{{goalError}} <button v-if="pendingGoal" type="button" @click="refreshGoal">核对操作结果</button> <button v-if="pendingGoal&&!goalBusy" type="button" @click="releaseGoalWait">已核对未生效</button></p>`
};
