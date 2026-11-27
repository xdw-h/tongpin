const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');

// Read only public goal/plan events from the registered conversation history.
class TaskProgress {
 constructor() { this.cache = new Map(); }
 async read(threadId) {
  try {
   const {DatabaseSync} = require('node:sqlite');
   const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
   const db = new DatabaseSync(path.join(home, 'state_5.sqlite'), {readOnly:true});
   let row;
   try { row = db.prepare('select rollout_path from threads where id=?').get(threadId); }
   finally { db.close(); }
   if (!row) return {};
   const file = fs.realpathSync(row.rollout_path);
   const relative = path.relative(path.toNamespacedPath(fs.realpathSync(path.join(home, 'sessions'))), path.toNamespacedPath(file));
   if (relative.startsWith('..') || path.isAbsolute(relative) || !file.endsWith('.jsonl')) return {};
   const stat = fs.statSync(file), cached = this.cache.get(threadId);
   if (cached?.size === stat.size && cached?.mtime === stat.mtimeMs) return cached.value;
   const value = {progressSource:'history', progressUpdatedAt:null};
   const input = fs.createReadStream(file);
   const lines = readline.createInterface({input, crlfDelay:Infinity});
   try {
    for await (const line of lines) {
     if (!line.includes('"thread_goal_updated"') && !line.includes('"plan_update"')) continue;
     let record;
     try { record = JSON.parse(line); } catch { continue; }
     if (record.type !== 'event_msg') continue;
     const event = record.payload || {};
     if (event.type === 'thread_goal_updated' && event.threadId === threadId) {
      const goal = event.goal;
      value.goal = goal ? {objective:goal.objective, status:goal.status, tokensUsed:goal.tokensUsed, tokenBudget:goal.tokenBudget, timeUsedSeconds:goal.timeUsedSeconds} : null;
      value.progressUpdatedAt = record.timestamp;
     }
     if (event.type === 'plan_update' && Array.isArray(event.plan)) {
      value.plan = event.plan.map(step=>({step:step.step, status:step.status}));
      value.planExplanation = event.explanation || '';
      value.progressUpdatedAt = record.timestamp;
     }
    }
   } finally { lines.close(); input.destroy(); }
   this.cache.set(threadId, {size:stat.size, mtime:stat.mtimeMs, value});
   if (this.cache.size > 100) this.cache.delete(this.cache.keys().next().value);
   return value;
  } catch { return {progressUnavailable:true}; }
 }
}
module.exports = {TaskProgress};
