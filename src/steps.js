import { validate } from './model.js';
import { isUploadAsset } from './library-delete.js';

export const steps = [
  { title: '活動資料', hint: '上傳底圖後先填寫活動名稱、日期及門店，再進入加商品。' },
  { title: '加商品', hint: '選商品、填價格；需要兩件展示時點擊「加一張」，再選並排或前後錯落。' },
  { title: '預覽提交', hint: '生成海報預覽並查看檢查結果；採購任務提交採購審核，自由編輯可直接下載。' },
];
export function stepIssues(project, step) {
  if(step===1){
    const c=project.campaign, issues=[];
    if(!c.name.trim())issues.push('請填寫活動名稱');
    if(!c.start||!c.end)issues.push('請填寫活動開始及結束日期');
    else if(c.start>c.end)issues.push('結束日期不能早於開始日期');
    if(!c.stores.trim())issues.push('請填寫適用門店');
    if(project.template==='custom'&&!project.background)issues.push('請選擇或上傳底圖');
    return issues;
  }
  if(step===2)return (project.nodes.some(n=>n.type==='product')||(project.template==='custom'&&project.background&&project.posterReuse&&project.nodes.length))?validate(project).errors:['請至少加入一件商品'];
  if(step===3)return validate(project).errors;
  return [];
}
export function firstIncomplete(project, target) {
  for(let step=1;step<target;step++){
    const issues=stepIssues(project,step);
    if(issues.length)return {step,issues};
  }
  return null;
}

export function nextAction(project, {task=false, needsSheet=false}={}) {
  if(needsSheet)return 'sheet';
  const c=project.campaign;
  if(task&&(!c.name.trim()||!c.start||!c.end||c.start>c.end||!c.stores.trim()))return 'task-details';
  if(!c.name.trim())return 'campaign-name';
  if(!c.start)return 'start-date';
  if(!c.end||c.start>c.end)return 'end-date';
  if(!c.stores.trim())return 'stores';
  if(project.template==='custom'&&!project.background)return 'background';
  const issues=stepIssues(project,2);
  if(issues.includes('請至少加入一件商品'))return project.products.some(p=>isUploadAsset(p,project.products))?'add-product':'product';
  return issues.length?'review':'preview';
}
