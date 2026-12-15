import {replacePictureAsset,repairPairedPriceBindings,setSecondPrice,pictureCode,applyPriceRange,secondPicture} from './paired-prices.js';
import {background,busyStart,busyEnd} from './busy.js';
import {createEditLock} from './edit-lock.js';
import {latestOnly} from './latest.js';
import {openSendBack,sendBackNotice,chooseNextMail,nextMailNotice} from './send-back.js';
import {swapResult,libraryResult,reviewSignBlock} from './review-mode.js';
import {productTableHTML} from './product-table.js';
import {strikeText,richRuns,BOLD_WEIGHT,TEXT_FONTS,textFamily} from './rich-text.js';
import {priceTagNode,priceTagLabel,validPriceTag} from './price-tag.js';
import {applyPdfReconstruction} from './pdf-rebuild.js';
import {importPdfPage} from './pdf-import.js';
import {posterMasks,paintedPosterMasks,switchPosterReuse} from './poster-reuse.js';
import {installPosterReuse} from './poster-reuse-ui.js';
import {installPosterAuto} from './poster-auto-ui.js';
import {applyAutoReplace} from './poster-auto.js';
import {applyProductLayout,overlappingText,repairProjectText,separateImageFromText} from './product-layout.js';
import {setFontSize,requestedFontSize,priceSizeForDigitMm,priceDigitMm} from './font-settings.js';
import {isUploadAsset,assetUsers,deleteLibraryAsset} from './library-delete.js';
import {rememberCutout,recoverCutout,cutoutProgress} from './cutout-recovery.js';
import {newProject,newProjectFromPoster,backgroundChoices} from './new-project.js';
import {EditorHistory,copyProject,alignNodes,snapPosition} from './editor-history.js';
import {posterPdf,PAPERS} from './print-pdf.js';
import {splitBrand,retailText,canvasPrimitives,canvasMeasure,region,defaultRegions,setRegionBox,alignProductText,retailRegions,offer,retailPageErrors,retailErrors} from './retail.js';
import {cutoutSource,cutoutResponse,cutoutFailure} from './cutout-client.js';
import {cleanTemplateElements} from './template-layout.js';
import {RETAIL_THEMES,REGIONS,regionOf,themeOf,moduleTheme,autoTerms,LEGACY_TERMS} from './poster-themes.js';
import {iconNode,containIcon} from './icon-assets.js';
import {productMetrics,imageRegion,imageRatio} from './auto-layout.js';
import {withDpi} from './png.js';
import {loadPosterFonts} from './fonts.js';
import {standardSpec,STANDARD_SPECS} from './standard-specs.js';
import {sizeInfo,exportInfo,resizeProject,backgroundBox,upgradeCanvasCoordinates,displaySize,clampNodeTransform} from './sizing.js';
import { archiveVersion, listArchives, getArchive, getArchiveDetails, deleteArchiveVersion, deleteCampaign, waitForArchive, setArchiveBase, archiveBase, archiveSaving, setArchiveContent, archiveContent } from './archive.js';
import { matchCampaign, applyCampaign, snapshotCampaignImages } from './campaign-import.js';
import { createFabricEditor } from './fabric-editor.js';
import { steps, stepIssues, firstIncomplete, nextAction } from './steps.js';
import { uid, defaultProject, touch, log, validate, transition, productNode, arrange, textEntries, priceLabel, parseBackup, restoreProject } from './model.js';
import { moveProductTo, moveLayer, productOrder, attachFollowers, moveFollowers } from './product-order.js';
import { reviewProductPanel, reviewSummary, commentPins } from './review-mode.js';
import { flagSrc, flagBox, flagByCode, needsOrigin, originOptions, setOrigin, NO_ORIGIN } from './origin-flag.js';
import { pictures, ensurePictures, drawnPicture, shadowStyle, rotatePicture, quarter, addPicture, layoutPictures, autoLayoutPictures, growPictures, removePicture, pictureAt, cycleOverlap, movePicture, mergeProducts } from './composition.js';
import { GROUP_MODES, availableGroupLayouts, recommendGroupLayout, measured, swapGroup, contentBox, layoutReason } from './group-layout.js';
import { backgrounds } from './catalog.js';
import { UploadProductProvider, readImage, loadProject, saveProject, savePosterPdf, loadPosterPdf, posterPdfIds } from './products.js';

const $ = selector => document.querySelector(selector);
let WIDTH=900,HEIGHT=1280,backgroundEditing=false,backgroundMoving=false,pageEditing=false;
const canvas = $('#poster'), ctx = canvas.getContext('2d');
let project = defaultProject(), provider, selected = null, focusField = null, saveTimer, drag = null, pendingSave = Promise.resolve(), dirty = false, saveSequence = 0;
let selectedPicture = null, pictureSelectionExplicit=false;
let lastArchived=null;
let archiveTimer, archiveQueue=Promise.resolve(), archiveOffset=0, viewedArchive=null;
let generatedPoster = null, generating = false, fabricEditor = null, cutoutDraft = null, campaignImport = null;
// 編輯鎖（src/edit-lock.js）；在此建立：載入時開啟任務（下面的 openFromWorkflow）已會用到。
const editLocks=createEditLock({campaign:()=>project.archiveCampaignId,canEditNow:()=>canEditTaskNow(),taskMode:()=>taskMode(),
 request:(...args)=>workflowFetch(...args),background,onAcquired:()=>{if(fabricEditor)draw();},onLockedByOther:()=>clearTimeout(archiveTimer),
 toast:message=>toast(message),$});
let workflowItem = null;  // 目前項目對應的採購任務；renderSteps 用它判斷是否略過「活動資料」
let pendingSheetStamp = null;
const campaignImportSeq=latestOnly();   // 只採用最後一次匯入活動表
const taskSheetSources=new WeakMap();
function verifySheetStamp(source){
  if(source&&(!taskMode()||source.campaign!==workflowItem.campaign_id||source.stamp!==workflowItem.sheet?.uploaded_at))
    throw new Error('任務或活動表已更新，請重新匯入最新活動表');
}
let submittingReview = false;  // 正在提交採購審核
let swapFound = null;  // 「更換商品」查詢到的商品（swapFound.nodeId：查詢時的商品卡）
const lookupSeq = latestOnly();     // 只採用最新一次查詢的回應
let lastSignedKey = '';  // 上次畫出星星時的已核對商品
let lastTypedAt = 0;  // 最近一次輸入的時間（檢查其他人的修改時，正在輸入就先不自動載入）
let remoteChange = null;  // 其他人已保存了新內容而本頁有未保存的修改：{digest, who, owner}；期間暫停自動保存
// 提示只屬於當時的項目：切換任務、開啟存檔或匯入後不可沿用到新項目（新開啟的內容就是伺服器版本）。
function activeRemoteChange(){if(remoteChange&&remoteChange.owner!==project)remoteChange=null;return remoteChange;}
let confirming = null;  // 正在確認的動作；完成前按鈕不可再按（連按兩下不會代確認下一步，伺服器亦按 stage 拒絕重複的確認）
let openingWorkflow = null;  // 正在切換到的流程項目（模組求值期間 openFromWorkflow 就會用到）  // 下一次 Excel 匯入來自任務哪一次上傳的活動表
const images = new Map();
const editHistory=new EditorHistory();let historyOwner=null,historyTravel=false,activeRegion='price',editingRegion=false;
function historyButtons(){$('#undo-edit').disabled=!editHistory.past.length;$('#redo-edit').disabled=!editHistory.future.length;}
function recordHistory(){if(historyOwner!==project){editHistory.reset(project);historyOwner=project;}else if(!historyTravel)editHistory.record(project);historyButtons();}

const statusNames = { draft: '草稿', review: '待校對', approved: '已校對' };
const templatePaths = { membership: 'output/evaluation/membership-background-v1.png', promotion: 'output/evaluation/promotion-background-v1.png' };
const esc = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function toast(message) { $('#toast').textContent = message; $('#toast').hidden = false; clearTimeout(toast.timer); toast.timer = setTimeout(() => $('#toast').hidden = true, 4500); }
// 生成預覽後把海報圖片一併存檔，任務列表及活動存檔才有縮圖。內容未改時伺服器只更新圖片，不當作修改。
// 伺服器沒有保存這次內容（已有較新的版本）。
const archiveRejected=receipt=>receipt?.stored===false&&receipt.reason==='stale';
const STALE_MESSAGE='伺服器未存檔：伺服器已有較新的版本，這次修改沒有保存；請按上方「載入最新內容」（不在任務中時請重新開啟）';
// 切換、開啟其他項目或簽名前先保存目前內容：伺服器以「過期」拒絕（沒有保存）時停止，不可當作已保存而繼續。
async function saveBeforeLeaving(target){
  const receipt=await waitForArchive(archiveVersion(target));
  if(archiveRejected(receipt))throw new Error(STALE_MESSAGE);
  return receipt;
}
function archivePreview(poster){
  if(!poster||taskLocked()||!canEditPosters()&&!reviewMode())return;
  const owner=project;
  archiveQueue=archiveQueue.catch(()=>{}).then(async()=>{
    if(project!==owner||generatedPoster!==poster||project.revision!==poster.revision)return;  // 已有新的修改或預覽
    const receipt=await archiveVersion(poster.snapshot,{poster:poster.blob});
    if(project!==owner)return;
    if(archiveRejected(receipt)){$('#archive-status').textContent=STALE_MESSAGE;return;}
    lastArchived={owner,revision:poster.revision,receipt};$('#archive-status').textContent=`✓ 海報預覽已存檔 #${receipt.sequence}`;
    if(taskMode())loadWorkflowItem();
  }).catch(error=>{
    if(project!==owner)return;
    $('#archive-status').textContent='海報預覽未存檔：'+error.message;
    if(error.status===423)loadWorkflowItem();
  });
}
// immediate：立即排入保存佇列（不等 1.8 秒），之後 await archiveQueue 即包括這次保存。
function scheduleArchive({immediate=false}={}) {
  project.archiveCampaignId ||= uid();
  clearTimeout(archiveTimer);
  // 其他人已保存新內容：暫停自動保存（保存只會被拒），等使用者載入最新內容。
  if(lockedByOther()){$('#archive-status').textContent=`${editLocks.current().holder} 正在編輯：此頁只可查看，修改不會保存`;return;}
  if(activeRemoteChange()&&taskMode()){$('#archive-status').textContent='其他人已保存新內容：已暫停自動保存，請先載入最新內容';return;}
  // 採購沒有編輯權限：只保存核對中的海報，自己瀏覽器的草稿不上傳。
  if(!canEditPosters()&&!reviewMode())return;
  // 待最終審批／已批核的任務已鎖定：伺服器拒絕保存，改動只留在此瀏覽器。
  if(taskLocked()){$('#archive-status').textContent='海報已鎖定，修改不會保存到伺服器';return;}
  $('#archive-status').textContent='伺服器存檔待同步';
  // 只保存排程當時的項目及修訂：計時期間切換到另一項目（例如開啟任務）時不可改為保存新開啟的內容
  // （那是伺服器上的版本，存回去會被當作修改而清除其他人的確認）；之後真的修改會再排程。
  const scheduledFor=project,scheduledRevision=project.revision;
  if(immediate&&lastArchived?.owner===project&&lastArchived.revision===project.revision){$('#archive-status').textContent=`✓ 伺服器已存檔 #${lastArchived.receipt.sequence}`;return;}
  const run=()=>{
    if(project!==scheduledFor)return;
    const owner=project,revision=project.revision;
    if(revision!==scheduledRevision&&lastArchived?.owner===owner&&lastArchived.revision===revision)return;   // 已同步
    archiveQueue=archiveQueue.catch(()=>{}).then(async()=>{
      if(project!==owner||project.revision!==revision)return; // superseded queued draft
      const receipt=await archiveVersion(owner,{onProgress(progress){
        if(project!==owner||project.revision!==revision)return;
        $('#archive-status').textContent=progress.phase==='check'?'正在核對圖片同步狀態':progress.phase==='upload'&&progress.total?`正在上傳新增圖片 ${progress.done}/${progress.total}`:'正在保存活動資料';
      }});
      if(project===owner&&project.revision===revision){
        // 伺服器以「過期」拒絕（已有較新的版本）：沒有保存，不可顯示已存檔或記為已同步。
        if(archiveRejected(receipt)){$('#archive-status').textContent=STALE_MESSAGE;markRemoteChange();}
        else{lastArchived={owner,revision,receipt};$('#archive-status').textContent=`✓ 伺服器已存檔 #${receipt.sequence}`;}
      }
      // 保存可能改變任務狀態（例如審核期間修改會退回製作中），重新讀取以更新按鈕。
      if(receipt?.stored&&project===owner&&taskMode())loadWorkflowItem();
    }).catch(error=>{
      if(project===owner&&project.revision===revision)$('#archive-status').textContent='伺服器未存檔：'+error.message;
      if(error.status===409&&error.detail?.code==='conflict'&&project===owner)markRemoteChange();
      if(error.status===423&&project===owner)loadWorkflowItem();  // 剛被鎖定：更新編輯列
    });
  };
  if(immediate)run();else archiveTimer=setTimeout(run,1800);
}
// 離開目前項目（切換、開啟存檔或任務、建立新項目）前：剛做的修改仍在本機保存的延遲中時立即保存，不可取消或留到切換後才保存
// （本機草稿只有一個位置，切換後才保存會寫成另一個項目）。返回整個本機保存佇列。
function flushLocalSave(owner){
  if(saveTimer&&dirty&&project===owner){
    clearTimeout(saveTimer);saveTimer=null;const snapshot=copyProject(owner);
    pendingSave=pendingSave.catch(()=>{}).then(()=>saveProject(snapshot)).catch(error=>{const message=error?.code==='DRAFT_CONFLICT'?error.message:`瀏覽器儲存失敗，請匯出專案備份以免遺失（${error?.name&&error.name!=='Error'?error.name+'：':''}${error?.message||'未知原因'}）`;$('#save-status').textContent=message;toast(message);});
  }
  return pendingSave;
}
// toServer=false：只存本機草稿（開啟任務、自動載入他人修改時用：內容即伺服器上的版本，不可當作自己的修改再存回伺服器，
// 否則會令伺服器以為有人改了海報，而清除其他人的確認及逐件核對）。
function queueSave(toServer=true) {
  if(toServer)scheduleArchive();
  // 任務的內容只以伺服器為準，不存本機草稿（本機草稿位置留給自由編輯；避免瀏覽器儲存失敗及舊草稿蓋過伺服器內容）。
  if(taskMode()){clearTimeout(saveTimer);saveTimer=null;dirty=false;$('#save-status').textContent='任務內容只存伺服器';return;}
  const sequence = ++saveSequence;
  dirty = true; $('#save-status').textContent = '正在儲存…'; clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const snapshot = copyProject(project);
    pendingSave = pendingSave.catch(() => {}).then(() => saveProject(snapshot)).then(() => {
      if (sequence === saveSequence) {
        dirty = false; $('#save-status').textContent = '✓ 已儲存至此瀏覽器';
      }
    }).catch(error => {
      const message=error?.code==='DRAFT_CONFLICT'?error.message:`瀏覽器儲存失敗，請匯出專案備份以免遺失（${error?.name&&error.name!=='Error'?error.name+'：':''}${error?.message||'未知原因'}）`;
      $('#save-status').textContent=message;toast(message);
    });
  }, 250);
}
window.addEventListener('beforeunload', e => { if (dirty || (taskMode() && localUnsaved() && (canEditPosters() || reviewMode()))) { e.preventDefault(); e.returnValue = ''; } });
function edited(message) { recordHistory();touch(project, message); invalidatePreview();renderSteps(); queueSave(); renderStatus(); renderChecks(); renderTextResults(); renderBatchCutout(); renderWorkflowReview(); draw(); }
function getImage(src) {
  if (!src) return null;
  if(fabricEditor){
    const loaded=fabricEditor.loadedImage?.(src);
    if(loaded)return loaded;
    // Probes of new assets only need the image for the duration of decode/measurement.
    const image=new Image();image.src=src;return image;
  }
  if (!images.has(src)) {
    const image = new Image(); images.set(src, image);
    image.onload = () => {if(images.get(src)===image)draw();};
    image.onerror = () => toast('有圖片無法載入，請重新上傳或檢查底圖路徑'); image.src = src;
  }
  return images.get(src);
}
// 自動縮字：由設定字號逐步縮小，直到全部文字放得進區域（最小 6px），不截成省略號。
function fittedFontSize(context,text,width,height,size,weight,lineHeight,family){
  let current=size;
  while(current>6&&lines(context,text,0,0,width,current,'#000',Infinity,weight,'left',lineHeight,family,true)*current*lineHeight>height+.5)current=Math.max(6,current*.94);
  return current;
}
function roundRect(context, x, y, w, h, radius, fill) { context.fillStyle = fill; context.beginPath(); context.roundRect(x,y,w,h,radius); context.fill(); }
// dry：只計算需要的行數（自動縮字用），不繪製；返回行數。
function lines(context, text, x, y, maxWidth, fontSize, color, maxLines = 2, weight = '400', align = 'left', lineHeight = 1.3, family = TEXT_FONTS.default, dry = false) {
  const font=bold=>`${bold?BOLD_WEIGHT:weight} ${fontSize}px ${family}`;
  context.textAlign='left';context.font=font(false);context.fillStyle = color; context.textBaseline = 'top';
  const {chars,marks,bold}=strikeText(text);
  // 每行記錄字元及其刪除線、粗體標記；粗體段落需用自己的字重量度寬度。
  const measure=(line,heavy)=>richRuns(line,[],heavy).reduce((sum,run)=>{context.font=font(run.bold);return sum+context.measureText(run.text).width;},0);
  const draw=(row,line,flags,heavy,suffix='')=>{
    if(dry)return;
    const all=[...line,...suffix],allFlags=[...flags,...[...suffix].map(()=>false)],allBold=[...heavy,...[...suffix].map(()=>false)];
    const width=measure(all,allBold),top=y+row*fontSize*lineHeight;let left=x+(align==='center'?(maxWidth-width)/2:align==='right'?maxWidth-width:0);
    for(const run of richRuns(all,allFlags,allBold)){
      context.font=font(run.bold);context.fillText(run.text,left,top);const end=left+context.measureText(run.text).width;
      if(run.strike){context.save();context.strokeStyle=color;context.lineWidth=Math.max(.7,fontSize*.05);context.beginPath();context.moveTo(left,top+fontSize*.55);context.lineTo(end,top+fontSize*.55);context.stroke();context.restore();}
      left=end;
    }
    context.font=font(false);
  };
  let line=[],flags=[],heavy=[],row=0;
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    if (char === '\n' || measure([...line,char],[...heavy,bold[i]]) > maxWidth) {
      if (row === maxLines - 1) { while (line.length && measure([...line,'…'],[...heavy,false]) > maxWidth) {line.pop();flags.pop();heavy.pop();} draw(row,line,flags,heavy,'…'); return Infinity; }
      draw(row,line,flags,heavy); row++;
      [line,flags,heavy] = char === '\n' ? [[],[],[]] : [[char],[marks[i]],[bold[i]]];
    } else { line.push(char); flags.push(marks[i]); heavy.push(bold[i]); }
  }
  draw(row,line,flags,heavy);
  return row+1;
}
function draw(target = ctx, exporting = false, scene = project) {
  const {w:WIDTH,h:HEIGHT}=sizeInfo(scene);
  if(target===ctx && !exporting && fabricEditor){fabricEditor.update(scene,selected,backgroundEditing,backgroundMoving,editingRegion?activeRegion:null);return;}
  if(target===ctx&&!exporting){const view=displaySize(scene,Number($('#poster-zoom').value)/100);canvas.style.width=`${view.width}px`;canvas.style.height=`${view.height}px`;canvas.style.maxWidth='none';}
  if(target===ctx&&!exporting&&(canvas.width!==Math.round(WIDTH)||canvas.height!==Math.round(HEIGHT))){canvas.width=Math.round(WIDTH);canvas.height=Math.round(HEIGHT);}
  target.clearRect(0,0,WIDTH,HEIGHT); target.fillStyle = '#fff5df'; target.fillRect(0,0,WIDTH,HEIGHT);
  const background = scene.template === 'custom' ? scene.background : templatePaths[scene.template];
  if (background) {
    const image = getImage(background);
    if (image?.complete && image.naturalWidth) {
      const box=backgroundBox(scene,image.naturalWidth,image.naturalHeight);
      target.drawImage(image,box.x,box.y,box.w,box.h);
      if(backgroundEditing&&!exporting){target.save();target.strokeStyle='#296b47';target.lineWidth=3;target.strokeRect(box.x,box.y,box.w,box.h);target.fillStyle='#296b47';target.fillRect(box.x+box.w-9,box.y+box.h-9,18,18);target.restore();}
    }
  } else {
    for(const item of cleanTemplateElements(scene)){
      if(item.type==='image'){const image=getImage(item.src);if(image?.complete&&image.naturalWidth)target.drawImage(image,item.x,item.y,item.w,item.h);}
      else if(item.type==='rect'){target.fillStyle=item.color;target.fillRect(item.x,item.y,item.w,item.h);}
      else{
        let font=item.font;
        // Fit the complete text into the reserved lines, including long store lists.
        while(font>1){target.font=`${item.weight} ${font}px "PingFang TC", "Microsoft JhengHei", sans-serif`;if(target.measureText(item.value).width<=item.w*item.lines*.96)break;font*=.94;}
        // 直排文字（如海報編號）：以 (x,y) 為左下角，由下而上書寫。
        if(item.angle){target.save();target.translate(item.x,item.y);target.rotate(item.angle*Math.PI/180);lines(target,item.value,0,0,item.w,font,item.color,item.lines,String(item.weight));target.restore();}
        else lines(target,item.value,item.x,item.y,item.w,font,item.color,item.lines,String(item.weight));
      }
    }
  }
  for(const m of paintedPosterMasks(scene)){target.fillStyle=m.color;target.fillRect(m.x,m.y,m.w,m.h);}
  for (const n of scene.nodes) {
    target.save();
    if(n.type==='imageIcon'){
      const asset=(scene.icons||[]).find(a=>a.id===n.iconId),image=getImage(asset?.imageUrl);
      if(image?.complete&&image.naturalWidth){const box=containIcon(n,image.naturalWidth,image.naturalHeight);target.drawImage(image,box.x,box.y,box.w,box.h);}
    } else if (n.type === 'product') {
      const {font,padding,priceSize}=productMetrics(n.h,n.fontSize,n.priceFontSize),imageBox=imageRegion(n),imageHeight=imageBox.h;
      for (const pic of pictures(n)) {
        const asset=scene.products.find(p=>p.id===pic.productId), image=getImage(asset?.imageUrl);
        if (!image?.complete || !image.naturalWidth) continue;
        const box={x:n.x+imageBox.x+pic.x*imageBox.w,y:n.y+imageBox.y+pic.y*imageHeight,w:pic.w*imageBox.w,h:pic.h*imageHeight};
        const d=drawnPicture(pic,box,image.naturalWidth,image.naturalHeight);
        const sh=shadowStyle(n);target.save();if(sh){target.shadowColor=sh.color;target.shadowBlur=sh.blur;target.shadowOffsetX=sh.offsetX;target.shadowOffsetY=sh.offsetY;}
        target.translate(d.cx,d.cy);target.rotate((pic.rotate||0)*Math.PI/180);target.drawImage(image,-d.w/2,-d.h/2,d.w,d.h);target.restore();
        if(!exporting && n.id===selected && pic.id===selectedPicture) {
          target.save();target.strokeStyle='#e59224';target.lineWidth=2;target.setLineDash([3,3]);target.strokeRect(box.x,box.y,box.w,box.h);target.restore();
        }
      }
      if(n.origin){const flag=getImage(flagSrc(n.origin));if(flag?.complete&&flag.naturalWidth){const b=flagBox(scene,n);target.drawImage(flag,n.x+b.x,n.y+b.y,b.w,b.h);}}
      target.save();target.translate(n.x,n.y);canvasPrimitives(target,retailText(n,canvasMeasure(target)));target.restore();
    } else {
      if (n.type === 'icon') { roundRect(target,n.x,n.y,n.w,n.h,10,n.color);
        const size=n.autoFit===false?n.fontSize:fittedFontSize(target,n.text,n.w-20,n.h-20,Math.min(n.fontSize,n.h-20),'800',1.3,TEXT_FONTS.default);
        lines(target,n.text,n.x+10,n.y+10,n.w-20,size,'#fff',n.autoFit===false?1000:Math.max(1,Math.floor((n.h-20)/(size*1.3))),'800'); }
      else if(n.priceTag){target.save();target.translate(n.x,n.y);canvasPrimitives(target,retailText(priceTagNode(n),canvasMeasure(target)).filter(p=>p.text!==''));target.restore();}
      else{const lineHeight=n.textLayout?.lineHeight||1.3,weight=String(n.textLayout?.weight||600);
        // 自動縮字：縮小字號直至全文放得下（與完整編輯器一致），而不是保持字號截成「…」。
        const size=n.autoFit===false?n.fontSize:fittedFontSize(target,n.text,n.w,n.h,n.fontSize,weight,lineHeight,textFamily(n));
        lines(target,n.text,n.x,n.y,n.w,size,n.color,n.autoFit===false?1000:Math.max(1,Math.floor(n.h/(size*lineHeight))),weight,n.textLayout?.align||'left',lineHeight,textFamily(n));}
    }
    target.restore();
  }
  if (exporting&&scene.exportMode!=='print') {
    target.save(); target.fillStyle='#ffffffdb';target.fillRect(0,HEIGHT-39,WIDTH,39);
    lines(target,`待核對海報 · 未核對門店價格 · V${scene.revision} · ${statusNames[scene.status]}`,22,HEIGHT-30,WIDTH-44,17,'#b84b43',1,'600');target.restore();
  } else if (!exporting&&selected) {
    const n=scene.nodes.find(n=>n.id===selected);
    if(n) {
      if(editingRegion&&n.type==='product'){const b=region(n,activeRegion);target.save();target.strokeStyle='#168cc4';target.lineWidth=2;target.strokeRect(n.x+b.x,n.y+b.y,b.w,b.h);target.fillStyle='#168cc4';target.fillRect(n.x+b.x+b.w-5,n.y+b.y+b.h-5,10,10);target.restore();return;}
      target.save();target.strokeStyle='#32794d';target.lineWidth=2;target.setLineDash([7,4]);target.strokeRect(n.x-4,n.y-4,n.w+8,n.h+8);target.setLineDash([]);
      target.fillStyle='#32794d';target.fillRect(n.x+n.w-5,n.y+n.h-5,10,10);
      if(focusField && n.type==='product') { target.fillStyle='#9ebe5333';const y=focusField==='price'?n.y+n.h-48:n.y+Math.max(20,n.h-Math.min(115,n.h*.4));target.fillRect(n.x,y,n.w,focusField==='price'?48:58); }
      target.restore();
    }
  }
}

function invalidatePreview() {
  if(generatedPoster)URL.revokeObjectURL(generatedPoster.url);
  generatedPoster=null;
  $('#final-image').removeAttribute('src');$('#final-image').hidden=true;
  $('#preview-placeholder').hidden=false;$('#download-poster').disabled=true;$('#download-pdf').disabled=true;$('#download-pdf-a4').disabled=true;
  $('#output-status').textContent='請生成目前版本的海報預覽。';
}
// 採購任務（非舊存檔）的項目：活動資料來自採購活動表，唯讀顯示在編輯列，設定區只留底圖與尺寸。
const canEditPosters=()=>!!window.posterUser?.permissions?.includes('edit');
function taskMode(){return !!workflowItem&&!workflowItem.legacy&&workflowItem.campaign_id===project.archiveCampaignId;}
// 採購核對模式：採購（沒有編輯權限）開啟待採購核對的海報，只可改文字／價錢及更換圖片。
function reviewMode(){return taskMode()&&!!workflowItem.actions?.includes('review')&&!window.posterUser?.permissions?.includes('edit');}
// 採購組長／採購主管（及代任何一步確認的管理員）帳號有市場部編輯權限時不進入核對模式：核對階段仍可逐件核對及在海報上標記意見。
function stageChecker(){return taskMode()&&!reviewMode()&&!!workflowItem?.canSignAll&&['in_design','revising','pur_review'].includes(workflowItem?.status);}
const themeSeq=latestOnly();  // 版式切換：只套用最後一次選擇
const workflowLoadSeq=latestOnly();  // 任務狀態讀取：只採用最新、仍屬目前項目的回應
let submitReviewError='';  // 提交採購審核失敗的原因，顯示在編輯列直到重新生成或再提交
let pinMode=false,pendingPin=null;
function currentReview(){return taskMode()?workflowItem.review:null;}
async function refreshReview(){if(!taskMode())return;const owner=project;try{adoptWorkflowItem(await workflowFetch(`/api/workflow/${encodeURIComponent(workflowItem.campaign_id)}`),owner);}catch(error){toast(error.message);}renderStudioWorkflowBar();renderProperties();draw();}
// 切換項目前保存目前草稿：活動已刪除（410）或海報已鎖定／申請已取消（423）時不能保存，也不應阻擋切換。
const SKIPPABLE_SAVE=new Set([410,423]);
// 任務修改只存在伺服器。被鎖定後拒絕保存時，未同步的內容須由編輯者決定是否放棄。
function mayLeaveAfterSaveError(error){
  if(!SKIPPABLE_SAVE.has(error?.status))return false;
  if(!taskMode()||!localUnsaved())return true;
  return window.confirm('目前任務已鎖定或刪除，修改未能保存。確定放棄未保存的修改並離開？取消可留在此頁匯出備份。');
}
function taskLocked(){return taskMode()&&!!workflowItem.locked;}
// 下載：自由編輯及市場部（有編輯權限）生成目前版本預覽後即可下載；其他角色的採購任務須最終批核後才可下載。
function canDownloadDraft(){return !!window.posterUser?.permissions?.includes('edit');}
function downloadReady(){
  if(!generatedPoster||generatedPoster.revision!==project.revision||firstIncomplete(project,4))return false;
  return !taskMode()||canDownloadDraft()||workflowItem.status==='approved';
}
function renderNextAction(){
  const guide=$('#next-action-guide'),task=taskMode();
  guide.hidden=project.step!==2||!canEditPosters()||taskLocked()||lockedByOther();
  if(guide.hidden)return;
  const action=nextAction(project,{task,needsSheet:task&&sheetNeedsImport(workflowItem)});
  const choices={
    sheet:['匯入採購活動表','確認商品資料和圖片後，才會加入海報。','匯入活動表'],
    'task-details':['活動資料需要確認','請返回任務列表，聯絡採購更正活動表。','返回任務列表'],
    'campaign-name':['填寫活動名稱','輸入名稱，方便日後尋找這張海報。','填寫活動名稱'],
    'start-date':['填寫活動日期','先填開始日期，再填結束日期。','填寫開始日期'],
    'end-date':['填寫活動日期','結束日期不能早於開始日期。','填寫結束日期'],
    stores:['填寫適用門店','告訴顧客這個優惠適用於哪些門店。','填寫適用門店'],
    background:['選擇底圖','選擇或上傳底圖後再加入商品。','選擇底圖'],
    product:['加入商品','上傳商品圖片，或匯入活動表帶入商品資料。','上傳商品圖片'],
    'add-product':['將商品加入海報','在左側選擇已上傳的圖片，再按「加入所選商品」。','選擇商品圖片'],
    review:['處理檢查項目','按照下方提示修正商品資料或版面設定，再預覽海報。','查看檢查項目'],
    preview:['預覽並核對海報','檢查商品、價格、日期和條款，再按流程確認。','預覽海報']
  };
  const [title,hint,label]=choices[action];
  $('#next-action-title').textContent=title;$('#next-action-hint').textContent=hint;
  const button=$('#next-action');button.textContent=label;button.dataset.action=action;
  $('#next-action-excel').hidden=task;
}
function renderSteps() {
  ({w:WIDTH,h:HEIGHT}=sizeInfo(project));
  backgroundEditing=false;backgroundMoving=false;
  $('#background-tools').hidden=!pageEditing;$('#resize-page').hidden=!pageEditing;$('#edit-background').textContent=pageEditing?'完成尺寸調整':'調整海報尺寸';$('#edit-background').setAttribute('aria-expanded',String(pageEditing));
  const outputSize=sizeInfo(project),exported=exportInfo(project,exportFactor());$('.canvas-size').textContent=`${outputSize.width} × ${outputSize.height} px`;$('#output-size').textContent=`${exported.width} × ${exported.height} px · ${exported.dpi} DPI · PNG`+(exported.factor<exportFactor()?'（已達尺寸上限）':'');
  if(project.flowVersion!==2){project.step=project.step>=5?3:project.step>=3?2:1;project.flowVersion=2;}
  // 不再有獨立的「活動資料」一步：活動資料、底圖與尺寸在「加商品」上方的設定區（採購任務的活動資料唯讀）。
  // project.step 仍沿用 2＝加商品、3＝確認下載，舊存檔的 step 1 一律當作 2。
  const task=taskMode();
  if(project.step>=3&&firstIncomplete(project,2))project.step=2;  // 活動資料未齊：回到有設定區的「加商品」
  const step=Number.isInteger(project.step)&&project.step>=2&&project.step<=3?project.step:2;
  project.step=step;
  const shown=[2,3];
  $('#step-nav').innerHTML=shown.map((n,i)=>`<button data-step="${n}" ${step===n?'aria-current="step"':''}><span>${i+1}</span>${steps[n-1].title}</button>`).join('');
  $('#step-title').textContent=`${shown.indexOf(step)+1}. ${steps[step-1].title}`;
  $('#step-hint').textContent=steps[step-1].hint+(step!==2?'':task?' 活動名稱、日期及門店來自採購活動表；如需更正，請在任務記錄按「退回採購」。':' 活動名稱、日期及門店在上方「活動資料、底圖與尺寸」填寫。');
  // 活動資料的問題在目前步驟一併列出；未填齊時自動展開設定區（只展開，不替使用者收起）。
  const setupIssues=stepIssues(project,1),issues=[...setupIssues,...stepIssues(project,step)];
  const setup=$('#task-setup');
  if(setup){
    setup.hidden=step!==2;setup.classList?.toggle('is-task',task);
    $('#task-setup-title').textContent=task?'底圖與尺寸':'活動資料、底圖與尺寸';
    if(setupIssues.length&&!task)setup.open=true;
  }
  const stepDone=step!==3?'本步必填檢查已通過，可繼續。':!task?'可以下載。':workflowItem.status==='approved'?'已最終批核，可以下載印刷。':canDownloadDraft()?'生成預覽後可下載 PNG／PDF；按「提交採購審核」送審，最終批核前請勿交印。':workflowItem.locked?'已鎖定，等待最終審批。':'生成預覽後按「提交採購審核」；最終批核後才可下載印刷。';
  $('#step-issues').textContent=issues.length?issues.join('；'):stepDone;
  $('#previous-step').disabled=step===shown[0];$('#next-step').hidden=step===3;
  renderStudioWorkflowBar();  // 切換項目（新建、開啟存檔）後編輯列要跟著更新
  renderNextAction();
  $('#next-step').textContent=step===2?'預覽海報':'下一步：加商品';
  const summary=$('#pdf-import-summary');summary.hidden=!project.pdfImport;
  if(project.pdfImport){const pending=project.nodes.filter(n=>!n.imageOnly&&n.pdfReview===false).length;$('#pdf-import-status').textContent=`已提取 ${project.pdfImport.imageCount} 張商品圖、重建 ${project.pdfImport.productCount} 組商品；${pending} 組待核對。`+(project.pdfImport.warnings||[]).join(' ');}
  $('.studio').hidden=step!==2;$('#final-output').hidden=step!==3;
  $('.advanced-workflow').hidden=step!==3;
  $('#download-poster').disabled=!downloadReady();
  $('#download-pdf').disabled=$('#download-poster').disabled;$('#download-pdf-a4').disabled=$('#download-poster').disabled;
  const currentPreview=!!generatedPoster&&generatedPoster.revision===project.revision;
  $('#review-help').textContent=!currentPreview?'先生成海報預覽。需修改商品時，點上方商品名稱返回核對。':task?'請核對預覽；確認無誤後按上方「確認」。':'請核對預覽後下載。';
  $('#step-products').hidden=false;
  $('#step-products').innerHTML=project.nodes.filter(n=>n.type==='product').map(n=>`<div class="added-row"><button data-review-node="${esc(n.id)}"><strong>${esc(n.name||'未命名商品')}</strong><span>${esc(priceLabel(n))}</span></button><button data-remove-node="${esc(n.id)}" class="danger" aria-label="刪除 ${esc(n.name)}">刪除</button></div>`).join('')||'<p class="hint">尚未加入商品</p>';
  $('#delete-selected').disabled=!(selected||fabricEditor?.selectedIds().length);

}
function goStep(target) {
  finishDrag();fabricEditor?.stopDragging();
  const blocked=firstIncomplete(project,target);
  project.step=blocked?blocked.step:target;
  if(blocked)toast(blocked.issues[0]);
  renderSteps();queueSave();
  if(project.step===2){tab('products');draw();}
  if(project.step===3){renderChecks();if(!generatedPoster&&!generating)$('#generate-poster').click();}
  $('.step-guide').scrollIntoView({behavior:'smooth',block:'start'});
}
$('#step-nav').addEventListener('click',e=>{const b=e.target.closest('[data-step]');if(b)goStep(Number(b.dataset.step));});
$('#previous-step').addEventListener('click',()=>goStep(Math.max(1,project.step-1)));
$('#next-step').addEventListener('click',()=>goStep(Math.min(3,project.step+1)));
$('#edit-poster').addEventListener('click',()=>goStep(2));
$('#next-action').addEventListener('click',e=>{
  if(taskLocked()||lockedByOther())return toast('海報已鎖定，請先查看任務狀態。');
  const action=e.currentTarget.dataset.action;
  if(action==='sheet')return $('#studio-sheet-reimport').click();
  if(action==='task-details')return $('#back-to-tasks').click();
  if(action==='preview')return goStep(3);
  if(action==='product')return $('#product-upload').click();
  if(action==='add-product'){
    tab('products');const select=$('#product-select');select.scrollIntoView({behavior:'smooth',block:'center'});select.focus({preventScroll:true});return;
  }
  if(action==='review'){
    const errors=stepIssues(project,2),node=project.nodes.find(n=>n.type==='product'&&(
      (!n.name.trim()&&errors.includes('有商品尚未填寫名稱'))||
      errors.some(error=>error.startsWith(`${n.name.trim()||'未命名商品'}：`))
    ));
    const button=node&&[...document.querySelectorAll('#step-products [data-review-node]')].find(el=>el.dataset.reviewNode===node.id);
    if(button){button.click();$('.inspector').scrollIntoView({behavior:'smooth',block:'start'});}
    else $('#step-issues').scrollIntoView({behavior:'smooth',block:'center'});
    return;
  }
  const setup=$('#task-setup');setup.open=true;
  if(action==='background')$('#design-options').open=true;
  const field=$(`#${action==='background'?'background-select':action}`);
  field.scrollIntoView({behavior:'smooth',block:'center'});field.focus({preventScroll:true});
});
$('#next-action-excel').addEventListener('click',()=>$('#campaign-upload').click());
$('#next-action-auto').addEventListener('click',()=>$('#open-poster-auto').click());

function deleteNodes(ids) {
  const wanted=new Set(ids);if(!project.nodes.some(n=>wanted.has(n.id)))return;
  // 採購核對：可刪除商品（記入修改記錄），不可刪除文字或其他元素；版面由市場部重新排列。
  if(reviewMode()){
    const targets=project.nodes.filter(n=>wanted.has(n.id));
    if(targets.some(n=>n.type!=='product'))return toast('採購核對只可刪除商品；文字或其他元素請在海報上標記意見');
    if(!window.confirm(`從海報刪除「${targets.map(n=>n.name||'商品').join('、')}」？刪除會記入修改記錄，市場部會重新排版。`))return;
  }
  finishDrag();fabricEditor?.stopDragging();fabricEditor?.remove(ids);
  project.nodes=project.nodes.filter(n=>!wanted.has(n.id));selected=null;selectedPicture=null;pictureSelectionExplicit=false;editingRegion=false;focusField=null;
  // 採購刪除商品後自動重新排列（舊海報套版除外）。
  if(reviewMode()&&!(project.template==='custom'&&project.posterReuse))try{arrangeAllProducts();}catch{}
  edited('刪除海報元素');renderProperties();toast('已從海報移除，原始素材仍在素材庫');
}
$('#step-products').addEventListener('click',e=>{
  const remove=e.target.closest('[data-remove-node]');if(remove){deleteNodes([remove.dataset.removeNode]);return;}
  const b=e.target.closest('[data-review-node]');
  if(b){goStep(2);select(b.dataset.reviewNode,'price');$('#properties').scrollIntoView({block:'start',behavior:'smooth'});}
});
// ── 商品表：海報上全部商品的資料一覽及修改（與海報、最終 Excel 同一份資料），並逐格對照活動表 ──────────────
let productTableCompare=null,productTableTimer=null;
const productTableSeq=latestOnly();
function productTableEditable(){return !lockedByOther()&&!taskLocked()&&(!taskMode()||canEditPosters()||reviewMode());}
function renderProductTable(){
  const box=$('#product-table-body');if(!box||!box.closest('dialog').open)return;
  const top=box.querySelector('.pt-wrap')?.scrollTop||0;
  box.innerHTML=productTableHTML(project,{compare:productTableCompare,editable:productTableEditable(),
    codes:n=>pictures(n).map(p=>pictureCode(n,p,project.products.find(a=>a.id===p.productId))).filter(Boolean),
    // 兩件各自售價：每個價錢屬於哪件商品（與伺服器 price_owners 相同）。
    owners:n=>{const second=n.price2&&secondPicture(n),main=second&&pictures(n).find(p=>p!==second);if(!main)return null;
      const code=p=>pictureCode(n,p,project.products.find(a=>a.id===p.productId));return [code(main),code(second)];}});
  const wrap=box.querySelector('.pt-wrap');if(wrap)wrap.scrollTop=top;
  $('#product-table-lock').hidden=productTableEditable();
  $('#product-table-lock').textContent=lockedByOther()?`${editLocks.current().holder} 正在編輯：此表只可查看`:'此海報已鎖定或你沒有修改權限：此表只可查看';
}
// 只採用最新一次、而且仍屬目前任務的回應；讀取失敗時顯示失敗（不可當作沒有活動表）。回傳 true＝已對照。
async function loadProductTableCompare(){
  const seq=productTableSeq.start(),owner=project,id=workflowItem?.campaign_id;
  productTableCompare=null;
  if(!taskMode()||!workflowItem?.sheet){renderProductTable();return true;}
  let result;
  try{result=await workflowFetch(`/api/workflow/${encodeURIComponent(id)}/sheet-compare`);}
  catch(error){result={error:error.message||'讀取失敗'};}
  if(!seq()||project!==owner||workflowItem?.campaign_id!==id)return false;
  productTableCompare=result;renderProductTable();
  return !result.error;
}
// 先把目前修改存到伺服器（伺服器按已保存的內容配對），再對照；回傳是否已保存目前版本。
async function saveForCompare(){
  clearTimeout(archiveTimer);await waitForArchive(archiveQueue).catch(()=>{});
  scheduleArchive({immediate:true});await waitForArchive(archiveQueue).catch(()=>{});
  return lastArchived?.owner===project&&lastArchived.revision===project.revision;
}
function productTableDialog(){
  let dialog=$('#product-table-dialog');if(dialog)return dialog;
  dialog=document.createElement('dialog');dialog.id='product-table-dialog';dialog.className='product-table-dialog';
  dialog.innerHTML=`<div class="panel-heading"><h2>商品表</h2><div class="property-buttons"><button type="button" data-pt-refresh>重新對照活動表</button><button type="button" data-pt-close>關閉</button></div></div>
   <p class="hint">修改後離開欄位即套用到海報並記入修改記錄；價格範圍（例如原價 28-30）可直接輸入。與活動表不同的格會標示，滑鼠停在格上可看活動表的值。</p>
   <p id="product-table-lock" class="pt-lock" hidden></p><div id="product-table-body"></div>`;
  document.body.append(dialog);
  dialog.querySelector('[data-pt-close]').addEventListener('click',()=>dialog.close());
  dialog.querySelector('[data-pt-refresh]').addEventListener('click',async e=>{
    const button=e.currentTarget;button.disabled=true;
    try{
      const saved=await saveForCompare();
      if(!await loadProductTableCompare())return toast('未能讀取活動表對照，請稍後再試');
      toast(saved?'已重新對照活動表':'目前修改未能保存到伺服器：對照的是伺服器上的版本');
    }finally{button.disabled=false;}
  });
  dialog.addEventListener('change',e=>{
    const field=e.target.closest('[data-pt-prop]');if(!field||!productTableEditable())return;
    const n=project.nodes.find(x=>x.id===field.dataset.ptNode&&x.type==='product');if(!n)return;
    const error=applyTableEdit(n,field.dataset.ptProp,field.value);
    if(error)toast(error);
    renderProductTable();if(selected===n.id)renderProperties();
    // 改了名稱等可能改變與活動表的配對：保存完成後重新對照（伺服器按已保存的內容配對）。
    if(!error){clearTimeout(productTableTimer);productTableTimer=setTimeout(async()=>{await saveForCompare();if(dialog.open)loadProductTableCompare();},2600);}
  });
  return dialog;
}
const TABLE_RELAYOUT=new Set(['name','brand','spec','price','price2','originalPrice','originalPriceMax','originalPrice2','quantity']);
// 套用商品表的修改（與右側編輯欄相同的規則：價格範圍、第二件售價、件數 1–99、排版檢查；失敗時還原）。
function applyTableEdit(n,key,raw){
  const value=String(raw??'').trim(),previous=structuredClone(n);
  const restore=()=>{Object.keys(n).forEach(k=>delete n[k]);Object.assign(n,previous);};
  if(key==='origin')setOrigin(n,value);
  else if(['price','originalPrice'].includes(key)&&/\d\s*[-–—~～至]/.test(value)){if(!applyPriceRange(n,key,value))return '單一商品的售價不可填範圍；兩件各自售價請先加入第二張商品圖';}
  else if(key==='quantity'){const q=Number(value);if(!Number.isInteger(q)||q<1||q>99)return '優惠件數須為 1–99 的整數';n.quantity=q;}
  else if(key==='price2')setSecondPrice(n,value);
  else if(key==='originalStrike')n.originalStrike=!!value;
  else if(key==='brand'&&value.length>60)return '品牌最多 60 字';
  else n[key]=value;
  // 存檔還原會拒絕的組合（例如兩件各自售價卻把件數改為 2）不可套用，否則備份無法匯入。
  const broken=retailErrors(n).find(error=>!retailErrors(previous).includes(error));
  if(broken){restore();return key==='quantity'&&previous.price2?'兩件各自售價時件數須為 1；要改為多件優惠，請先清除第二件售價':broken;}
  if(n.pdfOcr)n.pdfReview=false;
  // 只有影響文字及價格排版的欄才重新排版（與右側編輯欄相同）；品類、產地、角標等不可移動 PDF 重建時記錄的位置。
  if(!n.imageOnly&&TABLE_RELAYOUT.has(key))try{applyProductLayout(n,canvasMeasure(ctx));}catch(error){restore();return error.message;}
  edited('商品表修改');draw();return null;
}
$('#studio-product-table')?.addEventListener('click',()=>{const dialog=productTableDialog();dialog.showModal();renderProductTable();loadProductTableCompare();});

// 採購核對的「從海報刪除此商品」。
$('#properties').addEventListener('click',e=>{const b=e.target.closest('[data-review-delete]');if(b)deleteNodes([b.dataset.reviewDelete]);});
// 採購核對的「更換商品」：輸入 product_id → 伺服器（POS＋圖片庫）找出名稱、貨號及圖片 → 選圖片更換。
$('#properties').addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.matches('[data-swap-id]')){e.preventDefault();$('#properties [data-swap-lookup]')?.click();}});
$('#properties').addEventListener('click',async e=>{
  const lookup=e.target.closest('[data-swap-lookup]'),photo=e.target.closest('[data-swap-photo]'),keep=e.target.closest('[data-swap-keep-image]');
  if(!lookup&&!photo&&!keep)return;
  const node=project.nodes.find(n=>n.id===selected&&n.type==='product'),box=$('#properties [data-swap-result]');if(!node||!box)return;
  if(lookup){
    const id=$('#properties [data-swap-id]').value.trim();if(!/^\d{1,12}$/.test(id))return toast('請輸入數字 product_id');
    const seq=lookupSeq.start();swapFound=null;lookup.disabled=true;box.innerHTML='<p class="hint">正在查詢…</p>';
    try{const found=await workflowFetch(`/api/product-library/lookup?productid=${encodeURIComponent(id)}`);if(!seq()||selected!==node.id)return;swapFound={...found,nodeId:node.id};box.innerHTML=swapResult(swapFound);}
    catch(error){if(seq()&&selected===node.id)box.innerHTML=`<p class="hint">${esc(error.message)}</p>`;}
    finally{lookup.disabled=false;}
    return;
  }
  if(!swapFound||swapFound.nodeId!==node.id)return toast('請重新查詢此商品');
  try{await swapProduct(node,swapFound,photo?{url:photo.dataset.swapPhoto,filename:photo.dataset.swapFile}:null);}
  catch(error){toast(`更換失敗：${error.message}`);}
});
// 從伺服器圖片庫取得圖片並加入素材（名稱、貨號來自 POS）；回傳素材 id。
async function libraryAsset(found,photo){
  if(project.products.length>=100)throw new Error('素材數量已達 100 張');
  const owner=project,response=await fetch(photo.url);if(!response.ok)throw new Error('讀取圖片庫圖片失敗');
  const blob=await response.blob(),imageUrl=await readImage(new File([blob],photo.filename||'product.png',{type:blob.type||'image/png'}));
  if(project!==owner)throw new Error('目前項目已切換');
  if(project.products.length>=100)throw new Error('素材數量已達 100 張');   // 下載期間其他加入可能已用完名額
  const asset={id:uid(),name:found.name||'',sku:found.code||'',spec:'',imageUrl,source:'pos-library',externalId:found.productid,filename:photo.filename||''};
  project.products.push(asset);await measureAssets(owner,[asset.id]);
  return asset.id;
}
// 採購組合商品：只可用伺服器圖片庫的圖片（加入組合／替換所選圖片），付印貨號跟隨所選商品。
let libraryFound=null;
$('#properties').addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.matches('[data-lib-id]')){e.preventDefault();$('#properties [data-lib-lookup]')?.click();}});
$('#properties').addEventListener('click',async e=>{
  const lookup=e.target.closest('[data-lib-lookup]'),add=e.target.closest('[data-lib-add]'),replace=e.target.closest('[data-lib-replace]');
  if(!lookup&&!add&&!replace)return;
  const node=project.nodes.find(n=>n.id===selected&&n.type==='product'),box=$('#properties [data-lib-result]');if(!node||!box)return;
  if(lookup){
    const id=$('#properties [data-lib-id]').value.trim();if(!/^\d{1,12}$/.test(id))return toast('請輸入數字 product_id');
    const seq=lookupSeq.start();libraryFound=null;lookup.disabled=true;box.innerHTML='<p class="hint">正在查詢圖片庫…</p>';
    try{const found=await workflowFetch(`/api/product-library/lookup?productid=${encodeURIComponent(id)}`);if(!seq()||selected!==node.id)return;libraryFound={...found,nodeId:node.id};box.innerHTML=libraryResult(libraryFound,{canAdd:!node.price2});}
    catch(error){if(seq()&&selected===node.id)box.innerHTML=`<p class="hint">${esc(error.message)}</p>`;}
    finally{lookup.disabled=false;}
    return;
  }
  if(!libraryFound||libraryFound.nodeId!==node.id)return toast('請重新查詢此商品');
  // 替換對象以按下時所選的圖片為準（下載期間改選其他圖片不影響）。
  const button=add||replace,found=libraryFound,targetPicture=selectedPicture;button.disabled=true;
  try{
    const assetId=await libraryAsset(found,{url:button.dataset.libAdd||button.dataset.libReplace,filename:button.dataset.libFile});
    if(!project.nodes.includes(node))return;
    const items=ensurePictures(node);
    if(add){
      const pictureId=addPicture(node,assetId),pic=items.find(p=>p.id===pictureId);if(pic&&found.code)pic.code=found.code;
      selectedPicture=pictureId;
    }else{
      const pic=targetPicture?items.find(p=>p.id===targetPicture):items[0];
      if(!pic)throw new Error('所選圖片已被刪除，未有替換');
      replacePictureAsset(node,pic.productId,assetId,pic.id,{newCode:found.code||''});
    }
    autoLayoutPictures(node,project.products);
    if(!node.imageOnly)try{applyProductLayout(node,canvasMeasure(ctx));}catch{}
    edited(add?`組合加入圖片庫商品：${found.name||found.productid}`:`替換為圖片庫商品：${found.name||found.productid}`);renderProperties();draw();
    toast(`${add?'已加入組合':'已替換圖片'}：${found.name||found.productid}（貨號 ${found.code||'—'}）；請核對商品名稱及價錢`);
  }catch(error){toast(error.message);}
  finally{button.disabled=false;}
});
async function swapProduct(node,found,photo){
  const owner=project;
  if(photo){
    if(project.products.length>=100)throw new Error('素材數量已達 100 張');
    const response=await fetch(photo.url);if(!response.ok)throw new Error('讀取圖片庫圖片失敗');
    const blob=await response.blob(),imageUrl=await readImage(new File([blob],photo.filename||'product.png',{type:blob.type||'image/png'}));
    if(project!==owner||!project.nodes.includes(node))return;
    if(project.products.length>=100)throw new Error('素材數量已達 100 張');   // 下載期間其他加入可能已用完名額
    const asset={id:uid(),name:found.name||node.name,sku:found.code||'',spec:'',imageUrl,source:'pos-library',externalId:found.productid,filename:photo.filename||''};
    project.products.push(asset);await measureAssets(owner,[asset.id]);
    if(project!==owner||!project.nodes.includes(node))return;
    node.productId=asset.id;node.pictures=[{id:uid(),productId:asset.id,x:0,y:0,w:1,h:1,code:found.code||''}];   // 沒有貨號＝明確不印，不沿用舊貨號
    // 換成另一件商品：第二件獨立售價及組合編號不再適用。
    for(const k of ['price2','originalPrice2','price2ProductId','price2PictureId','groupCodes'])delete node[k];
    autoLayoutPictures(node,project.products);
  }else{
    // 只用預設圖片的卡片亦要記下新貨號，否則最終 Excel 仍取素材的舊 SKU；新商品沒有貨號時記為空（不沿用舊商品的貨號）。
    for(const pic of ensurePictures(node))if(pic.productId===node.productId)pic.code=found.code||'';
  }
  if(found.name)node.name=found.name;
  node.sku=found.code||'';
  if(node.type==='product'&&!node.imageOnly)try{applyProductLayout(node,canvasMeasure(ctx));}catch{}
  swapFound=null;edited(`更換商品：${found.name||found.productid}`);renderProperties();draw();
  toast(`已更換為「${found.name||found.productid}」（貨號 ${found.code||'—'}）；已記入修改記錄，請核對規格及價錢`);
}
function selectPicture(nodeId,pictureId){
 activeRegion='image';editingRegion=false;selected=nodeId;selectedPicture=pictureId;pictureSelectionExplicit=true;
 renderProperties();$('#delete-selected').textContent='刪除所選商品／元素';$('#delete-selected').disabled=false;
}
function deletePictureSelection(){
 const node=project.nodes.find(n=>n.id===selected);
 if(pictureSelectionExplicit&&node?.type==='product'&&pictures(node).length>1){
  finishDrag();fabricEditor?.stopDragging();
  if(!removePicture(node,selectedPicture))return;
  selectedPicture=null;pictureSelectionExplicit=false;
  edited('刪除組內單張圖片');renderProperties();toast('已移除這張圖片，優惠件數及價格保持不變，請核對');
 }else deleteNodes(selected?[selected]:fabricEditor?.selectedIds()||[]);
}
function deleteSelection(){const ids=selected?[selected]:fabricEditor?.selectedIds()||[];deleteNodes(ids);}
$('#delete-selected').addEventListener('click',deleteSelection);
window.addEventListener('keydown',e=>{
  if(project.step!==2||!['Delete','Backspace'].includes(e.key)||e.target.closest('input,textarea,select,[contenteditable],dialog')||document.querySelector('dialog[open]'))return;
  const ids=selected?[selected]:fabricEditor?.selectedIds()||[];if(ids.length){e.preventDefault();deleteSelection();}
});

function productOptions(value = '', candidates = [], serverOnly = false, uploadsOnly = false) {
  const options=serverOnly&&candidates.length?candidates:[...new Map([...project.products.filter(p=>uploadsOnly?isUploadAsset(p,project.products):(!p.libraryHidden&&p.source!=='sample')||p.id===value),...candidates].map(p=>[p.id,p])).values()];
  return '<option value="">請選擇商品圖片</option>'+options.map(p=>`<option value="${esc(p.id)}" ${p.id===value?'selected':''}>${esc(p.name)} · ${esc(p.angle||p.filename||'上傳圖片')}</option>`).join('');
}
function secondCampaignImage(row,i){
 return [2,3,4].filter(number=>row['code'+number]).map(number=>{
 const second=row[number===2?'companion':'companion'+number]||{},asset=[...(second.libraryProducts||[]),...project.products].find(p=>p.id===second.assetId);
 return `<div class="paired-image"><strong>第${number}件 · ${esc(row['code'+number])}</strong><select data-import-row="${i}" data-import-second="${number}" aria-label="第 ${row.row} 行第${'二三四'[number-2]}件圖片">${productOptions(second.assetId,second.libraryProducts||[],true)}</select>${asset?`<img src="${esc(asset.imageUrl)}" alt="${esc(asset.name)}">`:`<small>請選擇第${'二三四'[number-2]}件商品圖片</small>`}</div>`;
 }).join('');
}
// 開始製作：活動自動對應的底圖（設計師版式），可更換版式或上傳自訂底圖。商品圖片仍在下方表格選擇服務器圖片。
const SAMPLE_THEMES=['value','a2','frozen','member','wine'];
function renderCampaignLayout(){
  const box=$('#campaign-layout');if(!box)return;
  if(project.template!=='retail'){box.innerHTML='';return;}
  const theme=project.retailTheme||'value',custom=project.retailBackground;
  const preview=custom||(SAMPLE_THEMES.includes(theme)?`assets/retail/samples/${theme}.jpg`:'');
  const templates=materialModules.filter(m=>m.kind==='template');
  const modules=materialModules.filter(m=>m.kind!=='template').map(m=>`<option value="module:${esc(m.id)}" ${theme===`module:${m.id}`?'selected':''}>${esc(m.name)}</option>`).join('');   // 上傳底圖沒有行列設定，不是版式
  box.innerHTML=`<section class="campaign-layout">${preview?`<img src="${esc(preview)}" alt="底圖樣式">`:''}<div>
    <h3>底圖</h3><p>${workflowItem?.material?'已按活動自動選擇':'目前版式'}：<b>${esc(themeOf(project).label)}</b>${custom?' · <b>已使用自訂底圖</b>':''}</p>
    <label>更換版式<select id="campaign-theme">${Object.entries(RETAIL_THEMES).map(([k,t])=>`<option value="${k}" ${theme===k?'selected':''}>${esc(t.label)}</option>`).join('')}${modules?`<optgroup label="物料模組">${modules}</optgroup>`:''}</select></label>
    ${templates.length?`<label>已上傳底圖<select id="campaign-template"><option value="">選擇底圖…</option>${templates.map(m=>`<option value="${esc(m.id)}" ${campaignImport?.templateId===m.id?'selected':''}>${esc(m.name)}</option>`).join('')}</select></label>`:''}
    <div class="property-buttons"><label class="button" for="campaign-background">上傳自訂底圖（整張海報）</label><input id="campaign-background" class="file-input" type="file" accept="image/png,image/jpeg,image/webp">${custom?'<button type="button" id="campaign-background-reset">改回版式底圖</button>':''}</div>
    <p class="hint">版式決定頂部橫幅、底色及每行格數（Hero 放大在第一行）。自訂底圖會取代底色、商品區及頂部橫幅；底部條款及 Logo 照常產生。</p></div></section>`;
}
// 自訂底圖只套用最後一次操作（上傳或還原），而且仍是同一項目：讀圖較慢的較早上傳不可覆蓋之後的選擇或還原。
const campaignBackgroundSeq=latestOnly();
$('#campaign-layout')?.addEventListener('change',async e=>{
  const owner=project,pending=campaignImport;
  if(!pending)return;
  const seq=campaignBackgroundSeq.start();
  try{
    if(e.target.id==='campaign-theme'){const error=await applyRetailTheme(e.target.value);if(error)toast(error);renderCampaignLayout();return;}
    const templateId=e.target.id==='campaign-template'?e.target.value:'';
    let file=e.target.files?.[0];
    if(!file&&!templateId)return;
    pending.loadingBackground=true;$('#apply-campaign').disabled=true;
    if(templateId){
      const saved=await savedPosters.get(`material:${templateId}`);
      file=saved.file;
      if(saved.kind==='pdf'){
        const response=await fetch(`/api/poster-pdf/render?page=${saved.page}`,{method:'POST',headers:{'Content-Type':'application/pdf'},body:file});
        if(!response.ok)throw new Error((await response.json().catch(()=>null))?.detail||'底圖 PDF 讀取失敗');
        file=await response.blob();
      }
    }else e.target.value='';
    if(!/^image\/(png|jpeg|webp)$/.test(file.type))throw new Error('底圖請用 PNG、JPG 或 WebP');
    if(file.size>60*1024*1024)throw new Error('底圖不可超過 60 MB');
    const image=await backgroundImage(file);
    if(!seq()||project!==owner||campaignImport!==pending)return;
    if(taskLocked()||lockedByOther())throw new Error('海報已鎖定');
    pending.templateId=templateId;project.retailBackground=image;edited('套用自訂底圖');toast('已套用自訂底圖');
  }catch(error){if(seq()&&project===owner)toast(error.message);}
  finally{
    if(seq()&&project===owner&&campaignImport===pending){
      pending.loadingBackground=false;renderCampaignLayout();syncCampaignSubmit();
    }
  }
});
$('#campaign-layout')?.addEventListener('click',e=>{if(e.target.id==='campaign-background-reset'){campaignBackgroundSeq.cancel();if(campaignImport){campaignImport.templateId='';campaignImport.loadingBackground=false;syncCampaignSubmit();}delete project.retailBackground;edited('改回版式底圖');renderCampaignLayout();}});
// 設計師的整張海報底圖常達 10 MB 以上：按海報輸出像素縮放並轉成 JPEG（92%），存檔及生成都不受單張 12 MB 限制。
async function backgroundImage(file){
  const bitmap=await createImageBitmap(file),{width,height}=sizeInfo(project);
  try{
    const scale=Math.min(1,Math.max(width/bitmap.width,height/bitmap.height)*2),canvas=document.createElement('canvas');
    canvas.width=Math.round(bitmap.width*scale);canvas.height=Math.round(bitmap.height*scale);
    canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
    return canvas.toDataURL('image/jpeg',.92);
  }finally{bitmap.close();}
}
function renderCampaignImport() {
  const data=campaignImport;if(!data)return;
  renderCampaignLayout();
  $('#campaign-problems').innerHTML=data.errors.map(e=>`<div class="check error">${esc(e)}</div>`).join('')+data.warnings.map(e=>`<div class="check">${esc(e)}</div>`).join('');
  $('#campaign-rows').innerHTML=data.rows.map((row,i)=>{
    const asset=[...(row.libraryProducts||[]),...project.products].find(p=>p.id===row.assetId);
    return `<tr><td>${row.row}</td><td><strong>${esc(row.name)}</strong><br>${esc(row.sku||'無商品編號')}${row.productid?` · productid ${esc(row.productid)}`:''} · ${esc(row.spec||'規格待核對')}${[2,3,4].some(i=>row['code'+i])?`<br><small>擺法：${esc(GROUP_MODES[row.pictureLayout]||'按形狀自動')}</small>`:''}</td><td>${row.price2?`第一件 $${esc(row.price)}<br>第二件 $${esc(row.price2)}`:`$${esc(row.price)} / ${row.quantity}件`}</td><td><select data-import-row="${i}" aria-label="第 ${row.row} 行商品圖片">${productOptions(row.assetId,row.libraryProducts||[],!!row.productid)}</select>${asset?`<img src="${esc(asset.imageUrl)}" alt="${esc(asset.name)}">`:'<small>缺圖或多個匹配，請選擇正確圖片；可取消後先上傳缺少的素材。</small>'}${secondCampaignImage(row,i)}</td></tr>`;
  }).join('');
  syncCampaignSubmit();
}
function syncCampaignSubmit(){
  const data=campaignImport;
  $('#apply-campaign').disabled=!data||!!data.loadingBackground||!!data.errors.length||!data.rows.length||data.rows.some(r=>!r.assetId||[2,3,4].some(i=>r['code'+i]&&!r[i===2?'companion':'companion'+i]?.assetId));
}
$('#campaign-upload').addEventListener('change',async e=>{
  const sheetStamp=pendingSheetStamp;pendingSheetStamp=null;  // 只屬於由任務活動表觸發的這一次匯入
  const file=e.target.files[0];if(!file)return;
  // 任務活動表只可匯入到所屬任務（例如下載期間切換了任務）。
  if(sheetStamp&&sheetStamp.campaign!==project.archiveCampaignId){e.target.value='';toast('這份活動表屬於另一個任務，未有匯入；請在該任務重新匯入');return;}
  const ticket=campaignImportSeq.start();
  e.target.disabled=true;$('#import-progress').textContent='正在檢查表格並匹配商品圖片…';const owner=project;
  try{
    const kind=file.name.split('.').at(-1).toLowerCase();if(!['xlsx','csv'].includes(kind))throw new Error('請使用 .xlsx 或 UTF-8 .csv');
    if(file.size>5*1024*1024)throw new Error('Excel 不可超過 5 MB');
    const response=await fetch(`/api/import-campaign?kind=${kind}&limit=18`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file});
    const data=await response.json().catch(()=>null);
    if(!response.ok||!data)throw new Error(data?.detail||'表格解析服務不可用，請啟動完整 Docker 服務');
    if(!ticket())return;
    if(owner!==project)throw new Error('專案已切換，請重新匯入');
    const [rows]=await Promise.all([matchCampaign(data.rows,provider),loadMaterialModules()]);
    if(owner!==project)throw new Error('匹配圖片期間已切換項目，請在目前項目重新匯入');   // 圖片匹配需時，期間可能已切換
    if(!ticket())return;
    verifySheetStamp(sheetStamp);
    campaignImport={...data,filename:file.name,sheetStamp,owner,rows};renderCampaignImport();$('#campaign-dialog').showModal();
    $('#import-progress').textContent=`已讀取 ${data.rows.length} 行商品，請確認資料及图片匹配。`;
  }catch(error){if(ticket()){toast(error.message);$('#import-progress').textContent=error.message;}}
  finally{if(ticket()){e.target.value='';e.target.disabled=false;}}
});
$('#campaign-rows').addEventListener('change',e=>{
  if(e.target.dataset.importRow===undefined||!campaignImport)return;
  const row=campaignImport.rows[Number(e.target.dataset.importRow)];
  const target=e.target.dataset.importSecond?row[Number(e.target.dataset.importSecond)>2?'companion'+e.target.dataset.importSecond:'companion']:row;if(!target)return;target.assetId=e.target.value;renderCampaignImport();
});
$('#campaign-dialog').addEventListener('close',()=>{
  if($('#campaign-dialog').open)return;
  campaignImport=null;
  $('#campaign-rows').replaceChildren();
});
$('#close-campaign').addEventListener('click',()=>{$('#campaign-dialog').close();campaignImport=null;});
$('#apply-campaign').addEventListener('click',async ()=>{
  if(!campaignImport||campaignImport.loadingBackground||campaignImport.errors.length)return;
  // 匯入內容只屬於開始匯入時的項目：已切換項目時不可套用到另一個項目。
  if(campaignImport.owner&&campaignImport.owner!==project||campaignImport.sheetStamp&&campaignImport.sheetStamp.campaign!==project.archiveCampaignId){$('#campaign-dialog').close();campaignImport=null;toast('已切換項目，這份匯入不會套用；請在目前項目重新匯入');return;}
  if(project.nodes.length&&!confirm('匯入會替換目前海報的活動資料及畫布。請確認已備份。'))return;
  try{
    const owner=project,revision=owner.revision,pending=campaignImport;
    verifySheetStamp(pending.sheetStamp);
    const next=copyProject(owner);
    await snapshotCampaignImages(next,pending.rows);
    await measureAssets(next,pending.rows.flatMap(row=>[row.assetId,...['companion','companion3','companion4'].map(k=>row[k]?.assetId).filter(Boolean)]));
    if(project!==owner||campaignImport!==pending)return;
    verifySheetStamp(pending.sheetStamp);
    if(owner.revision!==revision||taskLocked()||lockedByOther())throw new Error('海報已修改或鎖定，請重新核對後再匯入');
    // 一般匯入建立新活動；採購任務的活動表匯入必須保留任務的活動編號，否則存檔與確認會脫離任務。
    applyCampaign(next,pending.rows,pending.filename,pending.columns||[]);Object.assign(project,next);project.step=2;if(!taskMode())project.archiveCampaignId=uid();selected=null;selectedPicture=null;
    // 記下套用的是任務哪一次上傳的活動表；採購之後重新提交時，編輯頁據此提示重新匯入。
    if(taskMode()&&pending.sheetStamp?.campaign===project.archiveCampaignId)project.sheetImportedAt=pending.sheetStamp.stamp;
    edited('Excel 活動匯入');refresh();tab('products');$('#campaign-dialog').close();campaignImport=null;
    $('#import-progress').textContent='已產生海報草稿，請確認底圖、商品擺放及促銷資料。';
  }catch(error){toast(error.message);}
});
function renderBackgrounds() {
  const uploaded=availableBackgrounds(),options=[...backgrounds,...uploaded];
  if(project.template==='custom' && !options.some(b=>b.id===project.backgroundId))options.push({id:'custom',name:'目前自訂底圖'});
  const current=project.template==='custom'?(options.find(b=>b.imageUrl===project.background)?.id||project.backgroundId||'custom'):project.template;
  $('#background-select').innerHTML=options.map(b=>`<option value="${esc(b.id)}" ${b.id===current?'selected':''}>${esc(b.label||b.name)}</option>`).join('');
  const picker=$('#tab-templates');picker.querySelectorAll('[data-uploaded-background]').forEach(el=>el.remove());
  const anchor=picker.querySelector('[data-template]');
  for(const asset of uploaded){
    const card=document.createElement('button');card.type='button';card.className='template-card';card.dataset.uploadedBackground=asset.id;
    const active=project.template==='custom'&&project.background===asset.imageUrl;card.setAttribute('aria-pressed',String(active));
    const image=document.createElement('img');image.src=asset.imageUrl;image.alt=asset.label||asset.name;image.loading='lazy';
    const title=document.createElement('strong');title.textContent=asset.label||asset.name;
    const caption=document.createElement('small');caption.textContent=active?'✓ 目前使用的上傳底圖':'已上傳底圖／PDF 頁面 · 點擊使用';
    card.append(image,title,caption);picker.insertBefore(card,anchor);
  }
  picker.querySelectorAll('[data-template]').forEach(card=>card.setAttribute('aria-pressed',String(card.dataset.template===project.template)));

}
// 組內擺法按鈕：★＝按商品形狀建議（瓶罐並排、袋盒斜向錯疊、扁長上下錯開…）。
function arrangeButtons(n,items){
  if(items.length<2)return '';
  const assets=project.products,recommended=measured(items,assets)?recommendGroupLayout(items,assets,n):null,reason=measured(items,assets)?layoutReason(items,assets,n):'';
  const buttons=availableGroupLayouts(items,assets).map(mode=>`<button data-arrange="${mode}" aria-pressed="${n.pictureLayout===mode}" class="${n.pictureLayout===mode?'active':''}">${GROUP_MODES[mode]}${mode===recommended?' ★':''}</button>`).join('');
  const swap=n.pictureLayout==='giftbox'?'':`<button data-arrange="swap" title="對調兩件的前後（或左右）位置">前後對調 ⇄</button>`;
  // 未去底的相片按整張排位，各相片取景不同時商品大小、底部會對不齊。
  const opaque=items.some(p=>assets.find(a=>a.id===p.productId)?.imageBounds?.opaque);
  const tip=opaque?'<p class="hint warn-hint">有圖片尚未去底：相片取景不同，並排時大小及底部可能對不齊。建議先按「去背景並優化組合」，完成後會自動按商品實際大小重排。</p>':'';
  return `<div class="arrange-buttons" role="group" aria-label="組內擺法"><button data-arrange="auto">按形狀自動</button>${buttons}${swap}</div>${tip}<p class="hint">★ 為按商品形狀建議的擺法：瓶罐並排、袋／盒斜向錯疊、扁長包裝上下錯開${reason?`。本組：${esc(reason)}`:''}。</p>`;
}
function compositionProperties(n) {
  const items=pictures(n);
  if(!items.some(p=>p.id===selectedPicture))selectedPicture=items.at(-1).id;
  const active=items.find(p=>p.id===selectedPicture);
  const options=items.map((p,i)=>{const asset=project.products.find(a=>a.id===p.productId);return `<option value="${esc(p.id)}" ${p.id===selectedPicture?'selected':''}>${i+1}. ${esc(asset?.name||'未知圖片')} · ${i===items.length-1?'最前':'後層'}</option>`;}).join('');
  const thumbnails=items.map((p,i)=>{const asset=project.products.find(a=>a.id===p.productId);return `<button type="button" class="picture-choice ${pictureSelectionExplicit&&p.id===selectedPicture?'active':''}" data-select-picture="${esc(p.id)}" aria-pressed="${pictureSelectionExplicit&&p.id===selectedPicture}"><img src="${esc(asset?.imageUrl||'')}" alt="${esc(asset?.name||'商品圖片')}"><span>${i+1} · ${i===items.length-1?'前層':'後層'}</span></button>`;}).join('');
  // 自動擺法的圖片框可含透明邊而超出圖區，範圍按目前數值放寬，避免滑桿把位置拉回。
  const sliders=['x','y','w','h'].map((key,i)=>{const value=Math.round(active[key]*100),min=i>1?Math.min(10,value):Math.min(0,value),max=Math.max(100,value);return `<label>${['水平位置','垂直位置','圖片寬度','圖片高度'][i]} %<input type="range" data-picture-prop="${key}" min="${min}" max="${max}" value="${value}"></label>`;}).join('');
  return `<section class="composition-panel"><h3>圖片展示 · ${items.length} 張</h3><div class="picture-choices">${thumbnails}</div><button data-compose="remove" class="danger" ${!pictureSelectionExplicit?'disabled':''}>刪除所選圖片</button><button class="primary" data-compose="prepare">${pictureSelectionExplicit?'抠圖所選圖片':'去背景並優化組合'}</button><div class="property-buttons"><button data-compose="duplicate">＋ 加一張</button><button data-compose="rotate" title="所選圖片順時針旋轉 90°">旋轉 +90°</button></div><div class="shadow-control"><span>圖片陰影</span>${[[0,'無'],[8,'輕'],[16,'中'],[28,'重']].map(([v,l])=>`<button type="button" data-shadow="${v}" class="${(n.shadow||0)===v?'active':''}">${l}</button>`).join('')}<input type="range" data-prop="shadow" min="0" max="30" value="${esc(n.shadow||0)}" aria-label="陰影強度"></div>${arrangeButtons(n,items)}<p class="hint">點縮圖可選中其中一張並刪除。圖片張數不會更改優惠件數。請使用透明底商品圖。</p><details><summary>替換圖片 / 組合不同商品</summary><label>選擇組內圖片<select id="picture-select">${options}</select></label><label>選擇素材<select id="composition-product">${productOptions()}</select></label><div class="property-buttons"><button data-compose="add">加入組合</button><button data-compose="replace">替換圖片</button></div><label>合併另一商品<select id="merge-product"><option value="">請選擇</option>${project.nodes.filter(v=>v.type==='product'&&v.id!==n.id).map(v=>`<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('')}</select></label><button data-compose="merge">合併（需重填總價）</button><details><summary>微調位置與前後</summary><div class="property-grid">${sliders}</div><button data-compose="forward">圖片前移</button><button data-compose="backward">圖片後移</button></details></details></section>`;

}
$('#add-selected-product').addEventListener('click',()=>{const id=$('#product-select').value;if(id)addIndexedProduct(id);else toast('請先選擇商品图片');});
$('#merge-selected').addEventListener('click',()=>{
  const ids=fabricEditor?.selectedIds()||[], nodes=ids.map(id=>project.nodes.find(n=>n.id===id));
  if(nodes.length<2||nodes.some(n=>n?.type!=='product'))return toast('請按 Shift 多選至少兩個商品組件');
  if(nodes.reduce((sum,n)=>sum+pictures(n).length,0)>6)return toast('每組最多 6 張圖片');
  const total=nodes.reduce((sum,n)=>sum+(Number(n.quantity)||1),0);if(total>99)return toast(`合併後優惠件數為 ${total} 件，超過上限 99 件，未有合併`);
  if(!confirm('合併所選商品將保留第一組名稱，合計件數並清空價格，請重新核對總價。'))return;
  for(const id of ids.slice(1))mergeProducts(project,ids[0],id);
  selected=ids[0];edited('多選商品合併');renderProperties();
});
let cutoutBusy=false;
async function startCutout(assetId,targetNodeId=null,remaining=[],targetPictureId=null) {
  if(cutoutBusy)return toast('抠圖任務仍在進行，可刷新後繼續查看');
  cutoutBusy=true;   // 讀取素材前就佔用：讀取期間再按不會重複提交
  let asset=null;try{asset=await provider.get(assetId);}catch(error){cutoutBusy=false;throw error;}
  if(!asset){cutoutBusy=false;return;}
  const ownerProject=project;cutoutDraft=null;
  $('#cutout-dialog').showModal();$('#cutout-original').src=asset.imageUrl;
  $('#cutout-result').removeAttribute('src');$('#save-cutout').disabled=true;
  let stage='讀取原圖',jobId=null;
  $('#cutout-status').textContent='正在讀取原圖…';
  try{
    const body=await cutoutSource(asset.imageUrl);
    stage='提交圖片';$('#cutout-status').textContent='正在提交圖片…';
    const job=await (await cutoutResponse('/api/cutout-jobs',{method:'POST',headers:{'Content-Type':body.type},body})).json();
    jobId=job.id;
    if(ownerProject!==project||!project.products.some(p=>p.id===assetId)){$('#cutout-status').textContent='項目已切換，本次抠圖已取消';return;}
    stage='保存任務記錄';
    project.cutoutPending={jobId:job.id,assetId,targetNodeId,remaining,targetPictureId};
    rememberCutout(project,project.cutoutPending);queueSave();
    stage='取得抠圖進度或結果';
    await followCutout(project.cutoutPending,ownerProject);
  }catch(error){if(project===ownerProject)$('#cutout-status').textContent=cutoutFailure(error,stage,jobId);}
  finally{cutoutBusy=false;}
}
async function followCutout(pending,ownerProject){
  try{await loadCutoutResult(pending,ownerProject);}
  catch(error){
    if(error.status===404&&project===ownerProject&&project.cutoutPending===pending){
      delete project.cutoutPending;rememberCutout(project,null);queueSave();
      $('#cutout-status').textContent='抠圖任務已過期或已清理，請重新提交。原圖與已保存的素材仍保留。';
      return;
    }
    throw error;
  }
}
async function loadCutoutResult(pending,ownerProject){
  const asset=await provider.get(pending.assetId);if(!asset)throw new Error('原始商品素材不存在');
  while(project===ownerProject&&project.cutoutPending===pending){
    const job=await (await cutoutResponse(`/api/cutout-jobs/${encodeURIComponent(pending.jobId)}`)).json();
    if(job.state==='failed')throw new Error(job.error||'抠圖失敗');
    if(job.state==='succeeded')break;
    $('#cutout-status').textContent=cutoutProgress(job)+'任務編號：'+pending.jobId+'；可用「查看抠圖任務」恢復。';
    await new Promise(resolve=>setTimeout(resolve,2000));
  }
  if(project!==ownerProject||project.cutoutPending!==pending)return;
  const response=await cutoutResponse(`/api/cutout-jobs/${encodeURIComponent(pending.jobId)}/result`);
  const imageUrl=await readImage(new File([await response.blob()],'cutout.png',{type:'image/png'}));
  if(project!==ownerProject||project.cutoutPending!==pending)return;
  let result=project.products.find(p=>p.cutoutJobId===pending.jobId);
  if(!result){
    if(project.products.length>=100)throw new Error('素材庫已滿；結果仍保存在伺服器，請先整理素材');
    result={...copyProject(asset),id:uid(),imageUrl,originalAssetId:asset.id,source:'cutout',cutoutReviewed:false,cutoutJobId:pending.jobId,angle:`${asset.angle||'商品圖'} · 透明底待確認`,filename:`${(asset.filename||asset.name).replace(/\.[^.]+$/,'')}-cutout.png`};
    project.products.push(result);
  }
  pending.resultAssetId=result.id;rememberCutout(project,pending);queueSave();renderLibrary();
  cutoutDraft={...pending,imageUrl,ownerProject};$('#cutout-result').src=imageUrl;
  $('#save-cutout').textContent=pending.targetNodeId?'確認效果並套用到商品':'確認效果';$('#save-cutout').disabled=false;
  $('#cutout-status').textContent='抠圖完成，已顯示伺服器任務結果。請確認包裝邊緣與文字；素材保存狀態請查看頁面頂部。';
}
async function resumeCutout(){
  if(cutoutBusy){$('#cutout-dialog').showModal();return;}const pending=project.cutoutPending;if(!pending)return toast('目前沒有待查看的抠圖任務');
  cutoutBusy=true;cutoutDraft=null;
  $('#cutout-dialog').showModal();$('#save-cutout').disabled=true;$('#cutout-result').removeAttribute('src');
  $('#cutout-original').src=project.products.find(p=>p.id===pending.assetId)?.imageUrl||'';
  $('#cutout-status').textContent='正在恢復抠圖任務…';
  try{await followCutout(pending,project);}catch(error){$('#cutout-status').textContent=cutoutFailure(error,'恢復抠圖結果',pending.jobId);}
  finally{cutoutBusy=false;}
}
$('#resume-cutout').addEventListener('click',resumeCutout);
$('#product-list').addEventListener('click',e=>{const b=e.target.closest('[data-cutout]');if(b)startCutout(b.dataset.cutout);});
$('#close-cutout').addEventListener('click',()=>{$('#cutout-dialog').close();cutoutDraft=null;});
$('#cutout-dialog').addEventListener('cancel',()=>{cutoutDraft=null;});
$('#save-cutout').addEventListener('click',async()=>{
  const draft=cutoutDraft;if(!draft)return;
  const source=await provider.get(draft.assetId);if(!source||draft.ownerProject!==project)return toast('原始專案或素材已變更');
  if(project.products.length>=100&&!project.products.some(p=>p.id===draft.resultAssetId))return toast('素材數量已達 100 張');
  const known=project.products.find(p=>p.source==='sample'&&p.filename===source.filename);
  const fileNameOnly=source.name===(source.filename||'').replace(/\.[^.]+$/,'');
  const asset={...copyProject(source),id:uid(),imageUrl:draft.imageUrl,originalAssetId:source.id,source:'cutout',assetVersion:1,angle:`${source.angle||'商品圖'} · 透明底`,filename:`${(source.filename||source.name).replace(/\.[^.]+$/,'')}-cutout.png`};
  if(fileNameOnly&&known){asset.name=known.name;asset.spec=known.spec;}
  const saved=project.products.find(p=>p.id===draft.resultAssetId);
  if(saved){asset.id=saved.id;Object.assign(saved,asset,{cutoutReviewed:true});}else project.products.push(asset);
  await measureAssets(project,[asset.id]);
  delete project.cutoutPending;rememberCutout(project,null);
  const node=project.nodes.find(n=>n.id===draft.targetNodeId&&n.type==='product');
  if(node){
    ensurePictures(node);replacePictureAsset(node,source.id,asset.id,draft.targetPictureId,{assets:project.products});
    if(fileNameOnly&&known&&node.name===source.name){node.name=known.name;if(!node.spec)node.spec=known.spec;}
    // 去底後商品四周多了透明邊：按新的實際大小重排同一擺法，保持底部對齊及大小一致。
    await refitGroup(node);
    selected=node.id;edited('確認抠圖並替換商品組合');renderProperties();
  }
  cutoutDraft=null;$('#cutout-dialog').close();queueSave();await renderLibrary();$('#product-select').value=asset.id;
  if(node&&draft.remaining.length)await startCutout(draft.remaining[0],node.id,draft.remaining.slice(1));
  else toast(node?'已套用透明底商品圖，請填寫並核對商品名稱、規格及價格':'透明底素材已保存，可加入畫布');
});
async function prepareProduct(node,cycle=false) {
  if(cycle&&pictures(node).length<2)return toast('請先點「加一張」，兩張以上圖片才可切換前後');
  const ids=[];
  for(const id of new Set(pictures(node).map(p=>p.productId))){
    const asset=project.products.find(p=>p.id===id);if(!asset)continue;
    if(asset.source==='cutout')continue;
    const image=getImage(asset.imageUrl);await image.decode();
    const probe=document.createElement('canvas');probe.width=64;probe.height=64;
    const context=probe.getContext('2d');context.drawImage(image,0,0,64,64);
    const pixels=context.getImageData(0,0,64,64).data;
    let transparent=false;for(let i=3;i<pixels.length;i+=4)if(pixels[i]<240){transparent=true;break;}
    if(!transparent)ids.push(id);
  }
  if(ids.length)await startCutout(ids[0],node.id,ids.slice(1));
  else {if(cycle){cycleOverlap(node);edited('商品前後順序切換');renderProperties();}else toast('商品圖片已是透明底，已保留目前大小及位置');}
}
function selectBackground(id){
  const preset=backgrounds.find(b=>b.id===id),asset=availableBackgrounds().find(b=>b.id===id);
  if(!preset&&!asset)return;
  if((preset&&project.template===id)||(asset&&project.template==='custom'&&project.background===asset.imageUrl)){renderBackgrounds();return;}
  // 遮蓋區按底圖暫存：切回原底圖時還原，不會露出已遮蓋的舊內容。
  const from=project.template==='custom'?availableBackgrounds().find(b=>b.imageUrl===project.background)?.id:null;
  switchPosterReuse(project,from,preset?null:asset.id);delete project.backgroundPlacement;delete project.templateImage;
  if(preset){project.template=id;project.background=null;project.backgroundId=null;}
  else {project.template='custom';project.background=asset.imageUrl;project.backgroundId=asset.id;}
  if(id==='retail')activateRetail();edited('底圖選擇');renderBackgrounds();renderProperties();syncRetailControls();
}
$('#background-select').addEventListener('change',e=>selectBackground(e.target.value));
$('#tab-templates').addEventListener('click',e=>{const button=e.target.closest('[data-uploaded-background]');if(button)selectBackground(button.dataset.uploadedBackground);});
// 採購核對：逐件簽名、標記意見、處理意見。
async function reviewPost(path,body){
  return workflowFetch(`/api/workflow/${encodeURIComponent(workflowItem.campaign_id)}${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
}
$('#properties').addEventListener('click',async e=>{
  const target=e.target.closest('[data-sign],[data-start-pin],[data-cancel-pin],[data-resolve-comment],[data-review-node]');if(!target||!taskMode())return;
  try{
    if(target.matches('[data-review-node]')){select(target.dataset.reviewNode);return;}
    if(target.matches('[data-start-pin]')){pinMode=!pinMode;pendingPin=null;renderProperties();if(pinMode)toast('請點選海報上要標記意見的位置');return;}
    if(target.matches('[data-cancel-pin]')){pendingPin=null;renderProperties();return;}
    if(target.matches('[data-sign]')){
      // 保存期間可以另選商品，簽名只屬於按下按鈕時的商品、任務、內容及輪次。
      const owner=project,revision=owner.revision,id=owner.archiveCampaignId,nodeId=selected;
      const signed=target.dataset.sign==='1',round=workflowItem.review?.round;
      if(activeRemoteChange())throw new Error('請載入最新海報後再核對商品');
      let seen=archiveContent(id);
      if(localUnsaved()){
        clearTimeout(archiveTimer);
        const receipt=await saveBeforeLeaving(owner);
        if(project!==owner||owner.archiveCampaignId!==id)return;
        if(owner.revision!==revision)throw new Error('保存期間海報已變更，請重新核對商品');
        lastArchived={owner,revision,receipt};
        seen=receipt.contentDigest;
      }
      if(!seen||!round||workflowItem?.campaign_id!==id||workflowItem.review?.round!==round)throw new Error('請載入最新海報後再核對商品');
      await reviewPost('/signoff',{nodeId,signed,seen,round});
      if(project!==owner)return;
      toast(signed?'已記錄你的核對':'已撤回核對');
    }
    if(target.matches('[data-resolve-comment]'))await reviewPost(`/comments/${target.dataset.resolveComment}/resolve`,{resolved:target.dataset.resolved==='1'});
    await refreshReview();
  }catch(error){toast(error.message);}
});
$('#properties').addEventListener('submit',async e=>{
  if(!e.target.matches('[data-comment-form]'))return;e.preventDefault();
  const text=e.target.text.value.trim();if(!text||!pendingPin)return;
  try{await reviewPost('/comments',{...pendingPin,text});pendingPin=null;toast('意見已標記在海報上');await refreshReview();}catch(error){toast(error.message);}
});
$('#properties').addEventListener('change',e=>{if(e.target.id==='picture-select'){selectPicture(selected,e.target.value);draw();}});
$('#properties').addEventListener('input',e=>{
  const key=e.target.dataset.pictureProp;if(!key)return;
  const n=project.nodes.find(n=>n.id===selected);if(!n||n.type!=='product')return;
  const pic=ensurePictures(n).find(p=>p.id===selectedPicture);if(!pic)return;
  // 只調整拖動的一軸。原本在圖區內的圖片保持在圖區內；含透明邊的圖片只需在可接受範圍內。
  const axis=key==='x'||key==='w'?['x','w']:['y','h'],inside=pic[axis[0]]>=0&&pic[axis[0]]+pic[axis[1]]<=1.00001;
  pic[key]=Number(e.target.value)/100;
  const [pos,size]=axis,limit=inside?1:2;
  pic[size]=Math.max(.02,Math.min(pic[size],inside?1:3));
  pic[pos]=Math.max(inside?0:-1,Math.min(pic[pos],limit-pic[size]));
  e.target.value=Math.round(pic[key]*100);edited('組內圖片位置修改');
});
$('#properties').addEventListener('click',e=>{
  const button=e.target.closest('[data-shadow]');if(!button)return;
  const n=project.nodes.find(n=>n.id===selected);if(!n||n.type!=='product')return;
  n.shadow=Number(button.dataset.shadow);edited(`圖片陰影：${button.textContent}`);renderProperties();
});
$('#properties').addEventListener('click',async e=>{
  const choice=e.target.closest('[data-select-picture]');if(choice){selectPicture(selected,choice.dataset.selectPicture);draw();return;}
  const arrange=e.target.closest('[data-arrange]')?.dataset.arrange;
  if(arrange){
    const n=project.nodes.find(n=>n.id===selected),owner=project;if(!n||n.type!=='product')return;
    await measureAssets(owner,pictures(n).map(p=>p.productId));
    if(project!==owner||!project.nodes.includes(n))return;
    if(arrange==='auto'){delete n.pictureLayoutChosen;delete n.pictureOrderChosen;autoLayoutPictures(n,project.products);growPictures(project.nodes,project.products,[n]);}
    else if(arrange==='swap'){if(GROUP_MODES[n.pictureLayout])swapGroup(n,project.products);else cycleOverlap(n);n.pictureOrderChosen=true;}
    else{layoutPictures(n,arrange,project.products);n.pictureLayoutChosen=true;}  // 之後自動排列仍沿用使用者選的擺法
    edited(`組內擺法：${GROUP_MODES[n.pictureLayout]||'自動'}`);renderProperties();return;
  }
  const action=e.target.closest('[data-compose]')?.dataset.compose;if(!action)return;
  const n=project.nodes.find(n=>n.id===selected);if(!n||n.type!=='product')return;
  try {
    if(action==='remove'){deletePictureSelection();return;}
    if(action==='remove-picture'){if(pictures(n).length>1&&removePicture(n,selectedPicture)){selectedPicture=null;edited('刪除組內圖片');renderProperties();}return;}
    if(action==='prepare'&&pictureSelectionExplicit){const pic=pictures(n).find(p=>p.id===selectedPicture);if(pic)await startCutout(pic.productId,n.id,[],pic.id);return;}
    if(action==='prepare'||action==='overlap'){await prepareProduct(n,action==='overlap');return;}
    const owner=project;
    await measureAssets(owner,[...pictures(n).map(p=>p.productId),$('#composition-product')?.value].filter(Boolean));
    if(project!==owner||!project.nodes.includes(n))return;
    const items=ensurePictures(n);
    if(action==='duplicate'){
      // 複製同一商品：新圖沿用原圖付印的貨號（不改用素材的 SKU）。
      const source=items.find(p=>p.id===selectedPicture)||items.find(p=>p.productId===n.productId)||items[0];
      const code=pictureCode(n,source,project.products.find(a=>a.id===source.productId));
      selectedPicture=addPicture(n,source.productId);
      const copy=items.find(p=>p.id===selectedPicture);if(copy&&(typeof source.code==='string'||code))copy.code=code;
    }
    if(action==='add'){const id=$('#composition-product').value;if(!id)throw new Error('請選擇商品圖片');selectedPicture=addPicture(n,id);}
    if(action==='replace'){const id=$('#composition-product').value;if(!id)throw new Error('請選擇替換圖片');const pic=items.find(p=>p.id===selectedPicture);if(pic)replaceSelectedPicture(n,pic,id);}
    if(action==='rotate'){const pic=items.find(p=>p.id===selectedPicture),area=imageRegion(n);if(pic)rotatePicture(pic,area,imageRatio(project.products.find(a=>a.id===pic.productId)));}
    if(action==='forward'||action==='backward')movePicture(n,selectedPicture,action==='forward'?1:-1);
    if(action==='side'||action==='overlap')layoutPictures(n,action);
    if(action==='merge'){
      const id=$('#merge-product').value;if(!id)throw new Error('請選擇另一個商品組件');
      if(!confirm('將另一商品合併進本組，保留本組名稱及規格、合計優惠件數，並清空總價供重新確認。是否繼續？'))return;
      mergeProducts(project,n.id,id);toast('已合併，請確認組合名稱、規格及優惠總價');
    }
    if(['auto','duplicate','add','replace','remove','merge'].includes(action))autoLayoutPictures(n,project.products);
    edited('商品組合修改');renderProperties();
  }catch(error){toast(error.message);}
});
async function renderLibrary() {
  const products = await provider.list($('#product-search').value);
  const choice=$('#product-select').value;
  $('#product-select').innerHTML=productOptions(choice,[],false,true);
  const visibleCount=project.products.filter(p=>isUploadAsset(p,project.products)).length;
  $('#product-count').textContent=visibleCount;
  $('#index-count').textContent=`${visibleCount} 已索引`;
  $('#product-list').innerHTML = products.length ? products.map(p=>`<article class="product-card"><img loading="lazy" alt="${esc(p.name)}"><strong title="${esc(p.name)}">${esc(p.name)}</strong><small title="${esc(p.filename||p.name)}">${esc(p.sku||p.filename||'本機上傳')}</small><button data-add="${esc(p.id)}">＋ 加入畫布</button><button class="index-edit" data-edit-index="${esc(p.id)}">編輯索引</button><button data-cutout="${esc(p.id)}">自動抠圖</button><button data-delete-asset="${esc(p.id)}" class="danger">刪除素材</button></article>`).join('') : '<div class="empty-state">尚無符合的商品<br>上傳圖片，開始第一張海報</div>';
  $('#product-list').querySelectorAll('.product-card img').forEach((img,i)=>{img.src=products[i].imageUrl;});
}
function renderTextResults() {
  const query=$('#text-search').value.trim().toLowerCase();
  const entries=textEntries(project).filter(e=>e.text && `${e.text} ${project.nodes.find(n=>n.id===e.id)?.sku || ''}`.toLowerCase().includes(query));
  $('#text-results').innerHTML=entries.length?entries.map(e=>`<button class="text-result" data-locate="${esc(e.id)}" data-field="${e.field}"><small>${e.label}</small><span>${esc(e.text)}</span></button>`).join(''):'<div class="empty-state">沒有符合的文字</div>';
}
function renderStatus() {
  $('#current-project-label').textContent=`目前項目：${project.campaign.name||'未命名'}`;
  $('#workflow-status').textContent=statusNames[project.status];$('#version').textContent=`版本 ${project.revision}`;
  $('#submit').disabled=project.status!=='draft';$('#approve').disabled=project.status!=='review';$('#return-draft').disabled=project.status==='draft';
  $('#history').innerHTML=project.history.slice(0,5).map(e=>`<div>${esc(new Date(e.at).toLocaleString('zh-HK'))} · V${e.revision}<br>${esc(e.message)}</div>`).join('');
  $('#element-count').textContent=`${project.nodes.length} 個元素`;
}
let checkAfterRender=false;
function renderChecks() {
  checkAfterRender=false;
  const {errors,warnings}=validate(project);
  const dimensions=sizeInfo(project);
  for(const n of project.nodes.filter(n=>n.type==='product'))for(const pic of pictures(n)){
    const asset=project.products.find(a=>a.id===pic.productId);
    if(!asset)continue;
    const image=fabricEditor?fabricEditor.loadedImage?.(asset.imageUrl):getImage(asset.imageUrl);
    if(!image?.naturalWidth){checkAfterRender=true;continue;}
    const areaH=imageRegion(n).h;
    const [iw,ih]=quarter(pic)?[image.naturalHeight,image.naturalWidth]:[image.naturalWidth,image.naturalHeight],factor=Math.min(pic.w*n.w/iw,pic.h*areaH/ih)*dimensions.scale;
    if(factor>1.2)warnings.push(`${n.name}：商品圖片輸出約放大 ${factor.toFixed(1)} 倍，建議更換高清素材`);
  }
  if(project.exportMode==='print'){const d=sizeInfo(project),safe=3*d.dpi/25.4/d.scale;for(const n of project.nodes)if(n.x<safe||n.y<safe||n.x+n.w>d.w-safe||n.y+n.h>d.h-safe)warnings.push('有元素距裁切邊緣不足 3 mm，請確認印刷安全邊距');}
  const measure=canvasMeasure(ctx);
  for(const n of project.nodes.filter(n=>n.type==='product')){
   if(overlappingText(n,measure).length)errors.push(`${n.name}：名稱、規格、原價或價格重疊，請點「重新整理文字間距」；空間不足時增大商品組或減小字號`);
   const overflow=retailText(n,measure).some(p=>{if(p.type!=='text'||!p.part||p.clip)return false;const b=region(n,p.part);return p.x<b.x-.5||p.y<b.y-.5||p.x+measure(p.text,p.size,p.family,p.weight)*(p.sx||1)>b.x+b.w+.5||p.y+p.size>b.y+b.h+.5;});
   if(overflow)warnings.push(`${n.name}：文字超出設定區域，請加大區域或開啟自動縮字`);
  }
  $('#check-results').innerHTML=(errors.length?errors.map(e=>`<div class="check error">! ${esc(e)}</div>`).join(''):'<div class="check ok">✓ 必填資料與基礎價格格式已通過</div>')+warnings.map(w=>`<div class="check">△ ${esc(w)}</div>`).join('');
}
const input = (label,key,value,type='text',extra='') => `<label>${label}<input data-prop="${key}" type="${type}" value="${esc(value)}" ${extra}></label>`;
function renderProperties() {
  const n=project.nodes.find(n=>n.id===selected);
  if(!n||n.type!=='product'||!pictures(n).some(p=>p.id===selectedPicture))pictureSelectionExplicit=false;
  $('#delete-selected').textContent='刪除所選商品／元素';
  const review=currentReview(),reviewer=reviewMode(),summary=review&&(reviewer||stageChecker()||review.comments?.length)?reviewSummary({review,user:window.posterUser||{},canResolve:!!window.posterUser?.permissions?.includes('edit'),pinning:pinMode,pendingPin}):'';
  if(reviewer&&n){
    if(n.type==='product'){const items=pictures(n);if(!items.some(p=>p.id===selectedPicture))selectedPicture=items[0]?.id;
      $('#properties').innerHTML=reviewProductPanel({node:n,review,user:window.posterUser||{},pictures:items,selectedPicture,assets:project.products,supervisor:!!workflowItem?.canSignAll})+summary;}
    else $('#properties').innerHTML=(['text','icon'].includes(n.type)&&!n.priceTag?`<div class="selection-title">核對文字</div><label>顯示文字<textarea data-prop="text" rows="3" maxlength="200">${esc(n.text)}</textarea></label>`:'<p class="hint">此元素屬版面設計，由市場部修改。</p>')+summary;
    return;
  }
  if(!n) { $('#properties').innerHTML=(reviewer?'<div class="empty-state">點選海報上的商品逐件核對<br>可直接修改文字及價錢</div>':'<div class="empty-state">選取畫布上的商品或文字<br>即可調整內容、尺寸與層級</div>')+summary;return; }
  $('#delete-selected').textContent='刪除所選商品／元素';
  let html=(n.type==='product'&&stageChecker()?reviewSignBlock({node:n,review,user:window.posterUser||{}}):'')+`<div class="selection-title">${n.type==='product'?'商品組件':['icon','imageIcon'].includes(n.type)?'促銷標識':'文字圖層'}</div>`;
  if(n.type==='product'){html+=`<label><input data-prop="imageOnly" type="checkbox" ${n.imageOnly?'checked':''}>只顯示圖片（隱藏名稱、規格及價格）</label>`;html+=n.imageOnly?compositionProperties(n):compositionProperties(n)+retailProperties(n);if(n.pdfOcr&&!n.imageOnly)html+=`<section class="checks"><h3>PDF 識別核對</h3><p class="hint">對照原頁核對名稱、規格、優惠總價及件數；識別結果可能有誤。</p><details><summary>識別原文</summary><pre style="white-space:pre-wrap">${esc([...n.pdfOcr.nameAndSpec,...n.pdfOcr.offer].map(r=>r.text).join('\n'))}</pre></details><label><input data-prop="pdfReview" type="checkbox" ${n.pdfReview?'checked':''}>已對照原 PDF 核對此商品</label></section>`;}
  else if(n.type==='imageIcon')html+=input('標識名稱','text',n.text,'text','maxlength="200"')+'<p class="hint">圖片等比例顯示，可拖曳、縮放及調整前後層級。</p>';
  else if(n.priceTag)html+=`<div class="property-grid"><label>總價<input data-price-tag="price" type="number" min="0.01" max="9999999" step="0.01" value="${esc(n.priceTag.price)}"></label><label>件數<input data-price-tag="quantity" type="number" min="1" max="99" step="1" value="${n.priceTag.quantity}"></label></div><p class="hint">展示：${esc(n.text)}。平均每件價由總價 ÷ 件數自動計算。</p>`;
  else{html+=`<label>顯示文字<textarea data-prop="text" rows="3" maxlength="200">${esc(n.text)}</textarea></label><p class="hint">用 ~~文字~~ 加刪除線（例如 ~~$14~~），**文字** 加粗（例如 **樂事**）。</p>`;if(n.type==='text'){const layout=n.textLayout||{};html+=`<div class="property-grid"><label>字重<select data-text-layout="weight">${[[300,'細'],[400,'標準'],[500,'中等'],[600,'半粗'],[700,'粗']].map(([v,l])=>`<option value="${v}" ${(layout.weight||600)===v?'selected':''}>${l}</option>`).join('')}</select></label><label>字體<select data-text-layout="font">${[['default','預設（蘋方）'],['poster','海報（英數 Arial）']].map(([v,l])=>`<option value="${v}" ${(layout.font||'default')===v?'selected':''}>${l}</option>`).join('')}</select></label><label>對齊<select data-text-layout="align">${[['left','靠左'],['center','置中'],['right','靠右']].map(([v,l])=>`<option value="${v}" ${(layout.align||'left')===v?'selected':''}>${l}</option>`).join('')}</select></label></div>`;}}
  if(n.type==='product'&&!n.imageOnly)html+=`<label>產地國旗${needsOrigin(n)?'（酒類／油類須標示）':''}${!n.origin&&flagByCode(n.originSuggested)?`<small>（活動表產地：${esc(flagByCode(n.originSuggested).name)}，非酒類預設不顯示）</small>`:''}<select data-origin>${originOptions(n)}</select></label>`;
  if(n.type==='product'){const goods=productOrder(project);html+=`<label>排位（第幾格，1＝第一格）<input data-product-order type="number" min="1" max="${goods.length}" step="1" value="${goods.indexOf(n)+1}"></label>`;}
  html+=`<label><input data-prop="locked" type="checkbox" ${n.locked?'checked':''}>鎖定位置及尺寸</label>`;
  html+='<details class="advanced-settings"><summary>進階：位置、尺寸與層級</summary>';
  html+=`<div class="property-grid">${input('X 位置','x',Math.round(n.x),'number',`min="0" max="${WIDTH}"`)}${input('Y 位置','y',Math.round(n.y),'number',`min="0" max="${HEIGHT}"`)}${input('寬度','w',Math.round(n.w),'number',`min="60" max="${WIDTH}"`)}${input('高度','h',Math.round(n.h),'number',`min="60" max="${HEIGHT}"`)}${['imageIcon','product'].includes(n.type)?'':input('字號','fontSize',n.fontSize,'number','min="1" max="1000"')+input('文字 / 標識顏色','color',n.color,'color')}</div>`;
  if(['text','icon'].includes(n.type))html+=`<label><input data-prop="autoFit" type="checkbox" ${n.autoFit!==false?'checked':''}>自動縮字以符合區域</label><p id="font-status" class="hint" role="status"></p>`;
  html+='<div class="property-buttons"><button data-action="front">移至最前</button><button data-action="back">移至最後</button><button data-action="duplicate">複製</button></div></details>';
  html+=`<button data-delete-node="${esc(n.id)}" class="danger remove-product">${n.type==='product'?'刪除此商品（含圖片、文字及價格）':'刪除此元素'}</button>`;
  $('#properties').innerHTML=html+(stageChecker()?summary:'');syncFontStatus(n);
}
function select(id, field=null) { if(['name','spec','original','price'].includes(field))activeRegion=field;editingRegion=false; pictureSelectionExplicit=false; $('#delete-selected').disabled=!id;if(selected!==id)selectedPicture=null;selected=id;focusField=field;renderProperties();draw(); }
function refresh() {
  repairPairedPriceBindings(project);
  project.exportMode='print';
  renderBatchCutout();
  const freshlyLoaded=historyOwner!==project;
  if(historyOwner!==project){editHistory.reset(project);historyOwner=project;historyButtons();}
  upgradeCanvasCoordinates(project);
  const repair=freshlyLoaded?repairProjectText(project,canvasMeasure(ctx)):{repaired:[],unresolved:[]};
  if(repair.repaired.length){editHistory.record(project);touch(project,'修復已保存的商品文字重疊');invalidatePreview();historyButtons();}
  const page=project.page||{width:1800,height:2560,unit:'px',dpi:150};for(const key of ['width','height','unit','dpi'])$('#page-'+key).value=page[key];
  provider = new UploadProductProvider(project.products);
  $('#campaign-name').value=project.campaign.name;$('#start-date').value=project.campaign.start;$('#end-date').value=project.campaign.end;$('#stores').value=project.campaign.stores;
  project.archiveCampaignId ||= uid();
  syncRetailControls();renderSteps();renderBackgrounds();renderLibrary();renderProperties();renderTextResults();renderStatus();renderChecks();draw();
  if(repair.repaired.length){queueSave();toast(`已修復 ${repair.repaired.length} 個商品的舊文字重疊，請重新確認海報`);}
}
function tab(name) { document.querySelectorAll('[data-tab]').forEach(b=>{const active=b.dataset.tab===name;b.classList.toggle('active',active);b.setAttribute('aria-selected',String(active));});document.querySelectorAll('.library .tab-body').forEach(el=>el.hidden=el.id!==`tab-${name}`); }
document.querySelectorAll('[data-tab]').forEach(b=>b.addEventListener('click',()=>tab(b.dataset.tab)));
$('#product-search').addEventListener('input',renderLibrary);$('#text-search').addEventListener('input',renderTextResults);
$('#product-upload').addEventListener('change',async e=>{
  // 整批圖片只加入開始上傳時的項目：處理期間切換了項目就停止，餘下圖片不加入另一個項目。
  const files=[...e.target.files],owner=project,library=provider;let added=0,stopped=0;e.target.value='';
  for(const [index,file] of files.entries()) {
    try {
      const imageUrl=await readImage(file);
      if(project!==owner){stopped=files.length-index;break;}
      library.add(file,imageUrl);added++;queueSave();   // 此刻仍是原項目：切換前的保存會包括已加入的圖片
    }
    catch(error){toast(`${file.name}：${error.message}`);}
  }
  if(project!==owner){toast(`處理期間已切換項目：${added?`已加入原項目 ${added} 張；`:''}${stopped} 張未加入，請在目前項目重新上傳`);return;}
  renderLibrary();if(added){renderNextAction();toast(`已加入 ${added} 張素材，點擊「加入畫布」開始排版`);}
});
// 組內圖片換了（例如抠圖）後重排：使用者或 Excel 指定的擺法照舊；自動擺法按新的形狀重新判斷；舊式手動排位不改。
async function refitGroup(node){
  const items=pictures(node);if(items.length<2)return;
  await measureAssets(project,items.map(p=>p.productId));
  if(node.pictureLayoutChosen&&GROUP_MODES[node.pictureLayout])layoutPictures(node,node.pictureLayout,project.products);
  else if(!node.pictureLayout||GROUP_MODES[node.pictureLayout])autoLayoutPictures(node,project.products);
}
async function measureAssets(owner,ids) {
  // Limit simultaneous full-resolution decodes even when importing a whole worksheet.
  const pending=[...new Set(ids)];
  async function measure(id){
    const asset=owner.products.find(p=>p.id===id);if(!asset)return;
    try{const image=getImage(asset.imageUrl);await image.decode();asset.imageWidth=image.naturalWidth;asset.imageHeight=image.naturalHeight;
      const probe=document.createElement('canvas');probe.width=160;probe.height=160;
      const context=probe.getContext('2d');context.drawImage(image,0,0,160,160);
      asset.imageBounds=contentBox(context.getImageData(0,0,160,160).data,160);}catch{/* Broken assets remain visible to existing checks; use a neutral ratio. */}
  }
  await Promise.all(Array.from({length:Math.min(3,pending.length)},async()=>{
    while(pending.length)await measure(pending.shift());
  }));
}
function arrangeAllProducts(){
  arrange(project);
  for(const node of project.nodes.filter(n=>n.type==='product'&&!n.locked))autoLayoutPictures(node,project.products);
  growPictures(project.nodes,project.products);
}
async function addIndexedProduct(id) {
  if(project.nodes.length>=100)return toast('最多支援 100 個元素');
  const product=await provider.get(id);if(!product)return;
  const owner=project;
  if(reviewMode())return toast('採購核對不能新增商品；要換成另一件商品，請在商品面板按「更換商品」');
  if(project.template==='retail'&&project.nodes.filter(n=>n.type==='product').length>=(project.retailRows||[3,3,4]).reduce((a,b)=>a+b,0))return toast('模板格數已滿，請先在第一步增加每行商品數');
  await measureAssets(owner,[...owner.nodes.filter(n=>n.type==='product').flatMap(n=>pictures(n).map(p=>p.productId)),id]);
  if(project!==owner||!project.products.some(p=>p.id===id))return;
  // 等待期間可能已加入其他元素（例如連按兩次）：加入前再檢查上限，與加入之間沒有等待。
  if(project.nodes.length>=100)return toast('最多支援 100 個元素');
  if(project.template==='retail'&&project.nodes.filter(n=>n.type==='product').length>=(project.retailRows||[3,3,4]).reduce((a,b)=>a+b,0))return toast('模板格數已滿，請先在第一步增加每行商品數');
  const node=productNode(product,project.nodes.filter(n=>n.type==='product').length);project.nodes.push(node);
  if(project.template==='custom'&&project.posterReuse){Object.assign(node,clampNodeTransform(node,WIDTH,HEIGHT));autoLayoutPictures(node,project.products);}else arrangeAllProducts();
  selected=node.id;
  edited('加入商品');renderProperties();
  return product;
}
$('#product-list').addEventListener('click',async e=>{
  const button=e.target.closest('[data-add]');
  if(button){await addIndexedProduct(button.dataset.add);return;}
  const editButton=e.target.closest('[data-edit-index]');if(!editButton)return;
  const product=await provider.get(editButton.dataset.editIndex);if(!product)return;
  $('#index-id').value=product.id;$('#index-name').value=product.name;$('#index-sku').value=product.sku;
  $('#index-aliases').value=(product.aliases||[]).join('\n');$('#index-filename').textContent=`原始檔名：${product.filename||product.name}`;
  $('#index-dialog').showModal();
});
$('#close-index').addEventListener('click',()=>$('#index-dialog').close());
$('#index-form').addEventListener('submit',async e=>{
  e.preventDefault();
  try{
    await provider.updateMetadata($('#index-id').value,{name:$('#index-name').value,sku:$('#index-sku').value,aliases:$('#index-aliases').value.split(/\n|,|，|;/)});
    // Existing poster nodes are snapshots, so updating the library does not
    // silently rename an approved poster or change its rendered appearance.
    $('#index-dialog').close();$('#lookup-results').innerHTML='';queueSave();renderLibrary();toast('商品圖片索引已更新，可用名稱、SKU 或別名配圖');
  }catch(error){toast(error.message);}
});
async function lookupProduct() {
  const result=await provider.resolve($('#lookup-name').value);
  if(result.status==='empty'){$('#lookup-results').innerHTML='<p class="hint">請先輸入商品名稱、SKU 或別名。</p>';return;}
  if(result.status==='matched'){
    const product=await addIndexedProduct(result.product.id);
    if(product){$('#lookup-results').innerHTML=`<div class="check ok">✓ 已關聯 ${esc(product.name)} 並加入畫布</div>`;toast('商品圖片已自動關聯');}
    return;
  }
  if(result.status==='missing'){$('#lookup-results').innerHTML='<div class="check">未找到商品圖片。請先上傳圖片，再透過「編輯索引」補充商品名稱或別名。</div>';return;}
  $('#lookup-results').innerHTML=`<p class="hint">找到 ${result.matches.length} 張候選圖片，請選擇正確的商品及角度：</p>`+result.matches.map(match=>`<button class="match-card" data-match="${esc(match.product.id)}"><img src="${esc(match.product.imageUrl)}" alt="${esc(match.product.name)}"><span><strong>${esc(match.product.name)}</strong><small>${esc(match.product.filename||match.product.name)}</small><small>${match.matchedBy} · ${match.exact?'完整匹配':'部分匹配'}</small></span></button>`).join('');
}
$('#lookup').addEventListener('click',lookupProduct);
$('#lookup-name').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();lookupProduct();}});
$('#lookup-name').addEventListener('input',()=>$('#lookup-results').innerHTML='');
$('#lookup-results').addEventListener('click',async e=>{
  const button=e.target.closest('[data-match]');if(!button)return;
  const product=await addIndexedProduct(button.dataset.match);
  if(product)$('#lookup-results').innerHTML=`<div class="check ok">✓ 已選擇 ${esc(product.name)} 並加入畫布</div>`;
});
$('#text-results').addEventListener('click',e=>{
  const button=e.target.closest('[data-locate]');if(!button)return;
  select(button.dataset.locate,button.dataset.field);canvas.scrollIntoView({behavior:'smooth',block:'center'});canvas.classList.remove('focused');requestAnimationFrame(()=>canvas.classList.add('focused'));
  const field=$(`[data-prop="${button.dataset.field}"]`);field?.focus({preventScroll:true});
});
for (const [id,key] of [['campaign-name','name'],['start-date','start'],['end-date','end'],['stores','stores']]) $('#'+id).addEventListener('input',e=>{project.campaign[key]=e.target.value;edited('活動資料修改');});
$('#properties').addEventListener('input',e=>{
  const key=e.target.dataset.prop,n=project.nodes.find(n=>n.id===selected);if(!key||!n)return;
  let value=e.target.type==='checkbox'?e.target.checked:e.target.value;
  if(n.locked&&['x','y','w','h'].includes(key))return;
  // 價格範圍（28-30）輸入中：等離開欄位（change）時才拆成兩個欄位，避免打到一半被當成價格。
  if(['price','originalPrice'].includes(key)&&/\d\s*[-–—~～至]/.test(String(value)))return;
  const bounds={x:[0,WIDTH-n.w],y:[0,HEIGHT-n.h],w:[60,WIDTH],h:[60,HEIGHT],fontSize:[1,1000],priceFontSize:[1,1000],shadow:[0,30],quantity:[1,99]};
  if(bounds[key]) { if(value==='')return;value=Number(value);if(!Number.isFinite(value))return;value=Math.min(bounds[key][1],Math.max(bounds[key][0],value));if(key==='quantity')value=Math.round(value); }
  if(key==='price2'&&String(value).trim()&&Number(n.quantity||1)!==1){e.target.value='';toast(`已設多件優惠（${n.quantity} 件）；兩件各自售價須先把件數改為 1`);return;}
  if(key==='quantity'&&n.price2&&value!==1){e.target.value=n.quantity||1;toast('兩件各自售價時件數須為 1；要改為多件優惠，請先清除第二件售價');return;}
  if(key==='cardStyle'){try{applyProductLayout(n,canvasMeasure(ctx),value);edited('切換商品排版並重新對齊');renderProperties();}catch(error){e.target.value=n.cardStyle||'classic';toast(error.message);}return;}
  const previous=structuredClone(n);
  if(key==='price2')setSecondPrice(n,value);else if(key==='sku'&&n.type==='product')setCardCode(n,String(value).trim());else n[key]=value;
  if(n.pdfOcr&&['name','spec','price','quantity','price2','originalPrice2','originalPrice','originalPriceMax'].includes(key)){n.pdfReview=false;const review=$('#properties [data-prop="pdfReview"]');if(review)review.checked=false;}if(key==='priceFontSize')setFontSize(n,'price',value);if(key==='fontSize')setFontSize(n,'text',value);n.x=Math.max(0,Math.min(n.x,WIDTH-n.w));n.y=Math.max(0,Math.min(n.y,HEIGHT-n.h));
  if(n.type==='product'&&!n.imageOnly&&['name','brand','spec','price2','originalPrice2','originalPrice','originalPriceMax','price','quantity','priceFontSize','w','h'].includes(key)){try{applyProductLayout(n,canvasMeasure(ctx));}catch(error){Object.keys(n).forEach(k=>delete n[k]);Object.assign(n,previous);e.target.value=previous[key]??'';toast(error.message);return;}}
  focusField=null;edited('元素資料修改');if(key==='imageOnly'){activeRegion='image';editingRegion=false;renderProperties();draw();}syncFontStatus(n);if(['cardStyle','averageRounding','quantity','price','price2','originalPrice2','originalPrice','originalPriceMax'].includes(key)){const label=$('#offer-preview');if(label)label.textContent=`展示：${n.cardStyle==='retail'?('$'+offer(n).main+(offer(n).bundle?' · '+offer(n).bundle:'')):priceLabel(n)}`;}
});
$('#properties').addEventListener('change',e=>{
  const n=project.nodes.find(n=>n.id===selected),key=e.target.dataset.prop,layout=e.target.dataset.textLayout;
  if(n&&['price','originalPrice'].includes(key)&&/\d\s*[-–—~～至]/.test(e.target.value)){
    const previous=structuredClone(n);
    if(!applyPriceRange(n,key,e.target.value)){e.target.value=n[key]??'';toast('單一商品的售價不可填範圍；兩件各自售價請先加入第二張商品圖');return;}
    if(n.type==='product'&&!n.imageOnly)try{applyProductLayout(n,canvasMeasure(ctx));}catch(error){Object.keys(n).forEach(k=>delete n[k]);Object.assign(n,previous);toast(error.message);renderProperties();return;}
    edited(key==='price'?'價格範圍：兩件各自售價':'原價範圍');renderProperties();toast(key==='price'?`已拆成第一件 $${n.price}、第二件 $${n.price2}`:`已拆成原價 $${n.originalPrice}${n.price2?`、第二件原價 $${n.originalPrice2}`:`、原價上限 $${n.originalPriceMax}`}`);return;
  }
  if(n&&e.target.matches('[data-origin]')){
    const flag=setOrigin(n,e.target.value);
    edited(flag?`產地國旗：${flag.name}`:e.target.value===NO_ORIGIN?'刪除產地':'移除產地國旗');renderProperties();return;
  }
  if(n&&e.target.matches('[data-product-order]')){
    // 恒常版式按次序重新排位；其他版式沿用各格位置，只交換商品。
    const retail=project.template==='retail',followers=attachFollowers(project);   // 國旗、角標跟隨所屬商品卡
    let moved=false;try{moved=moveProductTo(project,n.id,Number(e.target.value),{keepSlots:!retail});}catch(error){toast(error.message);renderProperties();return;}
    if(moved){if(retail)arrangeAllProducts();else for(const g of productOrder(project))if(!g.imageOnly)try{applyProductLayout(g,canvasMeasure(ctx));}catch{}
      moveFollowers(followers,{width:WIDTH,height:HEIGHT});
      edited(`商品排位改為第 ${productOrder(project).indexOf(n)+1} 格`);}
    renderProperties();return;
  }
  const tagKey=e.target.dataset.priceTag;
  if(n?.priceTag&&tagKey&&!n.locked){const tag={...n.priceTag,[tagKey]:tagKey==='quantity'?Number(e.target.value):String(e.target.value).replace(/^[$＄]\s*/,'')};if(!validPriceTag(tag)){e.target.value=n.priceTag[tagKey];return toast('總價請填正數金額（最多兩位小數），件數 1–99');}n.priceTag=tag;n.text=priceTagLabel(tag);edited('價格牌修改');renderProperties();return;}
  if(n&&layout&&!n.locked){n.textLayout={...n.textLayout,[layout]:layout==='weight'?Number(e.target.value):e.target.value};edited('文字樣式修改');return;}
  if(n && key && e.target.type==='number') e.target.value=n[key];
});
$('#properties').addEventListener('click',e=>{
  const action=e.target.closest('[data-action]')?.dataset.action,index=project.nodes.findIndex(n=>n.id===selected);if(!['front','back','delete','duplicate'].includes(action)||index<0)return;
  const n=project.nodes[index];
  // 商品之間的格位次序不變：已貼着相鄰一格商品時不再移動。
  if((action==='front'||action==='back')&&!moveLayer(project,n.id,action==='front'))return toast(n.type==='product'?`已在${action==='front'?'下一格商品之下':'上一格商品之上'}；商品之間的先後即格位，要改請用排位`:'已在最上／最底層');
  if(action==='delete'){deleteNodes([selected]);return;}
  if(action==='duplicate'){if(project.nodes.length>=100)return toast('最多支援 100 個元素');const copy={...structuredClone(n),id:uid(),x:Math.min(n.x+20,WIDTH-n.w),y:Math.min(n.y+20,HEIGHT-n.h)};project.nodes.push(copy);selected=copy.id;}
  edited('圖層修改');renderProperties();
});
$('#deselect').addEventListener('click',()=>select(null));
$('#auto-layout').addEventListener('click',async ()=>{
 const owner=project;
 await measureAssets(owner,owner.nodes.filter(n=>n.type==='product').flatMap(n=>pictures(n).map(p=>p.productId)));
 if(project!==owner)return;
 if(retailPageErrors(project).length)return toast(retailPageErrors(project)[0]);
 finishDrag();fabricEditor?.stopDragging();arrangeAllProducts();edited('自動排列商品');renderProperties();
 toast('已按圖片比例及海報空間調整商品排列與大小，請確認價格與文字');
});
function addText(icon=false) {
  if(project.nodes.length>=100)return toast('最多支援 100 個元素');
  const n={id:uid(),type:icon?'icon':'text',text:icon?'新品':'輸入宣傳文字',x:60,y:180,w:icon?120:350,h:icon?70:100,fontSize:icon?32:30,color:'#e52731',shadow:0};
  project.nodes.push(n);selected=n.id;edited('新增文字');renderProperties();
}
$('#add-text').addEventListener('click',()=>addText());$('#add-icon').addEventListener('click',()=>{renderIcons();$('#icon-dialog').showModal();});
$('#close-icons').addEventListener('click',()=>$('#icon-dialog').close());
$('#add-text-icon').addEventListener('click',()=>{addText(true);$('#icon-dialog').close();});
let flagPresets=null;
async function renderFlagPresets(){
 try{flagPresets??=await (await fetch('assets/flags/index.json')).json();}catch{flagPresets=null;$('#flag-presets').innerHTML='<p class="hint">內置國旗載入失敗，請重新整理頁面。</p>';return;}
 $('#flag-presets').innerHTML=flagPresets.map(f=>`<button data-flag="${esc(f.code)}" class="icon-asset flag-preset" title="加入「${esc(f.name)}」國旗"><img src="assets/flags/${esc(f.code)}.png" alt="${esc(f.name)}"></button>`).join('');
}
function renderIcons(){
 renderFlagPresets();
 $('#icon-library').innerHTML=(project.icons||[]).map(a=>`<button data-icon-id="${esc(a.id)}" class="icon-asset"><img src="${esc(a.imageUrl)}" alt="${esc(a.name)}"><span>${esc(a.name)}</span><small>加入海報</small></button>`).join('')||'<p class="hint">尚未上傳標識，請上傳國旗、品牌 Logo、促銷貼紙或其他標識圖片。</p>';
}
function placeIcon(asset){
 if(project.nodes.length>=100)throw new Error('最多支援 100 個元素');
 const n=iconNode(asset,project);project.nodes.push(n);selected=n.id;selectedPicture=null;pictureSelectionExplicit=false;
 edited('加入圖片標識');renderProperties();
}
$('#icon-library').addEventListener('click',e=>{
 const id=e.target.closest('[data-icon-id]')?.dataset.iconId;if(!id)return;
 try{placeIcon(project.icons.find(a=>a.id===id));$('#icon-dialog').close();}catch(error){toast(error.message);}
});
// 內置國旗：與上傳的標識一樣存入本海報的標識素材（同一國旗只存一次），按設計師尺寸加入。
$('#flag-presets').addEventListener('click',async e=>{
 const button=e.target.closest('[data-flag]'),flag=flagPresets?.find(f=>f.code===button?.dataset.flag);if(!flag)return;
 const owner=project;button.disabled=true;
 try{
  let asset=(owner.icons||[]).find(a=>a.flag===flag.code);
  if(!asset){
   if((owner.icons||[]).length>=50)throw new Error('最多儲存 50 張標識素材');
   const blob=await (await fetch(`assets/flags/${flag.code}.png`)).blob(),imageUrl=await readImage(new File([blob],`${flag.code}.png`,{type:'image/png'})),image=getImage(imageUrl);await image.decode();if(project!==owner)return;
   if((owner.icons||[]).length>=50)throw new Error('最多儲存 50 張標識素材');   // 下載期間可能已加入其他標識
   asset=(owner.icons||[]).find(a=>a.flag===flag.code)||{id:uid(),name:`${flag.name}國旗`,imageUrl,width:image.naturalWidth,height:image.naturalHeight,flag:flag.code};
   if(!(owner.icons||[]).includes(asset))(owner.icons||=[]).push(asset);
  }
  placeIcon(asset);$('#icon-dialog').close();toast(`已加入${flag.name}國旗，請拖到商品圖左上角`);
 }catch(error){toast(error.message);}
 finally{button.disabled=false;}
});
$('#icon-upload').addEventListener('change',async e=>{
 const owner=project;let count=0;e.target.disabled=true;
 try{for(const file of e.target.files){
  if((owner.icons||[]).length>=50)throw new Error('最多儲存 50 張標識素材');
  if(owner.nodes.length>=100)throw new Error('最多支援 100 個元素');
  const imageUrl=await readImage(file),image=getImage(imageUrl);await image.decode();if(project!==owner)return;
  if((owner.icons||[]).length>=50)throw new Error('最多儲存 50 張標識素材');   // 讀圖期間可能有另一次上傳：加入前再檢查
  const asset={id:uid(),name:file.name.replace(/\.[^.]+$/,'').slice(0,200),imageUrl,width:image.naturalWidth,height:image.naturalHeight};
  (owner.icons||=[]).push(asset);placeIcon(asset);count++;
 }
 }catch(error){toast(error.message);}
 finally{e.target.disabled=false;e.target.value='';if(project===owner){renderIcons();if(count){$('#icon-dialog').close();toast(`已上傳並加入 ${count} 張標識，可拖曳調整位置`);}}}
});
document.querySelectorAll('[data-template]').forEach(b=>b.addEventListener('click',()=>selectBackground(b.dataset.template)));
$('#background-upload').addEventListener('change',async e=>{
 const file=e.target.files[0];if(!file)return;const owner=project,revision=project.revision;e.target.disabled=true;   // 版本在開始時記下
 try{
  const inputFile=(file.type==='application/pdf'||/\.pdf$/i.test(file.name))?await importPdfPage(file,message=>{$('#pdf-upload-status').textContent=message;}):file;if(!inputFile)return;
  const imageUrl=await readImage(inputFile),image=new Image();image.src=imageUrl;await image.decode();
  if(project!==owner)throw new Error('目前項目已切換，請重新上傳');
  if(creatingProject)throw new Error('正在建立項目，請稍候');
  const next=newProjectFromPoster(owner,{id:uid(),name:inputFile.name,imageUrl},{width:image.naturalWidth,height:image.naturalHeight});
  sizeInfo(next);
  if(inputFile.reconstruction)applyPdfReconstruction(next,inputFile.reconstruction);
  // 保存原始 PDF（本機），「全自動換商品」選這張底圖時直接沿用原檔與頁碼，不必再上傳。
  if(inputFile.source)await savePosterPdf(next.backgroundId,{name:inputFile.source.name,page:inputFile.page,blob:inputFile.source},next.backgrounds.map(b=>b.id)).catch(error=>toast(`原始 PDF 未能保存：${error.message}`));
  // 讀取底圖或本機保存 PDF 期間修改了目前活動：停止，避免以較新的版本為準而漏存（請保存後重新上傳）。
  if(project!==owner||owner.revision!==revision)throw new Error('上傳期間目前活動有修改，未有建立新項目；修改已保留，請重新上傳底圖');
  creatingProject=true;
  try{await saveAndOpenNewProject(next,owner,revision);}finally{creatingProject=false;}
  toast('已保存原項目並建立新活動，請先填寫活動名稱、日期及門店，再點「下一步：加商品」。');
 }catch(error){toast(error.message);}finally{e.target.value='';e.target.disabled=false;$('#pdf-upload-status').textContent='';}
});

function coordinates(e){const r=canvas.getBoundingClientRect();return{x:(e.clientX-r.left)*WIDTH/r.width,y:(e.clientY-r.top)*HEIGHT/r.height};}
canvas.addEventListener('pointerdown',e=>{
  if(fabricEditor||e.button!==0||!e.isPrimary)return;
  finishDrag();
  if(backgroundEditing){const image=getImage(project.template==='custom'?project.background:templatePaths[project.template]);if(!image?.naturalWidth)return;const point=coordinates(e),box=backgroundBox(project,image.naturalWidth,image.naturalHeight);const resize=Math.abs(point.x-box.x-box.w)<24&&Math.abs(point.y-box.y-box.h)<24;if(!resize&&!backgroundMoving)return;drag={background:true,pointerId:e.pointerId,start:point,original:box,resize};canvas.setPointerCapture(e.pointerId);e.preventDefault();return;}
  const p=coordinates(e),n=[...project.nodes].reverse().find(n=>p.x>=n.x-6&&p.x<=n.x+n.w+6&&p.y>=n.y-6&&p.y<=n.y+n.h+6);
  if(n?.type==='product'){
   const key=editingRegion&&n.id===selected?activeRegion:['price','name','spec','original'].find(key=>{const b=region(n,key);return p.x>=n.x+b.x&&p.x<=n.x+b.x+b.w&&p.y>=n.y+b.y&&p.y<=n.y+b.y+b.h;});
   if(key){const b=region(n,key);if(p.x>=n.x+b.x&&p.x<=n.x+b.x+b.w&&p.y>=n.y+b.y&&p.y<=n.y+b.y+b.h){selectRegion(n.id,key);if(n.locked)return;canvas.setPointerCapture(e.pointerId);drag={id:n.id,region:key,pointerId:e.pointerId,start:p,original:b,resize:Math.abs(p.x-(n.x+b.x+b.w))<18&&Math.abs(p.y-(n.y+b.y+b.h))<18,moved:false};return;}}
  }
  select(n?.id??null);if(!n||n.locked)return;const hit=pictureAt(n,p,project.products);if(hit){selectPicture(n.id,hit);draw();}canvas.setPointerCapture(e.pointerId);
  drag={id:n.id,pointerId:e.pointerId,start:p,original:{x:n.x,y:n.y,w:n.w,h:n.h},resize:Math.abs(p.x-(n.x+n.w))<18&&Math.abs(p.y-(n.y+n.h))<18,moved:false};
});
canvas.addEventListener('pointermove',e=>{
  if(!drag||e.pointerId!==drag.pointerId)return;
  if(e.pointerType==='mouse'&&(e.buttons&1)===0){finishDrag();return;}
  if(drag.background){const p=coordinates(e),box=drag.original;if(drag.resize){const w=Math.max(30,Math.min(WIDTH*5,box.w+p.x-drag.start.x));project.backgroundPlacement={...box,w,h:w*box.h/box.w};}else project.backgroundPlacement={...box,x:box.x+p.x-drag.start.x,y:box.y+p.y-drag.start.y};drag.moved=true;draw();return;}
  const p=coordinates(e),n=project.nodes.find(n=>n.id===drag.id);if(!n)return;
  const dx=p.x-drag.start.x,dy=p.y-drag.start.y;if(Math.abs(dx)+Math.abs(dy)<2&&!drag.moved)return;
  drag.moved=true;
  if(drag.region){const b=drag.original;setRegionBox(n,drag.region,{x:b.x+(drag.resize?0:dx),y:b.y+(drag.resize?0:dy),w:b.w+(drag.resize?dx:0),h:b.h+(drag.resize?dy:0)});draw();return;}
  if(drag.resize){const ratio=drag.original.h/drag.original.w;n.w=Math.min(WIDTH-n.x,(HEIGHT-n.y)/ratio,Math.max(1,drag.original.w+dx));n.h=n.w*ratio;}
  else{n.x=Math.max(0,Math.min(WIDTH-n.w,drag.original.x+dx));n.y=Math.max(0,Math.min(HEIGHT-n.h,drag.original.y+dy));}
  if(!drag.resize&&$('#snap-enabled').checked){const snapped=snapPosition(n,project.nodes,WIDTH,HEIGHT);n.x=snapped.x;n.y=snapped.y;}
  draw();
});
function finishDrag(){const previous=drag;drag=null;if(previous&&canvas.hasPointerCapture(previous.pointerId))canvas.releasePointerCapture(previous.pointerId);if(previous?.moved){edited('位置或尺寸修改');renderProperties();}}
window.addEventListener('pointerup',finishDrag);window.addEventListener('pointercancel',finishDrag);window.addEventListener('blur',finishDrag);document.addEventListener('visibilitychange',()=>{if(document.hidden)finishDrag();});
canvas.addEventListener('pointerup',finishDrag);canvas.addEventListener('pointercancel',finishDrag);canvas.addEventListener('lostpointercapture',finishDrag);
$('#run-checks').addEventListener('click',()=>{renderChecks();toast('基礎資料檢查已更新，未連接門店價格');});
for (const [id,action] of [['submit','submit'],['approve','approve'],['return-draft','return']]) $('#'+id).addEventListener('click',()=>{
  try{transition(project,action);invalidatePreview();queueSave();renderStatus();renderChecks();toast(action==='approve'?'已記錄校對狀態，請確認門店價格':'流程狀態已更新');}catch(error){renderChecks();toast(error.message);}
});
function download(blob,name){const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),10000);}
const filename = () => project.campaign.name.replace(/[\\/:*?"<>|]/g,'_').slice(0,60)||'poster';
$('#export').addEventListener('click',()=>goStep(3));
$('#generate-poster').addEventListener('click',async()=>{
  if(generating)return;
  const blocked=firstIncomplete(project,3);if(blocked){goStep(blocked.step);toast(blocked.issues[0]);return;}
  const ownerProject=project, snapshot=copyProject(project);generating=true;busyStart();submitReviewError='';$('#generate-poster').disabled=true;
  invalidatePreview();$('#output-status').textContent='正在載入圖片並生成海報…';
  try{
    const collisions=snapshot.nodes.filter(n=>n.type==='product'&&overlappingText(n,canvasMeasure(ctx)).length);if(collisions.length)throw new Error('商品文字有重疊，請先重新整理文字間距');
    const factor=exportFactor(),dimensions=exportInfo(snapshot,factor);
    const rendered=await renderPosterBlob(snapshot,factor);
    renderChecks();
    const blob=await withDpi(rendered,dimensions.dpi);
    if(project!==ownerProject||project.revision!==snapshot.revision||project.status!==snapshot.status)throw new Error('生成期間內容已變更，請重新校對及生成');
    const safeName=snapshot.campaign.name.replace(/[\\/:*?"<>|]/g,'_').slice(0,60)||'poster';
    generatedPoster={snapshot,blob,url:URL.createObjectURL(blob),revision:snapshot.revision,name:`${safeName}-V${snapshot.revision}.png`};renderWorkflowReview();
    $('#final-image').src=generatedPoster.url;$('#final-image').hidden=false;$('#preview-placeholder').hidden=true;$('#download-poster').disabled=true;$('#download-pdf').disabled=true;$('#download-pdf-a4').disabled=true;renderSteps();
    $('#output-status').textContent=`版本 ${snapshot.revision} 已生成。下載的檔案與此預覽完全相同。`;
    archivePreview(generatedPoster);
  }catch(error){toast(error.message);$('#output-status').textContent=`生成失敗：${error.message}`;}
  finally{generating=false;busyEnd();$('#generate-poster').disabled=false;}
});
function exportFactor(){return Number($('#export-quality')?.value)||1;}
$('#export-quality').addEventListener('change',()=>{renderSteps();if(generatedPoster)$('#output-status').textContent='清晰度已更改，重新生成海報後套用。';});
$('#download-poster').addEventListener('click',()=>{
  if(!downloadReady()){toast(taskMode()&&!canDownloadDraft()?'最終批核後才可下載印刷':'請先生成目前版本的海報預覽');return;}
  download(generatedPoster.blob,generatedPoster.name);
});
let archiveListTicket=0;
async function renderArchiveList(reset=false){
  const ticket=++archiveListTicket;
  if(reset){archiveOffset=0;$('#archive-list').innerHTML='';}
  $('#more-archives').disabled=true;
  try{
    const rows=await listArchives(archiveOffset);if(ticket!==archiveListTicket)return;archiveOffset+=rows.length;
    if(!archiveOffset)$('#archive-list').textContent='尚無伺服器存檔';
    $('#archive-list').insertAdjacentHTML('beforeend',rows.map(row=>`<button data-archive="${esc(row.id)}"><strong>${esc(row.name)} · #${row.sequence} · V${row.revision}</strong><span>${row.confirmed_by?'已確認 · '+esc(row.confirmed_by):'草稿'} · ${esc(new Date(row.created_at).toLocaleString('zh-HK'))}</span></button>`).join(''));
    $('#more-archives').hidden=rows.length<50;
  }catch(error){if(ticket!==archiveListTicket)return;toast(error.message);if(reset)$('#archive-list').textContent='無法讀取伺服器存檔，請確認後端服務。';}
  finally{if(ticket===archiveListTicket)$('#more-archives').disabled=false;}
}
$('#open-archives').addEventListener('click',()=>{++archiveViewTicket;viewedArchive=null;$('#archive-dialog').showModal();$('#archive-detail').hidden=true;renderArchiveList(true);});
$('#close-archives').addEventListener('click',()=>$('#archive-dialog').close());
$('#more-archives').addEventListener('click',()=>renderArchiveList());
let archiveViewTicket=0,restoringArchive=false;
$('#archive-list').addEventListener('click',async e=>{
  const button=e.target.closest('[data-archive]');if(!button||deletingCampaign||restoringArchive)return;
  const ticket=++archiveViewTicket;viewedArchive=null;$('#archive-detail').hidden=true;$('#archive-load-status').textContent='正在讀取版本資料…';
  try{
    const result=await getArchiveDetails(button.dataset.archive);if(ticket!==archiveViewTicket)return;viewedArchive=result;$('#archive-load-status').textContent='';
    const v=result.version,c=result.project.campaign;
    $('#archive-detail').hidden=false;$('#archive-detail-title').textContent=`${c.name} · 存檔 #${v.sequence} · V${v.revision}`;
    $('#archive-detail-info').textContent=`${c.start||'未填日期'} — ${c.end||'未填日期'} · ${c.stores||'未填門店'} · ${v.confirmed_by?(result.project.savedBy?'確認帳號：':'歷史確認人（未驗證身份）：')+v.confirmed_by:'未確認草稿'} · ${new Date(v.created_at).toLocaleString('zh-HK')} · SHA-256：${v.digest}`;
    $('#archive-poster').hidden=!v.poster_hash;$('#archive-png').hidden=!v.poster_hash;
    if(v.poster_hash)$('#archive-poster').src=`/api/archives/${encodeURIComponent(v.id)}/poster`;else $('#archive-poster').removeAttribute('src');
    $('#archive-detail').scrollIntoView({block:'nearest'});
  }catch(error){if(ticket===archiveViewTicket){$('#archive-load-status').textContent='版本讀取失敗：'+error.message;toast(error.message);}}
});
$('#archive-json').addEventListener('click',async()=>{
 if(!viewedArchive)return;const id=viewedArchive.version.id;$('#archive-json').disabled=true;$('#archive-load-status').textContent='正在下載完整資料及圖片…';
 try{const full=await getArchive(id);download(new Blob([JSON.stringify(full.project)],{type:'application/json'}),`archive-${id}.json`);$('#archive-load-status').textContent='備份已下載';}
 catch(error){$('#archive-load-status').textContent='備份下載失敗：'+error.message;}
 finally{$('#archive-json').disabled=false;}
});
$('#archive-png').addEventListener('click',async()=>{
  if(!viewedArchive)return;const version=viewedArchive.version;
  try{const response=await fetch(`/api/archives/${encodeURIComponent(version.id)}/poster`);if(!response.ok)throw new Error('讀取海報失敗');download(await response.blob(),`poster-${version.id}.png`);}catch(error){toast(error.message);}
});
$('#archive-restore').addEventListener('click',async()=>{
  if(!viewedArchive||restoringArchive||deletingCampaign||!confirm('將開啟此活動繼續編輯；目前草稿會先保存，之後自動更新該活動的最新存檔。'))return;
  restoringArchive=true;$('#archive-restore').disabled=true;
  $('#archive-load-status').textContent='正在保存目前草稿…';
  try{
    const source=viewedArchive,owner=project,revision=project.revision;
    await waitForArchive(flushLocalSave(owner),{timeoutMs:30000});
    try{await saveBeforeLeaving(project);}catch(error){if(!mayLeaveAfterSaveError(error))throw error;}
    if(project!==owner||project.revision!==revision)throw new Error('目前草稿已變更，請重試');
    $('#archive-load-status').textContent='正在讀取此版本的完整圖片…';
    const full=await getArchive(source.version.id);
    if(project!==owner||project.revision!==revision)throw new Error('目前草稿已變更，請重試');
    const restored=restoreProject(full.project);
    restored.archiveCampaignId=source.version.campaign_id;restored.parentArchiveId=source.version.id;
    // 繼續編輯會更新此活動的最新存檔：以伺服器最新版本為基準，之後有人保存即衝突，不會用這份內容覆蓋。
    catchUpRevision(restored,(await adoptLatestBase(restored.archiveCampaignId))?.revision);
    if(project!==owner||project.revision!==revision)throw new Error('目前草稿已變更，請重試');
    // 先讀取此活動的採購任務：屬任務的海報要遵守鎖定及「批核後才可下載」。
    releaseEditLock();invalidatePreview();project=restored;workflowItem=null;selected=null;selectedPicture=null;images.clear();await loadWorkflowItem();
    refresh();queueSave();$('#archive-dialog').close();toast(taskMode()?`已開啟採購任務 ${workflowItem.code}`:'已開啟活動，修改後自動更新存檔');
  }catch(error){$('#archive-load-status').textContent='開啟失敗：'+error.message;toast(error.message);}
  finally{restoringArchive=false;$('#archive-restore').disabled=false;}
});
$('#backup').addEventListener('click',()=>download(new Blob([JSON.stringify(project)],{type:'application/json'}),`${filename()}-V${project.revision}.json`));
$('#restore').addEventListener('change',async e=>{
  const file=e.target.files[0];if(!file)return;
  try{
    if(file.size>150*1024*1024)throw new Error('備份不可超過 150 MB');
    const restored=parseBackup(await file.text());
    if(!window.confirm('匯入將取代目前專案。請確認已匯出目前專案備份。'))return;
    catchUpRevision(restored,(await adoptLatestBase(restored.archiveCampaignId))?.revision);   // 匯入的備份屬伺服器上的活動：以最新版本為基準
    releaseEditLock();invalidatePreview();project=restored;workflowItem=null;selected=null;selectedPicture=null;images.clear();await loadWorkflowItem();
    refresh();queueSave();toast(taskMode()?`已匯入採購任務 ${workflowItem.code} 的海報`:'專案已匯入，流程狀態重設為草稿');
  }catch(error){toast(`匯入失敗：${error.message}`);}finally{e.target.value='';}
});

$('#apply-size').addEventListener('click',()=>{
 try{applyCanvasSize({width:Number($('#page-width').value),height:Number($('#page-height').value),unit:$('#page-unit').value,dpi:Number($('#page-dpi').value)});toast('整張海報尺寸已套用');}catch(error){toast(error.message);}
});
$('#page-preset').addEventListener('change',e=>{
 const presets={legacy:[1800,2560,'px',150],a4:[210,297,'mm',300],a3:[297,420,'mm',300],a2:[438,617,'mm',300],shop:[435,620,'mm',300],square:[1080,1080,'px',150],story:[1080,1920,'px',150],wide:[1920,1080,'px',150]};
 const p=presets[e.target.value];if(!p)return;['width','height','unit','dpi'].forEach((k,i)=>$('#page-'+k).value=p[i]);
});
function syncPageInputs(){
 const page=project.page||{width:1800,height:2560,unit:'px',dpi:150};
 for(const prefix of ['page-','edit-page-'])for(const key of ['width','height','unit','dpi'])$('#'+prefix+key).value=page[key];
}
function applyCanvasSize(page){
 finishDrag();fabricEditor?.stopDragging();resizeProject(project,page);delete project.backgroundPlacement;project.backgroundFit='contain';
 backgroundEditing=false;selected=null;syncPageInputs();edited('海報畫布尺寸修改（保留商品與文字）');renderProperties();
}
$('#edit-background').addEventListener('click',()=>{
 finishDrag();fabricEditor?.stopDragging();pageEditing=!pageEditing;backgroundEditing=false;backgroundMoving=false;selected=null;
 syncPageInputs();renderSteps();draw();
 if(pageEditing)$('#background-tools').scrollIntoView({block:'nearest',behavior:'smooth'});
});
$('#apply-canvas-size').addEventListener('click',()=>{
 try{applyCanvasSize({width:Number($('#edit-page-width').value),height:Number($('#edit-page-height').value),unit:$('#edit-page-unit').value,dpi:Number($('#edit-page-dpi').value)});toast(validate(project).errors.some(e=>e.includes('超出畫布'))?'画布已调整，部分内容超出边界，请手动调整或点击自动排列':'画布已调整，商品与文字位置和大小保持不变');}catch(error){toast(error.message);}
});
$('#fit-page-background').addEventListener('click',async()=>{
 const owner=project,src=project.template==='custom'?project.background:templatePaths[project.template];
 if(!src)return toast('此版式沒有圖片底圖，請直接填寫海報寬高');
 try{const image=getImage(src);await image.decode();if(project!==owner)return;const size=sizeInfo(project);applyCanvasSize({width:size.width,height:Math.round(size.width*image.naturalHeight/image.naturalWidth),unit:'px',dpi:size.dpi});toast('黃色畫布已改為底圖比例，底圖完整貼合畫布');}catch(error){toast(error.message);}
});
let pageDrag=null;
$('#resize-page').addEventListener('pointerdown',e=>{
 if(e.button!==0||!e.isPrimary)return;e.preventDefault();finishDrag();
 pageDrag={pointerId:e.pointerId,x:e.clientX,y:e.clientY,rect:canvas.getBoundingClientRect(),size:sizeInfo(project),owner:project,zoom:Number($('#poster-zoom').value),page:null};
 e.currentTarget.setPointerCapture(e.pointerId);
});
$('#resize-page').addEventListener('pointermove',e=>{
 if(!pageDrag||e.pointerId!==pageDrag.pointerId)return;
 if(e.pointerType==='mouse'&&!(e.buttons&1)){finishPageResize();return;}
 const d=pageDrag,dx=e.clientX-d.x,dy=e.clientY-d.y;
 let sx=Math.max(.1,(d.rect.width+dx)/d.rect.width),sy=Math.max(.1,(d.rect.height+dy)/d.rect.height);
 if($('#lock-page-ratio').checked)sx=sy=Math.max(.1,1+(dx*d.rect.width+dy*d.rect.height)/(d.rect.width**2+d.rect.height**2));
 const page={width:Math.round(d.size.width*sx),height:Math.round(d.size.height*sy),unit:'px',dpi:d.size.dpi};
 try{sizeInfo({page});d.page=page;$('#resize-size').textContent=`${page.width} × ${page.height} px`;$('#resize-size').hidden=false;const outline=$('#resize-outline');outline.hidden=false;outline.style.width=`${d.rect.width*sx}px`;outline.style.height=`${d.rect.height*sy}px`;}catch(error){d.page=null;$('#resize-size').hidden=false;$('#resize-size').textContent=error.message;}
});
function finishPageResize(cancel=false){
 const d=pageDrag;pageDrag=null;if(!d)return;
 if($('#resize-page').hasPointerCapture(d.pointerId))$('#resize-page').releasePointerCapture(d.pointerId);
 $('#resize-outline').hidden=true;$('#resize-size').hidden=true;
 if(!cancel&&d.page&&project===d.owner){try{applyCanvasSize(d.page);}catch(error){toast(error.message);}}
}
$('#resize-page').addEventListener('pointerup',()=>finishPageResize());
$('#resize-page').addEventListener('pointercancel',()=>finishPageResize(true));
$('#resize-page').addEventListener('lostpointercapture',()=>finishPageResize(true));
window.addEventListener('blur',()=>finishPageResize(true));
function setPosterZoom(){
 finishDrag();const scale=Number($('#poster-zoom').value)/100;$('#poster-zoom-value').textContent=`${Math.round(scale*100)}%`;
 if(fabricEditor)fabricEditor.setDisplayScale(scale);
 else{const view=displaySize(project,scale);canvas.style.width=`${view.width}px`;canvas.style.height=`${view.height}px`;canvas.style.maxWidth='none';canvas.style.flexShrink='0';}
}
$('#show-grid').addEventListener('change',e=>{$('#poster-grid').hidden=!e.target.checked;});
$('#grid-density').addEventListener('change',e=>{$('#poster-grid').style.setProperty('--grid-count',e.target.value);});
$('#poster-zoom').addEventListener('input',setPosterZoom);
$('#poster-zoom-reset').addEventListener('click',()=>{$('#poster-zoom').value=100;setPosterZoom();});



function selectInput(label,key,value,options){return `<label>${label}<select data-prop="${key}">${options.map(([v,t])=>`<option value="${v}" ${v===value?'selected':''}>${t}</option>`).join('')}</select></label>`;}
function retailProperties(n){
 const names={image:'商品圖片',name:'商品名稱',spec:'規格',original:'原價',price:'促銷價格'};
 let html=`<label class="edit-content-picker">編輯內容<select id="retail-region">${Object.entries(names).map(([key,label])=>`<option value="${key}" ${activeRegion===key?'selected':''}>${label}</option>`).join('')}</select></label><section class="property-page" aria-label="${names[activeRegion]}參數"><h3>${names[activeRegion]}</h3>`;
 if(activeRegion==='name')html+=`<label>品牌（海報第一行；留空自動從名稱拆出）<input data-prop="brand" maxlength="60" value="${esc(n.brand||'')}" placeholder="自動：${esc(splitBrand(n).brand||'無')}"></label><label>商品名稱（可換行）<textarea data-prop="name" maxlength="100" rows="3">${esc(n.name)}</textarea></label>`+input('商品編號 / SKU','sku',n.sku,'text','maxlength="80"');
 if(activeRegion==='spec')html+=input('包裝規格（例如：85g × 5包）','spec',n.spec,'text','maxlength="100"');
 if(activeRegion==='original'){
  html+=`<div class="property-grid">${input('原價（選填）','originalPrice',n.originalPrice||'','text','inputmode="decimal"')}${n.price2?'':input('原價上限（選填）','originalPriceMax',n.originalPriceMax||'','text','inputmode="decimal"')}</div><label><input data-prop="originalStrike" type="checkbox" ${n.originalStrike?'checked':''}>原價加刪除線</label><p class="hint">單一原價只填左邊；不同款式原價有範圍時再填上限。不展示原價則留空。</p>`;
 }
 if(activeRegion==='original'&&n.price2)html+=input('第二件原價（選填）','originalPrice2',n.originalPrice2||'','text','inputmode="decimal"');
 if(activeRegion==='price'){
  html+=`<div class="property-grid">${input(n.price2?'第一件售價（HK$）':'優惠總價（HK$）','price',n.price,'text','inputmode="decimal" placeholder="例如 33" maxlength="12"')}${input('優惠件數','quantity',n.quantity,'number','min="1" max="99" step="1"')}</div>`;
  // 已有第二件售價（例如 28–30）時一律顯示，否則改不了（不限兩張圖）。
  if(n.pictures?.length===2||n.price2)html+=input(`第二件獨立售價（${esc(n.groupCodes?.[1]||'第二張商品圖')}，選填）`,'price2',n.price2||'','text','inputmode="decimal"')+'<p class="hint">留空為共用優惠；填寫後兩件各自售價，優惠件數須為 1。海報合併展示兩個價格。</p>';
  // 原價與售價一併核對：價格頁亦可直接改原價（原價頁另有刪除線及字樣設定）。
  html+=`<div class="property-grid">${input(n.price2?'第一件原價（選填）':'原價（選填，可填 28-30）','originalPrice',n.originalPrice||'','text','inputmode="decimal"')}${n.price2?input('第二件原價（選填）','originalPrice2',n.originalPrice2||'','text','inputmode="decimal"'):input('原價上限（選填）','originalPriceMax',n.originalPriceMax||'','text','inputmode="decimal"')}</div>`;
  html+=selectInput('平均每件價格取整','averageRounding',n.averageRounding||'tenth',[['integer','四捨五入到整元'],['tenth','四捨五入到一位小數'],['cent','四捨五入到兩位小數']]);
  html+=`<p id="offer-preview" class="hint">展示：${esc(n.cardStyle==='retail'?('$'+offer(n).main+(offer(n).bundle?' · '+offer(n).bundle:'')):priceLabel(n))}</p>`;
 }
 html+='<details open id="retail-regions" class="advanced-settings"><summary>位置與樣式</summary><p class="hint">可拖動藍色選框及縮放手柄。關閉自動縮字後按指定字號顯示，請加大區域避免重疊。</p><div class="property-grid">';
 const actual=region(n,activeRegion),box={x:actual.x/n.w,y:actual.y/n.h,w:actual.w/n.w,h:actual.h/n.h};
 for(const [key,label] of [['x','水平位置 %'],['y','垂直位置 %'],['w','寬度 %'],['h','高度 %']])html+=`<label>${label}<input type="number" data-region="${key}" value="${Math.round(box[key]*1000)/10}" min="${['w','h'].includes(key)?1:0}" max="100" step="0.5"></label>`;
 html+='</div><button data-action="reset-region">還原此區域</button>';
 if(activeRegion==='price'){
  html+=`<div class="property-grid">${input('字號','priceFontSize',n.priceFontSize??(n.cardStyle==='retail'?Math.round(region(n,'price').h*.65):productMetrics(n.h,n.fontSize).priceSize),'number','min="1" max="1000"')}${input('顏色','color',n.color,'color')}</div><div class="property-grid"><label>數字印刷高度（mm）<input type="number" data-price-mm value="${n.priceFontSize?Math.round(priceDigitMm(project,n.priceFontSize)*10)/10:''}" min="1" max="500" step="0.5" placeholder="例如 15"></label><button data-action="price-mm-all" type="button">套用到全部商品</button></div><p class="hint">按印出來的數字「8」高度換算字號，並關閉自動縮字。</p><label><input data-prop="priceAutoFit" type="checkbox" ${n.priceAutoFit!==false?'checked':''}>自動縮字以符合區域</label>`;
 }
 if(['name','spec','original'].includes(activeRegion)){
  const style=n.textStyles?.[activeRegion]||{};
  html+=`<div class="property-grid"><label>字號<input data-text-style="size" type="number" min="1" max="1000" value="${Math.round(requestedFontSize(n,activeRegion)*100)/100}"></label><label>顏色<input data-text-style="color" type="color" value="${esc(style.color||(n.cardStyle==='retail'?'#231f20':activeRegion==='spec'?'#737769':'#343434'))}"></label><label>行距<input data-text-style="lineHeight" type="number" min="1" max="2" step="0.05" value="${esc(style.lineHeight||1.15)}"></label><label>對齊<select data-text-style="align">${['left','center','right'].map((key,i)=>`<option value="${key}" ${(style.align||'left')===key?'selected':''}>${['左','中','右'][i]}</option>`).join('')}</select></label><label>字體<select data-text-style="font">${[['sans','黑體'],['serif','宋體'],['price','數字體'],['poster','海報（英數 Arial）']].map(([key,label])=>`<option value="${key}" ${(style.font||'sans')===key?'selected':''}>${label}</option>`).join('')}</select></label><label><input data-text-style="bold" type="checkbox" ${style.bold?'checked':''}>粗體</label></div><label><input data-text-style="autoFit" type="checkbox" ${style.autoFit!==false?'checked':''}>自動縮字以符合區域</label>`;
 }
 if(activeRegion!=='image')html+='<p id="font-status" class="hint" role="status"></p>';
 html+='</details></section><details class="advanced-settings"><summary>整組排版與角標</summary>';
 html+=selectInput('商品排版','cardStyle',n.cardStyle||'classic',[['classic','經典上下排列'],['retail','至優價 · 文案左／價格右']]);
 html+=selectInput('促銷角標','badge',n.badge||'',[['','無'],['新','新'],['熱賣','熱賣'],['精選','精選']]);
 html+=selectInput('價牌形狀','priceShape',n.priceShape||'',[['','標準（組合價有紅底總價）'],['arch','黃色圓拱平底（Hero 商品）'],['burst','黃色爆炸圓（舊款）']]);
 html+='<div class="property-buttons"><button data-edit-region="group">移動整組</button><button data-align-product-text>名稱／規格／價格對齊</button><button data-repair-product-text>重新整理文字間距</button></div></details>';return html;
}
function activateRetail(){
 project.retailTheme||='value';const theme=themeOf(project);
 project.retailRows||=[...theme.rows];project.retailRowHeights||=[...theme.heights];
 if(LEGACY_TERMS.has(String(project.retailTerms||'').trim()))project.retailTerms='';
 if(!retailPageErrors(project).length)arrangeAllProducts();
}
// 版式清單：內置版式＋市場部設定的物料模組（棟位紙、S架 header…）。
let materialModules=[];
function renderThemeOptions(){
 const modules=materialModules.filter(m=>m.kind!=='template');if(project.retailModule&&!modules.some(m=>m.id===project.retailModule.id))modules.push(project.retailModule);
 $('#retail-theme').innerHTML=Object.entries(RETAIL_THEMES).map(([key,t])=>`<option value="${key}">${esc(t.label)}</option>`).join('')
  +(modules.length?`<optgroup label="物料模組">${modules.map(m=>`<option value="module:${esc(m.id)}">${esc(m.name)}（${m.width_mm||m.widthMm} × ${m.height_mm||m.heightMm} mm）</option>`).join('')}</optgroup>`:'');
 $('#retail-theme').value=project.retailTheme||'value';
}
async function loadMaterialModules(){try{materialModules=(await workflowFetch('/api/materials')).modules||[];}catch{materialModules=[];}renderThemeOptions();}
renderThemeOptions();loadMaterialModules();
function syncRetailControls(){
 const theme=themeOf(project);
 $('#retail-settings').hidden=project.template!=='retail';renderThemeOptions();
 const spec=STANDARD_SPECS[project.retailTheme||'value'];$('#standard-spec').checked=project.standardSpec!==false;$('#standard-spec').disabled=!spec;
 $('#standard-spec-hint').textContent=spec?`${spec.label}：商品文字、價格字號按設計稿；紙張 ${spec.page.width} × ${spec.page.height} mm。A4 請用「下載 A4 列印 PDF」由 A3 縮印。`:'此版式未有設計師標準規格。';
 $('#retail-rows').value=(project.retailRows||theme.rows).join(',');$('#retail-heights').value=(project.retailRowHeights||theme.heights).join(',');
 const custom=String(project.retailTerms||'').trim();$('#retail-terms').value=LEGACY_TERMS.has(custom)?'':custom;$('#retail-terms').placeholder=`留空即自動產生：${autoTerms(project)}`;
 $('#poster-region').innerHTML=`<option value="">按門店自動（目前：${esc(REGIONS[regionOf({...project,retailRegion:''})].label)}）</option>`+Object.entries(REGIONS).map(([key,r])=>`<option value="${key}">${esc(r.label)}</option>`).join('');$('#poster-region').value=project.retailRegion||'';$('#retail-header-reset').disabled=!project.retailHeaderCustom;
}
// 換版式：頂部橫幅、底色、每行商品數、行高及自動條款一起切換；超出新版式格數時不切換。
$('#retail-theme').addEventListener('change',async e=>{
 const error=await applyRetailTheme(e.target.value);if(error){e.target.value=project.retailTheme||'value';toast(error);}
});
const THEME_PAGES={A3:{width:297,height:420,unit:'mm',dpi:300},A2:{width:438,height:617,unit:'mm',dpi:300}};
// 切換恒常版式（亦用於由 A2 選出的 A3：開啟時按 pendingTheme 套用）。返回錯誤訊息，成功時為空。
async function applyRetailTheme(name){
 // 物料模組：按模組的尺寸（毫米）、頂部橫幅／海報框、底色及每行格數套用。
 // 只套用最後一次選擇：讀取模組期間再改選其他版式（或切換項目）時，較早的回應不再套用。
 const seq=themeSeq.start(),owner=project;
 let module=null;
 if(String(name).startsWith('module:')){
  try{const m=await workflowFetch(`/api/materials/${encodeURIComponent(name.slice(7))}`);
   if(!seq()||project!==owner)return '';
   module={id:m.id,name:m.name,rows:m.rows,heights:m.heights,bg:m.bg,panel:m.panel||null,cards:!!m.cards,widthMm:m.width_mm,heightMm:m.height_mm,dpi:m.dpi,header:m.header||null};}
  catch(error){return !seq()||project!==owner?'':`物料模組載入失敗：${error.message}`;}
 }
 const theme=module?moduleTheme(module):RETAIL_THEMES[name];if(!theme)return '未知版式';
 const proposed={...project,template:'retail',retailTheme:name,retailModule:module||undefined,retailRows:[...theme.rows],retailRowHeights:[...theme.heights]};
 const errors=retailPageErrors(proposed);if(errors.length)return `${errors[0]}：此版式最多 ${theme.rows.reduce((a,b)=>a+b,0)} 件`;
 Object.assign(project,{template:'retail',retailTheme:name,retailRows:[...theme.rows],retailRowHeights:[...theme.heights]});
 if(project.retailHeaderFromModule){delete project.retailHeader;delete project.retailHeaderCustom;delete project.retailHeaderFromModule;}
 if(module){const {header,widthMm,heightMm,dpi,...kept}=module;project.retailModule=kept;
  if(header){project.retailHeader=header;project.retailHeaderCustom=true;project.retailHeaderFromModule=true;}
  resizeProject(project,{width:widthMm,height:heightMm,unit:'mm',dpi});delete project.backgroundPlacement;syncPageInputs();}
 else delete project.retailModule;
 for(const n of project.nodes)if(n.type==='product')delete n.priceShape;  // 按新版式重設 Hero 價牌
 // 有設計師標準規格的版式（A3 10 件、A2 18 件）改用標準紙張；其他內置版式（A3 會員、急凍、美酒）按版式的紙張。商品隨後重新排列並套用標準字號。
 const spec=standardSpec(project),page=project.page,target=spec?.page||(!module&&THEME_PAGES[theme.paper]);
 if(target&&!(page&&page.unit===target.unit&&page.width===target.width&&page.height===target.height)){resizeProject(project,target);delete project.backgroundPlacement;syncPageInputs();}
 arrangeAllProducts();edited(`切換版式：${theme.label}`);syncRetailControls();renderProperties();
 return '';
}
$('#poster-region').addEventListener('change',e=>{if(e.target.value)project.retailRegion=e.target.value;else delete project.retailRegion;edited(`地區：${REGIONS[regionOf(project)].label}`);syncRetailControls();});
// 頂部設計：只套用最後一次操作（上傳或還原），而且仍是同一項目；讀圖期間再選圖、按還原或切換項目時，較早的讀圖結果不套用。
const headerSeq=latestOnly();
$('#retail-header-upload').addEventListener('change',async e=>{
 const file=e.target.files[0];e.target.value='';if(!file)return;
 const seq=headerSeq.start(),owner=project;
 try{
  if(file.size>12*1024*1024)throw new Error('圖片不可超過 12 MB');
  const header=await readImage(file);
  if(!seq()||project!==owner)return;
  project.retailHeader=header;project.retailHeaderCustom=true;edited('上傳頂部設計');syncRetailControls();toast('已套用新的頂部設計，請確認比例（約 4.7:1）');
 }
 catch(error){if(seq()&&project===owner)toast(error.message);}
});
$('#retail-header-reset').addEventListener('click',()=>{headerSeq.cancel();delete project.retailHeader;delete project.retailHeaderCustom;edited('還原版式橫幅');syncRetailControls();});
$('#standard-spec').addEventListener('change',e=>{
 if(e.target.checked)delete project.standardSpec;else project.standardSpec=false;
 if(!e.target.checked)for(const n of project.nodes)if(n.type==='product'){delete n.textScaleX;delete n.priceStandard;}
 arrangeAllProducts();edited(e.target.checked?'套用設計師標準規格':'取消設計師標準規格');renderProperties();
});
$('#apply-retail-layout').addEventListener('click',()=>{
 const rows=$('#retail-rows').value.split(/[,，+＋]/).map(Number),heights=$('#retail-heights').value.split(/[,，+＋]/).map(Number);
 const proposed={...project,retailRows:rows,retailRowHeights:heights},errors=retailPageErrors(proposed);if(errors.length)return toast(errors[0]);
 project.retailRows=rows;project.retailRowHeights=heights;arrangeAllProducts();edited('修改分行布局');renderProperties();
});
$('#retail-terms').addEventListener('input',e=>{project.retailTerms=e.target.value;edited('條款修改');});
$('#properties').addEventListener('change',e=>{if(e.target.id==='retail-region'){activeRegion=e.target.value;editingRegion=true;renderProperties();draw();$('#retail-regions')?.setAttribute('open','');}if(e.target.dataset.prop==='cardStyle'){renderProperties();}});
$('#properties').addEventListener('input',e=>{
 const n=project.nodes.find(n=>n.id===selected);if(!n)return;
 if(e.target.dataset.region){const key=e.target.dataset.region,value=Number(e.target.value)/100;if(!Number.isFinite(value)||e.target.value==='')return;const box={...(n.regions?.[activeRegion]||defaultRegions(n)[activeRegion])};box[key]=Math.max(['w','h'].includes(key)?.01:0,Math.min(1,value));if(key==='x')box.x=Math.min(box.x,1-box.w);if(key==='y')box.y=Math.min(box.y,1-box.h);if(key==='w')box.w=Math.min(box.w,1-box.x);if(key==='h')box.h=Math.min(box.h,1-box.y);n.regions||={};n.regions[activeRegion]=box;e.target.value=Math.round(box[key]*1000)/10;edited('商品內部區域修改');}
 if(e.target.dataset.textStyle){const previous=structuredClone(n);const key=e.target.dataset.textStyle;let value=e.target.type==='checkbox'?e.target.checked:e.target.value;if(['size','lineHeight'].includes(key)){if(value==='')return;value=Number(value);if(!Number.isFinite(value))return;value=Math.max(1,Math.min(key==='size'?1000:2,value));}n.textStyles||={};n.textStyles[activeRegion]||={};n.textStyles[activeRegion][key]=value;if(key==='size')setFontSize(n,activeRegion,value);if(['size','font','bold','lineHeight'].includes(key)){try{applyProductLayout(n,canvasMeasure(ctx));}catch(error){Object.keys(n).forEach(k=>delete n[k]);Object.assign(n,previous);renderProperties();toast(error.message);return;}}edited('商品文字樣式修改');syncFontStatus(n);}
});
// 價格數字高度（mm）→ 字號：可套用到目前商品或全部商品；版面放不下時還原並提示。
function applyPriceDigitMm(nodes,mm){
  const size=Math.round(priceSizeForDigitMm(project,mm)*10)/10,failed=[];
  for(const n of nodes){const previous=structuredClone(n);setFontSize(n,'price',size);try{applyProductLayout(n,canvasMeasure(ctx));}catch{Object.keys(n).forEach(k=>delete n[k]);Object.assign(n,previous);failed.push(n.name||'商品');}}
  if(nodes.length>failed.length)edited('價格數字高度修改');renderProperties();
  if(failed.length)toast(`${failed.length} 件商品放不下 ${mm} mm 的價格，請加大商品組：${failed.slice(0,3).join('、')}`);
  else toast(`價格數字高度已設為 ${mm} mm（字號 ${size}）`);
}
$('#properties').addEventListener('change',e=>{
  if(!('priceMm' in e.target.dataset))return;
  const mm=Number(e.target.value),n=project.nodes.find(n=>n.id===selected);if(!n||!(mm>=1&&mm<=500))return;
  applyPriceDigitMm([n],mm);
});
$('#properties').addEventListener('click',e=>{
  if(e.target.dataset.action!=='price-mm-all')return;
  const mm=Number($('#properties [data-price-mm]')?.value);if(!(mm>=1&&mm<=500))return toast('請先填寫數字印刷高度（mm）');
  applyPriceDigitMm(project.nodes.filter(n=>n.type==='product'&&!n.imageOnly&&!n.locked),mm);
});
$('#properties').addEventListener('click',e=>{if(e.target.dataset.action==='reset-region'){const n=project.nodes.find(n=>n.id===selected);if(n?.regions)delete n.regions[activeRegion];edited('還原商品區域');renderProperties();}});
function travelHistory(direction){finishDrag();fabricEditor?.stopDragging();const restored=editHistory.travel(direction,project);if(!restored)return;const revision=project.revision;Object.assign(project,restored);for(const key of Object.keys(project))if(!(key in restored))delete project[key];project.revision=revision;historyTravel=true;selected=null;selectedPicture=null;edited(direction==='undo'?'撤銷編輯':'重做編輯');historyTravel=false;refresh();historyButtons();}
$('#undo-edit').addEventListener('click',()=>travelHistory('undo'));$('#redo-edit').addEventListener('click',()=>travelHistory('redo'));
window.addEventListener('keydown',e=>{if(e.target.closest('input,textarea,select,[contenteditable],dialog')||document.querySelector('dialog[open]'))return;if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='z'){e.preventDefault();travelHistory(e.shiftKey?'redo':'undo');}});
$('#align-selection').addEventListener('click',()=>{const ids=fabricEditor?.selectedIds()||[];if(ids.length<2)return toast('請框選或 Shift 選取至少兩個元素');alignNodes(project.nodes.filter(n=>ids.includes(n.id)),$('#align-action').value);edited('對齊所選元素');renderProperties();});
$('#download-pdf').addEventListener('click',async()=>{
 if(!downloadReady())return toast(taskMode()&&!canDownloadDraft()?'最終批核後才可下載印刷':'請先生成目前版本的海報預覽');
 const poster=generatedPoster;$('#download-pdf').disabled=true;
 try{const pdf=await posterPdf(poster.blob,poster.snapshot,0);download(pdf,poster.name.replace(/\.png$/,'.pdf'));}catch(error){toast(error.message);}finally{renderSteps();}
});
$('#download-pdf-a4').addEventListener('click',async()=>{
 if(!downloadReady())return toast(taskMode()&&!canDownloadDraft()?'最終批核後才可下載印刷':'請先生成目前版本的海報預覽');
 const poster=generatedPoster;$('#download-pdf-a4').disabled=true;
 try{const pdf=await posterPdf(poster.blob,poster.snapshot,0,PAPERS.a4);download(pdf,poster.name.replace(/\.png$/,'_A4.pdf'));}catch(error){toast(error.message);}finally{renderSteps();}
});
$('#load-retail-demo').addEventListener('click',async()=>{
 const owner=project,revision=project.revision;$('#load-retail-demo').disabled=true;
 try{
  const response=await fetch('assets/retail/demo.json');if(!response.ok)throw new Error('樣稿索引載入失敗');const demo=await response.json(),assets=[];
  for(const asset of demo.products){const response=await fetch(asset.path);if(!response.ok)throw new Error('樣稿圖片載入失敗');const blob=await response.blob(),imageUrl=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(blob);});assets.push({...asset,imageUrl});}
  if(project!==owner||project.revision!==revision)throw new Error('載入期間專案已變更，請重新載入示例');
  const missing=assets.filter(a=>!project.products.some(p=>p.id===a.id));if(project.products.length+missing.length>100)throw new Error('素材數量超過 100 張上限');
  project.products.push(...missing);project.template='retail';project.retailRows=[3,3,4];project.retailRowHeights=[1,1,.85];
  project.nodes=demo.goods.map((g,i)=>{const asset=project.products.find(p=>p.id===g.productIds[0]),n={...productNode(asset,i),...g};delete n.productIds;n.pictures=g.productIds.map(id=>({id:uid(),productId:id,x:0,y:0,w:1,h:1}));layoutPictures(n,g.productIds.length===2?'overlap':'side');return n;});
  project.campaign={name:'至優價 · 樣稿示例（請修改）',start:'',end:'',stores:''};project.retailTerms='排版示例，非本次活動價格。請核對並修改商品、價格及活動條款。';
  arrange(project);selected=null;edited('載入樣稿示例');refresh();toast('樣稿商品已載入，請填寫本次活動日期及門店；可撤銷本次操作');
 }catch(error){toast(error.message);}finally{$('#load-retail-demo').disabled=false;}
});

function selectRegion(id,key){$('#delete-selected').disabled=false;selected=id;selectedPicture=null;pictureSelectionExplicit=false;activeRegion=key;editingRegion=true;renderProperties();draw();}
$('#properties').addEventListener('click',e=>{const button=e.target.closest('[data-edit-region]');if(!button)return;if(button.dataset.editRegion==='group'){editingRegion=false;draw();}else selectRegion(selected,button.dataset.editRegion);});

// 核對頁「更換圖片」：新圖沒有貨號或貨號相同＝只換圖，付印貨號不變；貨號不同時問清楚是否換成另一件商品
// （是：貨號一併更新，單圖卡片的名稱及規格改為新商品，價格須核對；否：只換圖，保留原貨號）。
function replaceSelectedPicture(node,pic,newId){
  const assets=project.products,next=assets.find(a=>a.id===newId),before=pictureCode(node,pic,assets.find(a=>a.id===pic.productId));
  const sku=String(next?.sku||'').trim();
  if(!sku||sku===before){replacePictureAsset(node,pic.productId,newId,pic.id,{assets});return;}
  const another=window.confirm(`新圖片的貨號 ${sku} 與原商品${before?` ${before} `:''}不同。\n\n按「確定」：換成另一件商品，付印貨號改為 ${sku}${(node.pictures||[]).length<=1?'，名稱及規格改為新商品':''}（請核對價格）。\n按「取消」：只換圖片，保留原貨號。`);
  if(!another){replacePictureAsset(node,pic.productId,newId,pic.id,{assets});return;}
  replacePictureAsset(node,pic.productId,newId,pic.id,{newCode:sku});
  if((node.pictures||[]).length<=1&&next){if(next.name)node.name=next.name;node.spec=next.spec||'';}
  toast('已換成另一件商品：請核對名稱、規格及價格');
}
async function saveAndOpenNewProject(next,owner,revision,onProgress=()=>{},source=null){
 let active=true;
 const report=message=>{if(active)onProgress(message);};
 try{
  // 待執行的本機保存不可取消：立即保存目前內容（包括剛做的修改），再等待完成。
  flushLocalSave(owner);   // 與自動保存相同：本機失敗只提示，接着仍存到伺服器
  clearTimeout(archiveTimer);
  report('正在等待本機草稿保存…');await waitForArchive(pendingSave,{timeoutMs:30000});
  report('正在等待背景存檔完成…');
  await waitForArchive(archiveQueue.catch(()=>{}),{timeoutMs:120000,onTick:seconds=>report(`等待背景存檔（${seconds} 秒）：${$('#archive-status').textContent}`)});
  if(lastArchived?.owner!==owner||lastArchived.revision!==revision){
   try{
    report('正在核對需同步的圖片…');
    let phase='正在核對需同步的圖片';
    const receipt=await waitForArchive(archiveVersion(owner,{onProgress(progress){
     phase=progress.phase==='upload'?`正在上傳圖片 ${progress.done}/${progress.total}`:progress.phase==='save'?'正在保存活動資料':'正在核對需同步的圖片';report(phase+'…');
    }}),{onTick:seconds=>report(`${phase}（${seconds} 秒）…`)});
    if(archiveRejected(receipt))throw new Error(STALE_MESSAGE);   // 沒有保存：不可當作已保存而切換
    lastArchived={owner,revision,receipt};
   }catch(error){if(!mayLeaveAfterSaveError(error))throw error;}
  }
  report('舊項目已保存，正在建立新項目…');
  if(project!==owner||project.revision!==revision)throw new Error('保存期間目前項目已變更，請重新新建');
  // 同一任務換商品只保存到伺服器，保留自由編輯的本機草稿。
  if(next.archiveCampaignId&&next.archiveCampaignId===owner.archiveCampaignId){
   verifySheetStamp(source);
   if(!taskMode()||taskLocked()||lockedByOther()||activeRemoteChange())throw new Error('任務已鎖定或更新，請重新開啟再生成');
   openNewProjectInEditor(next);return;
  }
  // 新項目排在本機保存佇列之後寫入（本機只有一個草稿位置），寫入後再核對一次：
  // 寫入期間舊項目又有修改時不切換，把舊項目寫回本機草稿；其自動保存及伺服器存檔照常進行，修改不會遺失。
  const write=pendingSave.catch(()=>{}).then(()=>saveProject(next));pendingSave=write;await write;
  if(project!==owner||project.revision!==revision){
   const back=copyProject(owner);pendingSave=pendingSave.catch(()=>{}).then(()=>saveProject(back));
   await pendingSave.catch(()=>{});
   throw new Error('建立新項目期間目前項目有新的修改，已保留並繼續保存；請再新建一次');
  }
  openNewProjectInEditor(next);
 }finally{active=false;}
}
function openNewProjectInEditor(next){
  if(project.archiveCampaignId!==next.archiveCampaignId&&editLocks.current())releaseEditLock();
  clearTimeout(saveTimer);clearTimeout(archiveTimer);++saveSequence;
  invalidatePreview();project=next;selected=null;selectedPicture=null;pictureSelectionExplicit=false;editingRegion=false;focusField=null;
  campaignImport=null;$('#campaign-dialog')?.close();cutoutDraft=null;pageEditing=false;dirty=false;images.clear();
  $('#page-preset').value=next.page?'custom':'legacy';$('#poster-zoom').value='100';$('#poster-zoom-value').textContent='100%';
  fabricEditor?.setDisplayScale(1);$('#save-status').textContent=taskMode()?'任務內容只存伺服器':'✓ 新項目已儲存至此瀏覽器';
  refresh();if(project.step===2)tab('products');scheduleArchive();
  if(!document.querySelector('dialog[open]')){
    const target=project.step===2?$('.canvas-stage'):$('#campaign-name');
    target?.scrollIntoView({block:'center'});if(project.step!==2)target?.focus({preventScroll:true});
  }
}

let creatingProject=false;
function availableBackgrounds(){
 const assets=[...(project.backgrounds||[])];
 if(project.template==='custom'&&project.background&&!assets.some(a=>a.imageUrl===project.background))assets.push({id:'current-background',name:'目前上傳的底圖',imageUrl:project.background});
 return backgroundChoices(assets);
}
function openNewProject(){
 if(creatingProject)return;
 const select=$('#new-project-template');select.querySelectorAll('optgroup').forEach(group=>group.remove());
 const assets=availableBackgrounds();
 if(assets.length){const group=document.createElement('optgroup');group.label='已上傳的底圖／PDF 頁面';for(const a of assets)group.append(new Option(a.label||a.name,`background:${a.id}`));select.append(group);}
 const current=assets.find(a=>a.imageUrl===project.background);
 select.value=project.template==='custom'&&current?`background:${current.id}`:['clean','retail','membership','promotion'].includes(project.template)?project.template:'clean';
 $('#new-project-name').value='';$('#new-project-status').textContent='';$('#new-project-dialog').showModal();$('#new-project-name').focus();
}
$('#new-project').addEventListener('click',openNewProject);
$('#new-project-setup').addEventListener('click',openNewProject);
$('#close-new-project').addEventListener('click',()=>{if(!creatingProject)$('#new-project-dialog').close();});
$('#new-project-dialog').addEventListener('cancel',e=>{if(creatingProject)e.preventDefault();});
$('#new-project-form').addEventListener('submit',async e=>{
 e.preventDefault();if(creatingProject)return;
 finishDrag();fabricEditor?.stopDragging();
 const owner=project,revision=project.revision;
 const choice=$('#new-project-template').value,options={name:$('#new-project-name').value,keepAssets:$('#new-project-keep-assets').checked};
 const background=choice.startsWith('background:')?availableBackgrounds().find(a=>a.id===choice.slice(11)):null;
 creatingProject=true;$('#create-new-project').disabled=true;$('#close-new-project').disabled=true;
 $('#new-project-status').textContent='正在保存目前項目…';
 try{
  let next;
  if(choice.startsWith('background:')){
   if(!background)throw new Error('找不到所選底圖，請重新選擇');
   const image=new Image();image.src=background.imageUrl;await image.decode();
   next=newProjectFromPoster(owner,background,{width:image.naturalWidth,height:image.naturalHeight},options);sizeInfo(next);
  }else next=newProject(owner,{...options,template:choice});
  await saveAndOpenNewProject(next,owner,revision,message=>{$('#new-project-status').textContent=message;});
  $('#new-project-dialog').close();$('.step-guide').scrollIntoView({block:'start'});
  toast('已建立空白項目，舊項目可從「活動存檔」開啟');
 }catch(error){$('#new-project-status').textContent=`尚未新建，原項目保留：${error.message}`;}
 finally{creatingProject=false;$('#create-new-project').disabled=false;$('#close-new-project').disabled=false;}
});

let deletingCampaign=false;
$('#archive-delete-version').addEventListener('click',()=>{if(viewedArchive&&!deletingCampaign&&!restoringArchive)$('#archive-delete').click();});
$('#archive-delete').addEventListener('click',async()=>{
 if(!viewedArchive||deletingCampaign||restoringArchive)return;
 const id=viewedArchive.version.campaign_id,name=viewedArchive.project.campaign.name;
 if(!confirm(`刪除活動「${name}」？\n此活動的全部草稿、歷史版本及已確認海報將從存檔中刪除，無法復原。其他活動及本機素材庫不受影響。\n如需保留，請先取消並下載備份。`))return;
 deletingCampaign=true;$('#archive-delete').disabled=true;$('#archive-restore').disabled=true;
 const active=project.archiveCampaignId===id;
 try{
  if(active){clearTimeout(saveTimer);clearTimeout(archiveTimer);await pendingSave;await waitForArchive(archiveQueue.catch(()=>{}));}
  const result=await deleteCampaign(id);
  ++archiveViewTicket;viewedArchive=null;$('#archive-detail').hidden=true;$('#archive-poster').removeAttribute('src');
  if(project.archiveCampaignId===id){
   clearTimeout(saveTimer);clearTimeout(archiveTimer);++saveSequence;
   finishDrag();fabricEditor?.stopDragging();invalidatePreview();project=newProject(project,{keepAssets:true});
   selected=null;selectedPicture=null;editingRegion=false;pictureSelectionExplicit=false;focusField=null;campaignImport=null;$('#campaign-dialog')?.close();cutoutDraft=null;pageEditing=false;images.clear();
   refresh();queueSave();
  }
  await renderArchiveList(true);toast(`已刪除活動，共 ${result.deleted_versions} 個版本`);
 }catch(error){toast(`刪除未完成：${error.message}`);if(active)queueSave();}
 finally{deletingCampaign=false;$('#archive-delete').disabled=false;$('#archive-restore').disabled=false;}
});

$('#repair-image-text').addEventListener('click',()=>{
 finishDrag();fabricEditor?.stopDragging();let count=0,failed=0;
 for(const node of project.nodes.filter(n=>n.type==='product'&&!n.locked)){
  const candidate=structuredClone(node);
  try{if(separateImageFromText(candidate,canvasMeasure(ctx))){Object.assign(node,candidate);count++;}}catch{failed++;}
 }
 if(count){edited('整理圖片與文字間距');renderProperties();}
 toast(`已整理 ${count} 組圖片與文字間距`+(failed?`；${failed} 組空間不足，請增大商品組或減小字號`:''));
});
$('#properties').addEventListener('click',e=>{
 if(!e.target.closest('[data-align-product-text]'))return;
 const n=project.nodes.find(n=>n.id===selected);if(n?.type!=='product')return;
 try{applyProductLayout(n,canvasMeasure(ctx),'retail');edited('名稱、規格與價格分欄對齊');renderProperties();}catch(error){toast(error.message);}
});

$('#properties').addEventListener('click',e=>{const button=e.target.closest('[data-delete-node]');if(button)deleteNodes([button.dataset.deleteNode]);});

$('#product-list').addEventListener('click',e=>{
 const button=e.target.closest('[data-delete-asset]');if(!button)return;
 const id=button.dataset.deleteAsset,asset=project.products.find(p=>p.id===id);if(!asset)return;
 const message=`從左側上傳圖片中移除「${asset.name}」？海報內已使用的圖片、位置及價格會保留。`;
 if(!confirm(message))return;
 finishDrag();fabricEditor?.stopDragging();deleteLibraryAsset(project,id);
 $('#lookup-results').innerHTML='';
 edited('移除上傳圖片列表條目');renderLibrary();
 toast('已從上傳圖片列表移除，海報內容保持不變');
});

function syncFontStatus(n){
 const label=$('#font-status');if(!label)return;
 if(n.type!=='product'){
  const check=$('#properties [data-prop="autoFit"]');if(check)check.checked=n.autoFit!==false;
  label.textContent=n.autoFit===false?`固定字號 ${n.fontSize}；超出時請擴大區域。`:`設定字號 ${n.fontSize}，開啟自動縮字。`;return;
 }
 if(activeRegion==='image')return;
 const automatic=activeRegion==='price'?n.priceAutoFit!==false:n.textStyles?.[activeRegion]?.autoFit!==false;
 const checkbox=activeRegion==='price'?$('#properties [data-prop="priceAutoFit"]'):$('#properties [data-text-style="autoFit"]');if(checkbox)checkbox.checked=automatic;
 const rows=retailText(n,canvasMeasure(ctx)).filter(p=>p.type==='text'&&p.part===activeRegion&&(activeRegion!=='price'||p.primary));
 const actual=rows[0]?.size,requested=requestedFontSize(n,activeRegion)??region(n,'price').h*.65;
 const format=value=>Math.round(value*10)/10;
 label.textContent=automatic?`設定 ${format(requested)}；排版字號 ${format(actual??requested)}（自動縮字）。手動改字號會關閉自動縮字。`:`固定字號 ${format(requested)}，不自動縮小；超出時請擴大區域。`;
}

$('#properties').addEventListener('click',e=>{
 if(!e.target.closest('[data-repair-product-text]'))return;
 const n=project.nodes.find(n=>n.id===selected);if(n?.type!=='product')return;
 try{applyProductLayout(n,canvasMeasure(ctx));edited('重新整理商品文字間距');renderProperties();}catch(error){toast(error.message);}
});

// 全自動換商品：舊海報 PDF＋活動表 → 新項目。
// 預覽、套版底圖及 AI 校對共用相同的圖片載入及輸出流程。
async function renderPosterBlob(snapshot=copyProject(project),factor=1){
  const required=new Set();
  for(const node of snapshot.nodes){
    if(node.type==='product'){
      for(const pic of pictures(node))required.add(snapshot.products.find(p=>p.id===pic.productId)?.imageUrl);
      if(node.origin&&!node.imageOnly)required.add(flagSrc(node.origin));
    }else if(node.type==='imageIcon')required.add(snapshot.icons?.find(a=>a.id===node.iconId)?.imageUrl);
  }
  const bg=snapshot.template==='custom'?snapshot.background:templatePaths[snapshot.template];
  if(bg)required.add(bg);
  else for(const item of cleanTemplateElements(snapshot))if(item.type==='image')required.add(item.src);
  if([...required].some(src=>!src))throw new Error('海報缺少圖片素材，請重新選擇圖片');
  const pending=[...required];
  await Promise.all(Array.from({length:Math.min(3,pending.length)},async()=>{
    while(pending.length)await getImage(pending.shift()).decode();
  }));
  await loadPosterFonts();await document.fonts.ready;
  // Fabric 自行建立輸出畫布，避免在大幅面印刷時額外分配一張同尺寸畫布。
  if(fabricEditor)return fabricEditor.renderBlob(snapshot,factor);
  const output=document.createElement('canvas'),dimensions=exportInfo(snapshot,factor);
  output.width=dimensions.width;output.height=dimensions.height;
  const context=output.getContext('2d');context.scale(dimensions.scale,dimensions.scale);draw(context,true,snapshot);
  const blob=await new Promise(resolve=>output.toBlob(resolve,'image/png'));
  if(!blob)throw new Error('圖片匯出失敗');
  return blob;
}
// 已保存的底圖：上傳過原始 PDF 的用 PDF（可偵測舊商品格），其餘用圖片（空白底圖）。
const savedPosters={
  async list(){
    await loadMaterialModules();
    const pdfs=new Set(await posterPdfIds().catch(()=>[]));
    const uploaded=(project.backgrounds||[]).map(b=>({id:b.id,name:b.name,pdf:pdfs.has(b.id),current:project.template==='custom'&&b.id===project.backgroundId}));
    // 內建模板也可當空白底圖：會員八格、感謝祭為圖片；至優價、清爽版由程式繪製後使用。
    const templates=backgrounds.map(b=>({id:`template:${b.id}`,name:`模板・${b.name}`,pdf:false,current:project.template===b.id}));
    // 市場部上傳的底圖（舊海報或空白底）。
    const materials=materialModules.filter(m=>m.kind==='template').map(m=>({id:`material:${m.id}`,name:`上傳底圖・${m.name}`,pdf:m.file_type==='application/pdf',current:false}));
    return [...materials,...uploaded,...templates];
  },
  async get(id){
    if(id.startsWith('material:')){
      const m=materialModules.find(x=>`material:${x.id}`===id);if(!m)throw new Error('找不到此底圖');
      const response=await fetch(`/api/materials/${encodeURIComponent(m.id)}/file`);if(!response.ok)throw new Error(`底圖檔案讀取失敗（${response.status}）`);
      const blob=await response.blob(),pdf=m.file_type==='application/pdf';
      return {kind:pdf?'pdf':'image',file:new File([blob],m.file_name||`${m.name}${pdf?'.pdf':'.png'}`,{type:m.file_type}),page:m.page||1,name:m.name};
    }
    if(id.startsWith('template:')){
      const template=backgrounds.find(b=>`template:${b.id}`===id);if(!template)throw new Error('找不到這個模板');
      const response=template.path?await fetch(template.path):null;
      if(response&&!response.ok)throw new Error(`模板圖片讀取失敗（${response.status}）`);
      const blob=response?await response.blob():await renderPosterBlob(newProject(project,{template:template.id,keepAssets:false}));
      if(!blob)throw new Error('模板圖片產生失敗');
      return {kind:'image',file:new File([blob],`${template.name}.png`,{type:blob.type||'image/png'}),name:template.name};
    }
    const background=(project.backgrounds||[]).find(b=>b.id===id);if(!background)throw new Error('找不到這張底圖');
    const pdf=await loadPosterPdf(id).catch(()=>null);
    if(pdf)return {kind:'pdf',file:new File([pdf.blob],pdf.name,{type:'application/pdf'}),page:pdf.page,name:pdf.name};
    const blob=await (await fetch(background.imageUrl)).blob();
    return {kind:'image',file:new File([blob],background.name,{type:blob.type||'image/png'}),name:background.name};
  }
};
// 自動抠圖（全自動換商品用）：逐件提交抠圖任務，完成後直接換入商品組件，不逐件確認。
// 已是透明底的圖片略過；同一原圖抠過的結果直接沿用。結果標記為「自動抠圖待確認」，可在素材庫檢查。
const transparentAssets=new Set();  // 已確認原本就是透明底的素材（本次瀏覽期間）
async function hasTransparency(imageUrl){
  try{const image=getImage(imageUrl);await image.decode();const c=document.createElement('canvas');c.width=c.height=64;const g=c.getContext('2d',{willReadFrequently:true});g.drawImage(image,0,0,64,64);
    const data=g.getImageData(0,0,64,64).data;for(let i=3;i<data.length;i+=4)if(data[i]<240)return true;}catch{}
  return false;
}
async function autoCutout(items,onProgress=()=>{}){
  const owner=project,failed=[],retry=[];let done=0,skipped=0;
  for(const [index,{assetId,nodeId}] of items.entries()){
    if(project!==owner)throw new Error('目前項目已切換，自動抠圖已停止');
    const node=project.nodes.find(n=>n.id===nodeId&&n.type==='product'),asset=project.products.find(p=>p.id===assetId);
    if(!node||!asset)continue;
    const label=String(node.name).split('\n').join(' ');
    onProgress(`正在自動抠圖 ${index+1}／${items.length}：${label}`);
    try{
      let result=asset.source==='cutout'?asset:project.products.find(p=>p.source==='cutout'&&p.originalAssetId===asset.id);
      if(!result&&await hasTransparency(asset.imageUrl)){transparentAssets.add(asset.id);skipped++;continue;}
      if(!result){
        const body=await cutoutSource(asset.imageUrl);
        let job=await (await cutoutResponse('/api/cutout-jobs',{method:'POST',headers:{'Content-Type':body.type},body})).json();
        const jobId=job.id;
        while(job.state!=='succeeded'){
          if(job.state==='failed')throw new Error(job.error||'抠圖失敗');
          await new Promise(resolve=>setTimeout(resolve,2000));
          if(project!==owner)throw new Error('目前項目已切換，自動抠圖已停止');
          job=await (await cutoutResponse(`/api/cutout-jobs/${encodeURIComponent(jobId)}`)).json();
        }
        const blob=await (await cutoutResponse(`/api/cutout-jobs/${encodeURIComponent(jobId)}/result`)).blob();
        const imageUrl=await readImage(new File([blob],'cutout.png',{type:'image/png'}));
        if(project!==owner)throw new Error('目前項目已切換，自動抠圖已停止');
        if(project.products.length>=100)throw new Error('素材庫已滿 100 張，請先整理素材');
        result={...copyProject(asset),id:uid(),imageUrl,originalAssetId:asset.id,source:'cutout',cutoutReviewed:false,cutoutJobId:jobId,assetVersion:1,
          angle:`${asset.angle||'商品圖'} · 自動抠圖待確認`,filename:`${(asset.filename||asset.name).replace(/\.[^.]+$/,'')}-cutout.png`};
        delete result.imageBounds;delete result.imageWidth;delete result.imageHeight;  // 原相片的尺寸不適用於抠圖結果
        project.products.push(result);
      }
      ensurePictures(node);replacePictureAsset(node,asset.id,result.id,null,{assets:project.products});
      await refitGroup(node);
      done++;
    }catch(error){failed.push(`${label}：${error.message}`);retry.push({assetId,nodeId});}
  }
  if(done)edited('自動抠圖並換入透明底商品圖');
  queueSave();await renderLibrary();renderBatchCutout();
  return {done,skipped,failed,retry};
}
// 「一鍵抠圖」：畫布上商品組件中尚未抠圖的圖片（已透明底的在執行時略過）。
function cutoutCandidates(){
  const seen=new Set();
  return project.nodes.filter(n=>n.type==='product').flatMap(n=>pictures(n).flatMap(pic=>{
    const asset=project.products.find(p=>p.id===pic.productId);
    if(!asset||asset.source==='cutout'||transparentAssets.has(asset.id)||seen.has(`${n.id}:${asset.id}`))return [];
    seen.add(`${n.id}:${asset.id}`);return [{assetId:asset.id,nodeId:n.id}];
  }));
}
let batchCutoutRunning=false;
function renderBatchCutout(){
  const button=$('#batch-cutout');if(!button)return;
  const count=cutoutCandidates().length;
  button.hidden=!count&&!batchCutoutRunning;button.disabled=batchCutoutRunning;
  if(!batchCutoutRunning)button.textContent=`一鍵抠圖（${count} 件）`;
}
$('#batch-cutout').addEventListener('click',async()=>{
  const items=cutoutCandidates();if(!items.length||batchCutoutRunning)return;
  if(cutoutBusy)return toast('抠圖任務仍在進行，請稍候');
  batchCutoutRunning=true;cutoutBusy=true;renderBatchCutout();
  try{
    const result=await autoCutout(items,message=>{$('#batch-cutout').textContent=message.replace('正在自動抠圖','抠圖中');});
    toast(`一鍵抠圖完成：${result.done} 件已換成透明底${result.skipped?`，${result.skipped} 件原本已是透明底`:''}${result.failed.length?`；${result.failed.length} 件失敗，可再按一次重試：${result.failed.join('；')}`:''}。請在畫布檢查邊緣。`);
  }catch(error){toast(error.message);}
  finally{batchCutoutRunning=false;cutoutBusy=false;renderBatchCutout();}
});
const posterAuto=installPosterAuto({getProject:()=>project,savedPosters,provider:{resolve:(...args)=>provider.resolve(...args)},productOptions,toast,renderPoster:()=>renderPosterBlob(),
  inTask:()=>taskMode(),
  async taskSheet(){
    if(!taskMode()||!workflowItem.sheet)return null;
    const item=workflowItem,response=await fetch(`/api/workflow/${encodeURIComponent(item.campaign_id)}/sheet`);
    if(!response.ok)throw new Error('未能讀取任務活動表，請重新開啟或自行選擇檔案');
    const blob=await response.blob();
    const file=new File([blob],item.sheet.filename||'活動表.xlsx',{type:blob.type});
    const source={campaign:item.campaign_id,stamp:item.sheet.uploaded_at};
    verifySheetStamp(source);
    taskSheetSources.set(file,source);
    return file;
  },
  async createProject(analysis,plan,{pdfName,sheetName,columns,taskFile,onProgress=()=>{}}){
    if(creatingProject)throw new Error('正在建立項目，請稍候');
    creatingProject=true;
    const owner=project,revision=owner.revision;
    const source=taskSheetSources.get(taskFile);
    let phase='讀取海報底圖';
    const progress=message=>{phase=message;onProgress(message);};
    try{
    verifySheetStamp(source);
    progress('正在讀取海報底圖…');
    const [head,body]=analysis.background.split(','),bytes=Uint8Array.from(atob(body),c=>c.charCodeAt(0)),mime=/^data:(image\/(?:png|jpeg|webp));base64$/.exec(head)?.[1]||'image/png';
    const name=`${pdfName.replace(/\.(pdf|png|jpe?g|webp)$/i,'')} - 自動換商品`,imageUrl=await readImage(new File([bytes],`${name}.${mime.split('/')[1]}`,{type:mime})),image=new Image();image.src=imageUrl;await image.decode();
    if(project!==owner||owner.revision!==revision)throw new Error('目前項目已變更，請重新分析');
    const next=newProjectFromPoster(owner,{id:uid(),name:`${name}.png`,imageUrl},{width:image.naturalWidth,height:image.naturalHeight});sizeInfo(next);
    await snapshotCampaignImages(next,plan.pairs.filter(p=>p.row).map(p=>p.row),undefined,progress);
    progress('正在解碼圖片並排列商品…');
    await measureAssets(next,plan.pairs.filter(p=>p.row).flatMap(p=>[p.row.assetId,...['companion','companion3','companion4'].map(k=>p.row[k]?.assetId).filter(Boolean)]));
    const nodes=applyAutoReplace(next,analysis,plan,canvasMeasure(ctx),sheetName,columns);next.step=2;
    // 從採購任務發起：沿用任務的活動編號，存檔與確認仍屬此任務。修訂號須高於任務已存的版本，
    // 否則伺服器把它當作過期的自動保存而不更新（archives.py latestOnly）。
    if(project!==owner||owner.revision!==revision)throw new Error('目前項目已變更，請重新分析');
    verifySheetStamp(source);
    const task=taskMode();
    if(task){next.archiveCampaignId=owner.archiveCampaignId;next.revision=Math.max(next.revision||1,owner.revision+1);
      if(workflowItem.pop_code)next.posterCode=workflowItem.pop_code;
      if(source)next.sheetImportedAt=source.stamp;}
    progress('正在保存新海報…');await saveAndOpenNewProject(next,owner,revision,progress,source);
    toast(task?'已用自動換商品更新此任務的海報，請核對每件商品的名稱、規格及價格。':'已建立自動換商品的新項目，請核對每件商品的名稱、規格及價格。');
    return nodes;
    }catch(error){throw Object.assign(new Error(`${phase}：${error.message}`,{cause:error}),{name:error.name});}
    finally{creatingProject=false;}
  }});
$('#open-poster-auto').addEventListener('click',()=>posterAuto.open());
$('#ai-review-canvas').addEventListener('click',()=>{
 if(!project.nodes.some(n=>n.type==='product'))return toast('請先加入商品');
 $('#ai-review-dialog').showModal();posterAuto.review($('#ai-review-result'));
});
$('#close-ai-review').addEventListener('click',()=>$('#ai-review-dialog').close());
const posterReuseEditor=installPosterReuse({getProject:()=>project,toast,onCutout:startCutout,async commit(next,{owner,revision,isNew}){
 finishDrag();fabricEditor?.stopDragging();
 flushLocalSave(owner);clearTimeout(archiveTimer);
 try{
  await pendingSave;await waitForArchive(archiveQueue.catch(()=>{}));
  if(project!==owner||project.revision!==revision)throw new Error('目前項目已變更，請重新開啟套版');
  if(isNew){try{await saveBeforeLeaving(owner);}catch(error){if(!mayLeaveAfterSaveError(error))throw error;}}
  if(project!==owner||project.revision!==revision)throw new Error('目前項目已變更，請重新開啟套版');
  touch(next,isNew?'沿用舊海報建立活動':'修改舊海報套版');next.step=firstIncomplete(next,2)?1:2;next.flowVersion=2;
  if(!isNew&&taskMode()){
   if(taskLocked()||lockedByOther()||activeRemoteChange())throw new Error('任務已鎖定或更新，請重新開啟再套版');
  }else await saveProject(next);
  if(project!==owner||project.revision!==revision)throw new Error('保存期間項目已變更，請重新開啟套版');
  if(isNew&&editLocks.current())releaseEditLock();
  ++saveSequence;
  invalidatePreview();project=next;selected=null;selectedPicture=null;pictureSelectionExplicit=false;editingRegion=false;focusField=null;
  campaignImport=null;$('#campaign-dialog')?.close();cutoutDraft=null;pageEditing=false;dirty=false;images.clear();
  $('#page-preset').value='custom';$('#poster-zoom').value='100';$('#poster-zoom-value').textContent='100%';fabricEditor?.setDisplayScale(1);
  refresh();tab('products');scheduleArchive();
 }catch(error){if(project===owner)queueSave();throw error;}
}});

$('#pdf-original').addEventListener('click',()=>{const dialog=$('#pdf-original-dialog');$('#pdf-original-image').src=project.backgrounds?.find(a=>a.id===project.pdfImport?.backgroundId)?.imageUrl||project.background;dialog.showModal();});
$('#close-pdf-original').addEventListener('click',()=>$('#pdf-original-dialog').close());


// Start only after every shared state binding and dialog handler is initialized.

try {
  fabricEditor=await createFabricEditor(canvas,{
    rendered(){if(checkAfterRender)renderChecks();},
    readOnly:()=>reviewMode()||lockedByOther()||taskLocked(),
    pins:()=>commentPins(currentReview()),
    signed:()=>new Set((currentReview()?.products||[]).filter(p=>p.signoffs?.length).map(p=>p.id)),   // 已核對商品的星星
    pinMode:()=>pinMode,
    pin(x,y,nodeId){pinMode=false;pendingPin={x,y,nodeId};renderProperties();draw();$('[data-comment-form] textarea')?.focus();},
    picture:selectPicture,
    region:selectRegion,
    regionModify(id,key,box){const n=project.nodes.find(n=>n.id===id);if(!n||n.locked)return;setRegionBox(n,key,box);edited('文字／價格區域調整');renderProperties();},
    snap(node){return $('#snap-enabled').checked?snapPosition(node,project.nodes,WIDTH,HEIGHT):null;},
    select(ids){editingRegion=false;pictureSelectionExplicit=false;selected=ids.length===1?ids[0]:null;selectedPicture=null;renderProperties();$('#delete-selected').disabled=!ids.length;$('#merge-selected').disabled=ids.length<2;},
    background(box){project.backgroundPlacement=box;edited('底圖位置與尺寸修改');},
    modify(updates){
      for(const u of updates){const n=project.nodes.find(v=>v.id===u.id);if(!n||n.locked)continue;
        Object.assign(n,clampNodeTransform(u,WIDTH,HEIGHT));if($('#snap-enabled').checked&&updates.length===1){const snap=snapPosition(n,project.nodes,WIDTH,HEIGHT);n.x=snap.x;n.y=snap.y;}
      }
      edited('Fabric 圖層調整');renderProperties();
    },
    error(error){toast(error.message);}
  });
  $('#engine-status').textContent=`Fabric.js 編輯器 · ${fabricEditor.build||'請重新載入'}`;
  // 設計師字體下載完成後重畫，避免畫布沿用後備字體的字寬。
  loadPosterFonts().then(()=>{fabricEditor?.clearFontCache?.();draw();});
}catch(error){$('#engine-status').textContent=`相容模式：${error.message}`;console.error('Fabric initialization failed',error);toast('完整編輯器載入失敗；仍可拖動商品，整張畫布請點「調整海報尺寸」。');}
try { const saved=await loadProject();if(saved?.schema===1)project=saved;$('#save-status').textContent=saved?'✓ 已恢復本機草稿':'自動儲存已就緒'; }
catch{toast('瀏覽器儲存不可用，請定期匯出備份');$('#save-status').textContent='請使用專案備份保存';}
refresh();
// 先辨認本機草稿所屬任務。讀取狀態及圖片期間不可把舊副本當成新修改上傳。
clearTimeout(archiveTimer);
await openFromWorkflow();
// Product assets are added only by user upload/import; no automatic sample seeding.

{const recoveredCutout=recoverCutout(project);if(recoveredCutout)project.cutoutPending=recoveredCutout;}   // 區塊內：不是共用變數
if(project.cutoutPending)resumeCutout();


// Follow the displayed editor height, including zoom, toolbar wrapping and page resizing.
if(typeof ResizeObserver!=='undefined'){
 const editor=document.querySelector('.studio>.editor'),library=document.querySelector('.studio>.library');
 if(editor&&library){
  const libraryHeightObserver=new ResizeObserver(()=>{
   const height=editor.getBoundingClientRect().height;
   if(height>0)library.style.setProperty('--poster-panel-height',`${height}px`);
  });
  libraryHeightObserver.observe(editor);
 }
}

// ---- 海報製作流程：由流程頁開啟指定活動；第 3 步把海報預覽提交市場部確認 ----
// workflowItem 在檔案頂部宣告。openFromWorkflow 在模組求值暫停期間就會讀它。
// 此活動在伺服器上的最新版本 → 存檔基準（沒有存檔的新活動則清除基準）。
async function adoptLatestBase(id){
  if(!id)return;
  const [latest]=await workflowFetch(`/api/archives?campaign_id=${encodeURIComponent(id)}&latest_only=true`);
  setArchiveBase(id,latest?.digest||null);
  return latest||null;
}
// 從伺服器開啟的內容：修訂號不可小於伺服器記錄（內容未變的保存只提高記錄的號碼），否則下一次保存被當作過期。
function catchUpRevision(restored,serverRevision){if(Number.isInteger(serverRevision)&&serverRevision>restored.revision)restored.revision=serverRevision;}
async function workflowFetch(url,options={}){
  const response=await fetch(url,options);const body=await response.json().catch(()=>null);
  if(!response.ok){const error=new Error(typeof body?.detail==='string'?body.detail:body?.detail?.message||`流程操作失敗（${response.status}）`);error.status=response.status;error.code=body?.detail?.code;throw error;}
  return body;
}
// 操作或刷新回應：只在仍屬目前項目時採用（請求期間切換了項目則丟棄），並令較早發出的狀態讀取作廢。
function adoptWorkflowItem(item,owner){
  if(project!==owner||!item||item.campaign_id!==project.archiveCampaignId)return false;
  workflowLoadSeq.cancel();workflowItem=item;return true;
}
async function loadWorkflowItem({restoring=false}={}){
  // 只採用最新一次、而且仍屬目前項目的回應：切換項目後，前一個項目延遲的回應不可覆蓋目前任務狀態（例如鎖定）。
  const seq=workflowLoadSeq.start(),owner=project,id=project.archiveCampaignId;
  let item=null;
  if(id){
    try{item=await workflowFetch(`/api/workflow/${encodeURIComponent(id)}`,{headers:background});}   // 狀態更新：不顯示「載入中…」
    catch(error){
      if(!seq()||project!==owner)return;
      // 網絡或伺服器暫時失敗：保留原有狀態（包括鎖定），不可當作「非任務、未鎖定」而開放編輯及自動保存。
      if(error.status!==404){$('#archive-status').textContent=`未能更新任務狀態：${error.message}（沿用目前狀態）`;return;}
      item=null;   // 伺服器確認此任務不存在
    }
  }
  if(!seq()||project!==owner||project.archiveCampaignId!==id)return;
  const wasLocked=taskLocked();
  workflowItem=item;
  // 海報編號（POP-5100 起，由伺服器分配）印在海報右下角，方便倉務印刷及前線申請。
  if(!restoring&&item?.pop_code&&project.archiveCampaignId===item.campaign_id&&project.posterCode!==item.pop_code&&canEditPosters()&&!taskLocked()&&!lockedByOther()){project.posterCode=item.pop_code;edited('加上海報編號');}
  renderSteps();renderWorkflowReview();
  // 其他買手剛核對了商品：重畫畫布，星星即時出現（只在已核對名單有變時重畫）。
  const signedKey=(item?.review?.products||[]).filter(p=>p.signoffs?.length).map(p=>p.id).join();
  if(signedKey!==lastSignedKey){lastSignedKey=signedKey;draw();}
  checkRemoteChange(item);
  // 編輯鎖：剛開啟（未有鎖的記錄）時取得；他人持有時只可查看，鎖被釋放後由每分鐘的檢查自動接手。
  const held=editLocks.current();
  if(held&&held.campaign!==project.archiveCampaignId)releaseEditLock();
  if(item?.editLock&&item.editLock.username!==window.posterUser?.username&&canEditTaskNow()){
    editLocks.heldBy(item.campaign_id,item.editLock.holder);
  }
  else if(item&&!item.legacy&&canEditTaskNow()&&editLocks.current()?.campaign!==item.campaign_id)acquireEditLock({quiet:true});
  else if(item&&editLocks.current()?.campaign===item.campaign_id&&!editLocks.current().mine&&!item.editLock)acquireEditLock();
  else if(!canEditTaskNow()&&editLocks.current())releaseEditLock();
  restoreSavedPoster(item).catch(()=>{});
  // 解除鎖定（例如最終審批要求修改）後，把鎖定期間只留在瀏覽器的修改存回伺服器。
  if(wasLocked&&!taskLocked()&&(lastArchived?.owner!==project||lastArchived.revision!==project.revision))scheduleArchive();
  return true;
}
// ── 編輯鎖（src/edit-lock.js）：同一時間只有一人可編輯此海報；他人編輯時此頁只可查看（確認、標記意見仍可用）──────────────
// 只在編輯頁顯示中才取得／續期編輯鎖（返回任務列表後背景的狀態更新不可再取得，否則他人一直不能編輯）。
function editorShown(){return !document.body.classList.contains('view-tasks');}
function canEditTaskNow(){return editorShown()&&taskMode()&&!taskLocked()&&(canEditPosters()||reviewMode());}
function lockedByOther(){return editLocks.lockedByOther();}
function acquireEditLock(options){return editLocks.acquire(options);}
function releaseEditLock(beacon=false){editLocks.release(beacon);}
editLocks.install();
$('#back-to-tasks')?.addEventListener('click',()=>releaseEditLock());
$('#studio-take-lock')?.addEventListener('click',async()=>{if(!(await acquireEditLock()))toast(`${editLocks.current()?.holder||'其他人'} 仍在編輯（5 分鐘內有操作）；對方離開後會自動交給你`);});

// ── 其他人的修改：每次更新任務狀態時比較伺服器最新版本與本頁的存檔基準 ─────────────────
// 最近 4 秒有輸入：暫不自動載入（游標停在輸入框但沒有輸入不算）。
document.addEventListener('input',()=>{lastTypedAt=Date.now();},true);
function localUnsaved(){return lastArchived?.owner!==project||lastArchived.revision!==project.revision;}
function checkRemoteChange(item){
  const v=item?.version,id=project.archiveCampaignId;
  if(!v?.digest||!taskMode()||archiveSaving(id))return;   // 本頁的保存進行中：版本不同是自己的保存
  const base=archiveBase(id);
  if(!base)return;
  activeRemoteChange();
  if(v.digest===base){setArchiveContent(id,v.contentDigest);if(remoteChange){remoteChange=null;renderRemoteChange();}return;}
  // 只是重新生成了海報預覽（內容相同）：更新基準即可，不用載入。
  if(v.contentDigest&&v.contentDigest===archiveContent(id)){setArchiveBase(id,v.digest);return;}
  const who=v.savedBy===window.posterUser?.username?'你在另一個視窗':(v.savedByName||v.savedBy||'其他人');
  const busy=generating||confirming||drag||document.querySelector('dialog[open]')||Date.now()-lastTypedAt<4000;
  if(!localUnsaved()&&!remoteChange){
    if(!busy)reloadLatest(`已載入 ${who}剛保存的修改`).catch(error=>toast(`未能載入最新內容：${error.message}`));
    return;   // 正在輸入或操作：下一次檢查再載入
  }
  if(remoteChange?.digest!==v.digest||remoteChange.who!==who){remoteChange={digest:v.digest,who,owner:project};renderRemoteChange();clearTimeout(archiveTimer);}
}
// 保存被拒（伺服器有較新的版本）：顯示「內容已更新」提示，讓使用者載入最新內容，而不是只叫人重新開啟任務。
function markRemoteChange(){
  if(!taskMode())return;
  remoteChange={digest:activeRemoteChange()?.digest||'',who:remoteChange?.who||'其他人',owner:project};renderRemoteChange();loadWorkflowItem();
}
function renderRemoteChange(){
  const box=$('#studio-remote-change');if(!box)return;
  box.hidden=!activeRemoteChange();
  if(remoteChange)$('#studio-remote-change-text').textContent=`${remoteChange.who}剛保存了新內容。你在此頁的修改尚未保存，已暫停自動保存（保存會覆蓋對方的修改）。`;
}
// 載入伺服器上最新的內容（取代本頁內容；停留在目前步驟）。
async function reloadLatest(message){
  const owner=project,id=project.archiveCampaignId,revision=project.revision,base=archiveBase(id);
  // 圖片下載期間仍可編輯或完成存檔，不可用先前讀取的版本覆蓋新內容。
  const unchanged=()=>project===owner&&project.revision===revision&&archiveBase(id)===base&&!archiveSaving(id);
  const [latest]=await workflowFetch(`/api/archives?campaign_id=${encodeURIComponent(id)}&latest_only=true`);
  if(!latest||!unchanged())return;
  const full=await getArchive(latest.id);
  if(!unchanged())return;
  const restored=restoreProject(full.project,{fromServer:true});
  restored.archiveCampaignId=id;restored.parentArchiveId=latest.id;restored.step=owner.step;catchUpRevision(restored,full.version?.revision??latest.revision);
  // loadWorkflowItem applies changed POP codes as edits so old previews cannot be reused.
  clearTimeout(archiveTimer);clearTimeout(saveTimer);
  setArchiveBase(id,full.version?.digest||latest.digest);
  setArchiveContent(id,full.version?.contentDigest);
  const keep=selected;invalidatePreview();project=restored;
  selected=restored.nodes.some(n=>n.id===keep)?keep:null;selectedPicture=null;images.clear();
  remoteChange=null;renderRemoteChange();lastArchived={owner:project,revision:project.revision,receipt:latest};
  refresh();queueSave(false);toast(message);
  loadWorkflowItem();
}
$('#studio-remote-load')?.addEventListener('click',()=>{
  if(!window.confirm('載入最新內容會放棄你在此頁尚未保存的修改。需要保留的話，請先記下修改或「匯出備份」。繼續？'))return;
  reloadLatest('已載入最新內容').catch(error=>toast(`未能載入最新內容：${error.message}`));
});
// 編輯採購任務時定時更新狀態（採購批核、最終審批、到期鎖定都在其他頁面發生）。
// 每 15 秒更新任務狀態及確認進度（其他人確認或修改後，編輯列及修改記錄即時更新）。
setInterval(()=>{if(!document.hidden&&taskMode())loadWorkflowItem();},15000);
// 採購重新提交活動表後，已保存的海報不會自動更新。未記錄匯入版本的舊項目視為套用了最初提交的活動表。
function sheetOutdated(item){
  if(!item||item.legacy||!item.sheet||!project.nodes.length)return false;
  return item.sheet.uploaded_at!==(project.sheetImportedAt||item.created_at);
}
// 任務有活動表、但海報還沒有任何商品（例如第一次匯入時關掉了匹配對話框）：需要匯入。
// 開啟任務時自動彈出活動表匯入對話框的情況：未匯入過，或採購更新了活動表（只彈出對話框，套用仍須市場部確認）。
function sheetNeedsImport(item){
  return !!window.posterUser?.permissions?.includes('edit')&&!taskLocked()&&(sheetNotImported(item)||sheetOutdated(item));
}
function sheetNotImported(item){
  return !!item&&!item.legacy&&!!item.sheet&&!project.sheetImportedAt&&!project.nodes.some(n=>n.type==='product')&&!taskLocked();
}
// 任務選用了市場部上傳的底圖（海報 PDF／圖片）時返回該底圖，否則 null。
async function templateMaterial(item){
  if(!String(item?.material||'').startsWith('module:'))return null;
  if(!materialModules.some(m=>`module:${m.id}`===item.material))await loadMaterialModules();
  return materialModules.find(m=>`module:${m.id}`===item.material&&m.kind==='template')||null;
}
function openTemplateMaterial(template){
  toast(`按底圖「${template.name}」生成海報：已選好底圖及活動表，按「開始分析」`);
  posterAuto.open({source:`material:${template.id}`});
}
async function reimportTaskSheet(){
  const item=workflowItem,owner=project;if(!taskMode()||!item.sheet)return;
  const same=()=>project===owner&&project.archiveCampaignId===item.campaign_id;   // 下載期間切換了任務：不可在另一任務開啟這份活動表
  const template=await templateMaterial(item);if(!same())return;if(template){openTemplateMaterial(template);return;}
  if(item.product_count>18){posterAuto.open();return;}  // 超過 18 件：自動換商品會帶入任務的活動表
  const response=await fetch(`/api/workflow/${encodeURIComponent(item.campaign_id)}/sheet`);
  if(!response.ok)throw new Error('讀取活動表失敗');
  const blob=await response.blob(),file=new File([blob],item.sheet.filename||'活動表.xlsx',{type:blob.type});
  if(!same()){toast('讀取活動表期間已切換任務，未有匯入；請在該任務重新匯入');return;}
  pendingSheetStamp={campaign:item.campaign_id,stamp:item.sheet.uploaded_at};
  const input=$('#campaign-upload'),files=new DataTransfer();files.items.add(file);input.files=files.files;input.dispatchEvent(new Event('change'));
}
$('#studio-sheet-reimport').addEventListener('click',()=>reimportTaskSheet().catch(error=>toast(error.message)));
$('#studio-sheet-dismiss').addEventListener('click',()=>{
  const item=workflowItem;if(!taskMode()||!item.sheet)return;
  project.sheetImportedAt=item.sheet.uploaded_at;edited('已核對更新的活動表');renderWorkflowReview();
});
// 市場部可提交採購審核的狀態（伺服器亦會再檢查）。
// 最終審批人：指定的人；未指定時由市場部主管（進度上最終確認一步的名單），不是提交活動表的人。
function finalApproverLabel(item){
  if(item?.final_approver_name)return item.final_approver_name;
  const step=item?.progress?.stages?.find(st=>st.key==='final');
  return step?.people?.map(p=>p.name).join(' / ')||'市場部主管';
}
function renderStudioWorkflowBar(){
  const bar=$('#studio-workflow-bar');if(!bar)return;
  const item=workflowItem&&workflowItem.campaign_id===project.archiveCampaignId?workflowItem:null;
  // 沒有對應任務（自由編輯）時仍顯示此列，保留「返回任務列表」。
  bar.hidden=false;
  const outdated=sheetOutdated(item),missing=sheetNotImported(item);
  $('#studio-sheet-update').hidden=!outdated&&!missing;$('#studio-sheet-dismiss').hidden=missing;
  $('#studio-sheet-reimport').textContent=missing?'匯入活動表':'重新匯入活動表';
  if(outdated)$('#studio-sheet-text').textContent=`採購已於 ${new Date(item.sheet.uploaded_at).toLocaleString('zh-HK')} 重新提交活動表（${item.sheet.filename}），目前海報尚未套用新內容。`;
  else if(missing)$('#studio-sheet-text').textContent=`採購提交的活動表（${item.sheet.filename}）尚未匯入海報：請按「匯入活動表」，確認每件商品的圖片後按「確認匹配並生成草稿」。`;
  const feedback=$('#studio-feedback'),submit=$('#studio-confirm');
  feedback.hidden=!item?.feedback;
  if(item?.feedback)feedback.textContent=item.feedback.action==='send_back'?`${item.feedback.actor_name} ${item.feedback.comment}（請買手修改後重新按「買手確認」）`:`${item.feedback.actor_name} 的修改意見：${item.feedback.comment}`;
  if(!item){
    $('#studio-workflow-name').textContent='自由編輯';
    $('#studio-workflow-status').textContent='此項目不屬於任何採購任務，不會出現在任務列表的狀態中';
    $('#studio-workflow-campaign').textContent='';
    submit.hidden=true;return;
  }
  const c=project.campaign;
  $('#studio-workflow-campaign').textContent=`${c.start||'？'} 至 ${c.end||'？'} · ${c.stores||'門店未填'}${item.legacy?'':' · 來自採購活動表'}`;
  const ready=generatedPoster&&generatedPoster.revision===project.revision;
  $('#studio-workflow-name').textContent=`${item.code} · ${item.name}`;
  $('#studio-workflow-status').textContent=
    item.status==='approved'?`已批核${item.confirmed_by_name?` · ${item.confirmed_by_name}`:''} · 已鎖定，可下載印刷`:
    item.status==='final_review'?`待最終審批 · ${finalApproverLabel(item)} · 已鎖定，不能修改`:
    item.status==='pur_review'?`待採購審核（第 ${item.review_round||1} 輪）· 已核對 ${item.review?.products?.filter(p=>p.signoffs.length).length||0}/${item.review?.products?.length||0} 件${item.actions?.includes('approve')?' · 可在右方「採購主管提交」或「要求修改」':''} · 再修改會撤回審核`:
    item.status==='returned'?'已退回採購修正活動表':item.status==='cancelled'?'申請已取消':
    submitReviewError&&['submitted','in_design','revising'].includes(item.status)?submitReviewError:
    ready?`${item.statusName} · 預覽已就緒`:`${item.statusName} · 請先生成海報預覽`;
  // 採購核對模式：顯示核對進度、「保存並更新海報」；採購主管可在全部核對後提交。
  const reviewer=reviewMode(),review=item.review,signed=review?.products?.filter(p=>p.signoffs.length).length||0,total=review?.products?.length||0;
  document.body.classList.toggle('review-mode',reviewer);
  $('#studio-review-save').hidden=!reviewer;$('#studio-review-save').disabled=generating;
  $('#studio-review-save').textContent=ready?'海報已是最新':'保存並更新海報';
  const supervisor=!!item.actions?.includes('approve');
  // 伺服器上最新版本已有海報（買手按過「保存並更新海報」）即可提交。
  const posterSaved=ready||(!localUnsaved()&&!!item.version?.hasPoster);
  // 管理員可不等買手簽名直接提交（伺服器同樣允許）；採購主管須等全部商品核對。
  const admin=!!window.posterUser?.permissions?.includes('admin'),waiting=signed<total&&!admin;
  $('#studio-review-submit').hidden=!supervisor;$('#studio-review-submit').disabled=waiting||!posterSaved;
  $('#studio-review-submit').textContent=(item.review_round||1)>=(review?.maxRounds||2)?'採購主管提交第二輪（交市場部主管最終確認）':'採購主管提交第一輪（交回市場部）';
  $('#studio-review-submit').title=waiting?`尚有 ${total-signed} 件商品未核對`:!posterSaved?'請先按「保存並更新海報」':'';
  $('#studio-review-reject').hidden=!item.actions?.includes('request_changes');
  // 核對模式的輪次與進度相同（第一輪 review_round 仍是 0）；新流程核對後按「買手確認」，不再由採購主管提交。
  // 採購核對（買手、組長、採購主管都會進入）：寫明目前輪到哪一步及負責人；沒有輪到自己時說明，不只寫「按買手確認」。
  if(reviewer){
    const step=item.progress?.stages?.find(st=>st.key===item.progress.current);
    const mine=item.actions?.includes('confirm_round')?`輪到你：按「確認（${step?.name||''}）」`:item.actions?.includes('confirm_buyer')?'核對後按「買手確認」':'';
    const waiting=step?`目前：${step.name}（${step.people.filter(p=>!p.done).map(p=>p.name).join(' / ')||step.people.map(p=>p.name).join(' / ')}）`:'';
    $('#studio-workflow-status').textContent=`採購核對（第 ${item.progress?.round||review?.round||item.review_round||1} 輪）· 已核對 ${signed}/${total} 件 · ${waiting}${mine?` · ${mine}`:step?' · 未輪到你確認':''}`;
  }
  // 新流程以每輪確認取代「提交採購審核／採購主管提交／要求修改」（舊流程按鈕不再顯示）。
  $('#studio-review-submit').hidden=true;$('#studio-review-reject').hidden=true;
  const confirmAction=item.actions?.includes('confirm_round'),buyerAction=item.actions?.includes('confirm_buyer'),progress=item.progress;
  const stage=progress?.stages?.find(st=>st.key===progress.current);
  $('#studio-round-confirm').hidden=!confirmAction;$('#studio-round-confirm').textContent=confirming==='confirm_round'?'正在確認…':stage?.key==='design'?(item.derived_from?'完成排版，交最終確認':'完成海報，交採購確認'):stage?`確認（${stage.name}）`:'確認';
  // 買手確認後按鈕保留為「已確認」（不可再按），讓確認的人看到已記錄。
  const buyers=progress?.stages?.find(st=>st.key==='buyers'),me=window.posterUser?.username;
  const buyerDone=!!buyers?.people?.some(p=>p.done&&p.username===me);
  // 組長／採購主管：除確認外，可寫意見退回買手修改。
  $('#studio-send-back').hidden=!item.actions?.includes('send_back');$('#studio-send-back').disabled=!!confirming;
  $('#studio-buyer-confirm').hidden=!buyerAction&&!buyerDone;$('#studio-buyer-confirm').textContent=confirming==='confirm_buyer'?'正在確認…':buyerDone?'✓ 已買手確認':'買手確認';
  // 內容在上次預覽後有修改：須先重新生成預覽（伺服器只接受最新版本附有海報的確認）。
  const posterCurrent=ready||!!item.version?.hasPoster&&item.version.revision===project.revision;
  // 預覽過時不再令確認按鈕變灰：按確認時會自動重新生成預覽。
  $('#studio-round-confirm').disabled=!!confirming;$('#studio-buyer-confirm').disabled=!!confirming||buyerDone;
  $('#studio-round-confirm').title=$('#studio-buyer-confirm').title=posterCurrent?'':'海報預覽已過時：按確認時會自動重新生成';
  const buyerCount=buyers?`買手已確認 ${buyers.people.filter(p=>p.done).length} 人 · `:'';
  if(progress&&!reviewer)$('#studio-workflow-status').textContent=`第 ${progress.round} 輪 · ${buyerCount}目前：${stage?`${stage.name}（${stage.people.map(p=>p.name).join(' / ')}）`:'已完成本輪確認'}`;
  if(progress&&!reviewer&&stage?.key==='buyers')$('#studio-workflow-status').textContent=`第 ${progress.round} 輪 · 已退回買手修改：須至少一位買手按意見修改並重新按「買手確認」，組長才可確認`;
  // 更換活動表後海報未按新表修改：列出不一致之處（只改記錄或活動名稱不算已修改）。
  if(progress&&item.sheet_pending)$('#studio-workflow-status').textContent=`第 ${progress.round} 輪 · 活動表已更換，海報須按新表修改才可確認：${(item.sheetMismatch||[]).slice(0,2).join('；')||'請重新匯入活動表'}${(item.sheetMismatch||[]).length>2?` 等 ${item.sheetMismatch.length} 項`:''}`;
  // 活動表已更換或有修改意見、海報仍是舊內容：確認按鈕不顯示，說明原因。
  else if(progress&&item.unchanged_since_review)$('#studio-workflow-status').textContent=`第 ${progress.round} 輪 · 活動表已更換（或有修改意見）：須按新內容修改海報並生成預覽，才可確認`;
  renderTaskChanges(item);
  const show=false,unchanged=!!item.unchanged_since_review;
  submit.hidden=!show;submit.disabled=!show||submittingReview||unchanged;
  // 待修改但海報仍是被要求修改的版本：須先修改，不能原樣再提交。
  submit.textContent=submittingReview?'正在提交…':unchanged?'請先按修改意見修改海報':ready?'提交採購審核':'提交採購審核（請先生成預覽）';
}
// 修改記錄（加商品欄左下）：第一、二輪期間市場部及採購的修改，最新在前。
function renderTaskChanges(item){
  const box=$('#task-changes');if(!box)return;
  const changes=item?.review?.changes||[];box.hidden=!taskMode()||!changes.length;if(box.hidden)return;
  const time=v=>new Date(v).toLocaleString('zh-HK',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
  $('#task-changes-list').innerHTML=`<ul>${changes.slice(0,40).map(c=>`<li><b>${esc(c.actor_name)}</b> <small>第 ${c.round} 輪 · ${esc(time(c.at))}</small><br>${esc(c.product)} · ${esc(c.field)}：<s>${esc(c.before||'（空）')}</s> → ${esc(c.after||'（空）')}</li>`).join('')}</ul>${changes.length>40?`<p class="hint">另有 ${changes.length-40} 項較早的修改</p>`:''}`;
}
// 確認（每輪：組長 → 採購主管 → 市場部；買手確認只作記錄）。確認前先保存目前內容。
// 自動生成海報預覽（與按「生成海報預覽」相同；生成後的海報會自動存檔）。被檢查擋住時說明原因。
async function autoGeneratePreview(){
  const blocked=firstIncomplete(project,3);if(blocked)throw new Error(`未能生成海報預覽：${blocked.issues[0]}`);
  toast('正在自動生成海報預覽…');
  const revision=project.revision;$('#generate-poster').click();
  await new Promise(resolve=>setTimeout(resolve,50));
  const started=Date.now();
  while(generating&&Date.now()-started<180000)await new Promise(resolve=>setTimeout(resolve,200));
  if(generatedPoster?.revision!==revision)throw new Error('海報預覽生成失敗，請按「生成海報預覽」查看原因');
  await waitForArchive(archiveQueue);
}
async function confirmTask(action,comment='',notifyNext){
  const item=workflowItem,owner=project;if(!taskMode()||confirming)return;
  const revision=owner.revision;
  function checkRevision(){
    if(project!==owner||project.revision!==revision||!taskMode())throw new Error('確認期間海報已變更，請重新核對後再確認');
  }
  const progress=item.progress,expect={round:String(progress?.round||''),stage:action==='confirm_round'?progress?.current||'':''};
  const stageName=progress?.stages?.find(st=>st.key===progress.current)?.name;
  confirming=action;renderStudioWorkflowBar();
  try{
    if(notifyNext===undefined)notifyNext=await chooseNextMail(`${action==='confirm_buyer'?'買手確認':stageName||'確認'} · ${item.name}`);
    if(notifyNext===null)return;
    checkRevision();
    expect.notifyNext=notifyNext;
    clearTimeout(archiveTimer);await waitForArchive(archiveQueue);checkRevision();
    if(activeRemoteChange())throw new Error('其他人已保存了新內容：請先按「載入最新內容」核對，再確認');
    // 預覽不是目前內容：自動重新生成（連同海報圖片保存），不用先按「生成海報預覽」。
    const current=generatedPoster?.revision===project.revision||!!item.version?.hasPoster&&item.version.revision===project.revision&&!localUnsaved();
    if(!current){
      if(lockedByOther())throw new Error(`${editLocks.current().holder} 正在編輯，海報預覽尚未更新；請等對方完成後再確認`);
      await autoGeneratePreview();checkRevision();
    }
    // 有未保存的修改才保存（預覽是目前內容時連同海報圖片）；沒有修改不用保存，
    // 否則別人保存了較新版本時，這次保存會被當作過期而令確認失敗。
    const poster=generatedPoster?.revision===project.revision?generatedPoster:null;
    if(localUnsaved()||poster&&!item.version?.hasPoster){
      const receipt=await waitForArchive(poster?archiveVersion(poster.snapshot,{poster:poster.blob}):archiveVersion(project));
      checkRevision();
      if(archiveRejected(receipt)){markRemoteChange();throw new Error('其他人已保存了較新的版本，你的修改未保存：請按「載入最新內容」');}
      lastArchived={owner,revision,receipt};
    }
    expect.seen=archiveContent(item.campaign_id);   // 核對的是這份內容；伺服器上已被更新時拒絕
    if(!expect.seen)throw new Error('未能核對海報版本，請載入最新內容再確認');
    if(!adoptWorkflowItem(await workflowFetch(`/api/workflow/${encodeURIComponent(item.campaign_id)}/action`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,comment,...expect})}),owner))return;
    const checked=/核對 (\d+) 件商品/.exec(workflowItem?.events?.[0]?.comment||'')?.[1];
    toast((action==='confirm_buyer'?`已記錄你的買手確認（第 ${expect.round} 輪）${checked?`，並核對了 ${checked} 件商品`:''}`:`已確認：${stageName||'本步'}`)+nextMailNotice(workflowItem?.nextMail));renderProperties();draw();window.dispatchEvent(new Event('poster-workflow-changed'));}
  catch(error){
    if(project!==owner)return;
    // 海報剛被其他人更新：本頁沒有未保存的修改時直接載入最新內容，請重新核對。
    if(error.code==='content_changed'&&!localUnsaved()){reloadLatest(error.message).catch(e=>toast(e.message));}
    // 退回後內容未修改：請買手寫明不需修改的原因再確認（記入任務記錄）。
    else if(error.code==='unchanged_after_send_back'){
      const reason=(window.prompt(`${error.message}\n\n不需修改的原因（會記入任務記錄）：`)||'').trim();
      if(reason)setTimeout(()=>{if(project===owner&&project.revision===revision)confirmTask(action,reason,notifyNext);});
    }
    else{toast(error.message);if(error.status===409)loadWorkflowItem();}
  }
  finally{confirming=null;renderStudioWorkflowBar();}
}
function renderWorkflowReview(){
  const box=$('#workflow-review');if(!box)return;
  const item=workflowItem&&workflowItem.campaign_id===project.archiveCampaignId?workflowItem:null;
  renderStudioWorkflowBar();
  box.hidden=!item||item.legacy;if(box.hidden)return;
  const ready=generatedPoster&&generatedPoster.revision===project.revision;
  // 新流程以每輪確認推進：舊「提交採購審核」會把任務送進沒有按鈕可推進的舊流程，不再顯示。
  $('#submit-for-review').hidden=true;$('#submit-for-review').disabled=!ready||submittingReview||!!item.unchanged_since_review;
  $('#workflow-review-status').innerHTML=`流程 ${esc(item.code)} · ${esc(item.statusName)}`+(
    item.status==='pur_review'?'：已提交，等待採購審核。':
    item.status==='final_review'?`：已鎖定，等待 ${esc(finalApproverLabel(item))} 最終審批。`:
    item.status==='approved'?`：已由 ${esc(item.confirmed_by_name||'')} 最終批核，可下載印刷。`:
    item.status==='returned'?'：已退回採購修正活動表。':
    item.status==='cancelled'?'：申請已取消。':
    item.status==='revising'&&item.feedback?`：修改意見：${esc(item.feedback.comment)}`:
    ready?'：預覽已就緒，核對無誤後按上方「確認」。':'：請先生成目前版本的海報預覽，再確認。');
}
// 重新開啟任務時，伺服器上最新版本若已存海報圖片且與目前內容同一版本，直接載回作為預覽，不用重新生成。
async function restoreSavedPoster(item){
  const version=item?.version;
  if(localUnsaved()||!version?.hasPoster||!version.versionId||version.revision!==project.revision||project.archiveCampaignId!==item.campaign_id)return;
  if(generatedPoster?.revision===project.revision)return;
  const owner=project,revision=project.revision;
  const response=await fetch(`/api/archives/${encodeURIComponent(version.versionId)}/poster`);if(!response.ok)return;
  const blob=await response.blob();
  if(project!==owner||project.revision!==revision||generatedPoster?.revision===revision||generating)return;
  invalidatePreview();
  const snapshot=copyProject(project),safeName=snapshot.campaign.name.replace(/[\\/:*?"<>|]/g,'_').slice(0,60)||'poster';
  generatedPoster={snapshot,blob,url:URL.createObjectURL(blob),revision,name:`${safeName}-V${revision}.png`};
  $('#final-image').src=generatedPoster.url;$('#final-image').hidden=false;$('#preview-placeholder').hidden=true;
  $('#output-status').textContent=`已載入伺服器上版本 ${revision} 的海報；內容如有修改需重新生成。`;
  renderSteps();renderWorkflowReview();
}
// 提交採購審核：先把目前預覽連同海報圖片存檔，再推進流程。
async function submitForReview(){
  const poster=generatedPoster,item=workflowItem,owner=project;
  if(!item||submittingReview)return;
  if(!poster||poster.revision!==project.revision){goStep(3);toast('請先按「生成海報預覽」，再提交採購審核');return;}
  submittingReview=true;submitReviewError='';renderWorkflowReview();
  // 進度顯示在編輯列（大海報上傳需時），失敗原因保留到下一次操作，不只是短暫提示。
  const progress=text=>{$('#workflow-review-status').textContent=text;$('#studio-workflow-status').textContent=text;};
  const phases={check:'正在檢查圖片…',save:'正在保存海報預覽…'};
  progress(`正在保存海報預覽（${(poster.blob.size/1048576).toFixed(1)} MB）並提交採購審核…`);
  clearTimeout(archiveTimer);
  try{
    const receipt=await waitForArchive(archiveVersion(poster.snapshot,{poster:poster.blob,onProgress:e=>progress(e.phase==='upload'?(e.total?`正在上傳圖片 ${e.done}/${e.total}…`:'圖片已在伺服器，毋須重新上傳'):phases[e.phase]||'正在提交…')}));
    if(project!==owner)return;
    if(project.revision!==poster.revision||generatedPoster!==poster)throw new Error('保存期間海報已變更，請重新生成預覽再提交');
    progress('正在提交採購審核…');
    // 內容未改動（例如重新開啟後直接再提交）時伺服器沿用原版本，仍可提交；只有過期的保存才拒絕。
    if(receipt?.stored===false&&receipt.reason!=='unchanged'||!receipt?.poster_hash)throw new Error('伺服器已有較新的版本，海報預覽未保存；請重新開啟活動後再提交');
    if(!receipt.contentDigest)throw new Error('未能核對海報版本，請載入最新內容再提交');
    lastArchived={owner,revision:poster.revision,receipt};
    if(!adoptWorkflowItem(await workflowFetch(`/api/workflow/${encodeURIComponent(item.campaign_id)}/action`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'submit_review',comment:'',seen:receipt.contentDigest})}),owner))return;
    toast('已提交採購審核');
  }catch(error){if(project!==owner)return;submitReviewError=`提交失敗：${error.message}`;toast(submitReviewError);}
  finally{submittingReview=false;renderSteps();renderWorkflowReview();window.dispatchEvent(new Event('poster-workflow-changed'));}
}
$('#studio-confirm')?.addEventListener('click',()=>submitForReview());
// 採購核對：重新生成海報（生成後自動連同海報存檔），主管提交前海報須為最新內容。
$('#studio-review-save')?.addEventListener('click',()=>{$('#generate-poster')?.click();});
$('#studio-review-submit')?.addEventListener('click',async()=>{
  const item=workflowItem,owner=project;if(!item)return;
  const final=(item.review_round||1)>=(item.review?.maxRounds||2);
  if(!confirm(final?'提交第二輪核對結果？提交後海報鎖定，交市場部主管最終確認。':'提交第一輪核對結果？海報會交回市場部核對修改，之後再交採購第二輪核對。'))return;
  const revision=owner.revision;
  try{
    await waitForArchive(archiveQueue);
    if(project!==owner)return;
    if(project.revision!==revision||localUnsaved())throw new Error('海報有未保存的修改，請先保存並更新海報');
    const seen=archiveContent(item.campaign_id);
    if(!seen||activeRemoteChange())throw new Error('請先載入最新內容並重新核對');
    if(!adoptWorkflowItem(await workflowFetch(`/api/workflow/${encodeURIComponent(item.campaign_id)}/action`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'approve',comment:'',seen})}),owner))return;
    toast(final?'已提交，交市場部主管最終確認':'已提交，交回市場部');renderStudioWorkflowBar();renderProperties();draw();window.dispatchEvent(new Event('poster-workflow-changed'));}
  catch(error){toast(error.message);}
});
$('#studio-review-reject')?.addEventListener('click',async()=>{
  const item=workflowItem,owner=project;if(!item)return;
  const comment=(prompt('請填寫修改意見（市場部會按此修改）')||'').trim();if(!comment)return;
  try{adoptWorkflowItem(await workflowFetch(`/api/workflow/${encodeURIComponent(item.campaign_id)}/action`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'request_changes',comment})}),owner);
    toast('已要求修改，交回市場部');renderStudioWorkflowBar();renderProperties();draw();window.dispatchEvent(new Event('poster-workflow-changed'));}
  catch(error){toast(error.message);}
});
$('#submit-for-review').addEventListener('click',()=>submitForReview());
$('#studio-round-confirm')?.addEventListener('click',()=>confirmTask('confirm_round'));
// 退回買手修改：須寫意見；本輪買手確認及逐件核對作廢，買手按意見修改後重新確認，再由組長確認。
$('#studio-send-back')?.addEventListener('click',async()=>{
  const item=workflowItem,owner=project;if(!item||confirming)return;
  const progress=item.progress,stage=progress?.stages?.find(st=>st.key===progress.current);
  confirming='send_back';renderStudioWorkflowBar();
  try{
    const {buyers}=await workflowFetch(`/api/workflow/${encodeURIComponent(item.campaign_id)}/send-back-recipients`);
    if(project!==owner||workflowItem?.campaign_id!==item.campaign_id)return;
    const choice=await openSendBack({buyers,stageName:stage?.name});
    if(!choice||project!==owner||workflowItem?.campaign_id!==item.campaign_id)return;
    const result=await workflowFetch(`/api/workflow/${encodeURIComponent(item.campaign_id)}/action`,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'send_back',comment:choice.comment,recipients:choice.recipients,round:String(progress?.round||''),stage:progress?.current||''})});
    adoptWorkflowItem(result,owner);toast(sendBackNotice(result.mail,choice.recipients.length));renderProperties();draw();window.dispatchEvent(new Event('poster-workflow-changed'));}
  catch(error){toast(error.message);if(error.status===409)loadWorkflowItem();}
  finally{confirming=null;renderStudioWorkflowBar();}
});
$('#studio-buyer-confirm')?.addEventListener('click',()=>confirmTask('confirm_buyer'));
$('#studio-generate')?.addEventListener('click',()=>{goStep(3);$('#generate-poster')?.click();});
async function openFromWorkflow(){
  const id=new URLSearchParams(globalThis.location?.search||'').get('campaign');
  const owner=project,revision=owner.revision;
  const loaded=await loadWorkflowItem({restoring:true});
  if(project!==owner||owner.revision!==revision)return;
  if(loaded&&taskMode()){
    try{await reloadLatest('已載入伺服器上的最新內容');}
    catch(error){toast('未能載入最新海報：'+error.message);return;}
  }else if(loaded&&!id)scheduleArchive();
  if(!id)return;
  globalThis.history?.replaceState?.(null,'',location.pathname);
  await openWorkflowCampaign(id);
}
function openWorkflowCampaign(id){
  if(openingWorkflow)return openingWorkflow.then(()=>project.archiveCampaignId===id?loadWorkflowItem():openWorkflowCampaign(id));
  openingWorkflow=switchToWorkflowCampaign(id).finally(()=>{openingWorkflow=null;});
  return openingWorkflow;
}
async function switchToWorkflowCampaign(id){
  submitReviewError='';
  if(project.archiveCampaignId===id){
    await loadWorkflowItem();
    if(sheetNeedsImport(workflowItem))reimportTaskSheet().catch(error=>toast(error.message));  // 未匯入或活動表已更新
    return;
  }
  try{
    const item=await workflowFetch(`/api/workflow/${encodeURIComponent(id)}`);
    const [latest]=await workflowFetch(`/api/archives?campaign_id=${encodeURIComponent(id)}&latest_only=true`);
    const owner=project,revision=project.revision;
    await waitForArchive(flushLocalSave(owner),{timeoutMs:30000});
    // 先保存目前草稿，才切換到流程項目；草稿所屬活動已被刪除（410）時不阻擋開啟。保存被拒時停止，目前項目及其任務狀態不變。
    // 目前任務與其他人的修改衝突（保存被拒）：問清楚是否放棄本頁未保存的修改再離開，不可因此開不到其他任務。
    const leave=()=>window.confirm('目前的任務有未保存的修改，與其他人剛保存的內容衝突，無法存回伺服器。\n\n按「確定」放棄這些修改並開啟另一個任務（伺服器上的內容不受影響）；按「取消」留在此頁（可先「匯出備份」）。');
    if((canEditPosters()||reviewMode())&&localUnsaved()){
      if(activeRemoteChange()&&taskMode()){if(!leave())return;}
      else try{await saveBeforeLeaving(owner);}catch(error){
        const conflict=error?.message===STALE_MESSAGE||error?.status===409&&error?.detail?.code==='conflict';
        if(conflict){if(!leave())return;}
        else if(!mayLeaveAfterSaveError(error))throw error;
      }
    }
    if(project!==owner||project.revision!==revision)throw new Error('目前草稿已變更，請重新從流程頁開啟');
    // 完整下載及解析成功後才交出原任務的編輯鎖，下載期間仍可能有新修改。
    const full=latest?await getArchive(latest.id):null;
    const restored=latest?restoreProject(full.project,{fromServer:true}):newProject(owner,{name:item.name});
    if(project!==owner||project.revision!==revision)throw new Error('目前草稿已變更，請重新從流程頁開啟');
    restored.archiveCampaignId=id;
    if(!latest&&item.pop_code)restored.posterCode=item.pop_code;
    if(latest){
      restored.parentArchiveId=latest.id;catchUpRevision(restored,full.version?.revision??latest.revision);
      setArchiveBase(id,full.version?.digest||latest.digest);
      setArchiveContent(id,full.version?.contentDigest);
    }else restored.campaign={name:item.name,start:item.start||'',end:item.end||'',stores:item.stores||''};
    remoteChange=null;renderRemoteChange();
    releaseEditLock();
    workflowLoadSeq.cancel();workflowItem=item;
    if(latest){
      invalidatePreview();project=restored;selected=null;selectedPicture=null;images.clear();
      lastArchived={owner:project,revision:project.revision,receipt:latest};refresh();queueSave(false);
      toast(`已開啟 ${item.code} ${item.name}`);
      // 由 A2 選出的 A3：第一次開啟時套用 A3 版式並重新排列（商品內容沿用已核對的 A2）。
      if(project.pendingTheme&&canEditPosters()){const theme=project.pendingTheme;delete project.pendingTheme;
        await measureAssets(project,project.nodes.filter(n=>n.type==='product').flatMap(n=>pictures(n).map(p=>p.productId)));
        const error=await applyRetailTheme(theme);toast(error||`已套用 A3 版式並排列 ${item.product_count} 件商品；商品內容已經採購核對，排版後可直接提交最終確認`);}
      // 之前的匯入沒有完成（海報仍沒有商品），或採購更新了活動表：開啟匹配對話框，不用另外找 Excel。
      if(sheetNeedsImport(item))reimportTaskSheet().catch(error=>toast(error.message));
    }else{
      // 舊項目已處理完畢。任務只存伺服器，不能再次保存舊項目或覆蓋自由編輯的本機草稿。
      openNewProjectInEditor(restored);
      // 按市場部活動提交的任務：先套用所選物料的版式及尺寸，再匯入活動表。
      // 選用了上傳底圖：直接開啟「全自動換商品」，已選好此底圖及採購的活動表，按底圖生成海報。
      const template=canEditPosters()?await templateMaterial(item):null;
      if(template)openTemplateMaterial(template);
      else if(item.material&&canEditPosters()){const error=await applyRetailTheme(item.material);if(error)toast(error);}
      // 沒有指定物料、商品超過 A3 的 10 格（改價表的大類別）：先換 A2 版式（18 格）再匯入。
      else if(item.product_count>10&&item.product_count<=18&&canEditPosters()){const error=await applyRetailTheme('a2');if(error)toast(error);}
      // 超過 18 件不能用一般匯入：直接開啟「全自動換商品」，已帶入此任務的活動表，只需選舊海報或底圖。
      if(template){/* 已開啟「全自動換商品」 */}
      else if(item.product_count>18){toast(`${item.code} 有 ${item.product_count} 件商品，請選擇舊海報或底圖；活動表已自動帶入`);posterAuto.open();}
      else{
        // 匯入採購提交的活動表：與手動「Excel 匯入」相同，市場部確認圖片匹配後生成草稿。
        const response=await fetch(`/api/workflow/${encodeURIComponent(id)}/sheet`);
        if(!response.ok)throw new Error('讀取活動表失敗');
        const blob=await response.blob(),file=new File([blob],item.sheet?.filename||'活動表.xlsx',{type:blob.type});
        pendingSheetStamp={campaign:id,stamp:item.sheet?.uploaded_at};
        const input=$('#campaign-upload'),files=new DataTransfer();files.items.add(file);input.files=files.files;input.dispatchEvent(new Event('change'));
        toast(`已建立 ${item.code} 的海報項目，請確認活動表的圖片匹配後生成草稿`);
      }
    }
  }catch(error){
    // 附上出錯位置（檔案:行號），方便回報；完整錯誤寫入瀏覽器主控台。
    console.error('[開啟流程項目]',error);
    const where=/\/src\/([\w-]+\.js):(\d+)/.exec(String(error?.stack||''));
    toast(`無法開啟流程項目：${error?.message||error||'未知錯誤'}${where?`（${where[1]}:${where[2]}）`:''}`);
  }
  await loadWorkflowItem();
}
async function editWorkflowCampaign(id){
  await openWorkflowCampaign(id);
}
window.posterStudio=Object.freeze({openCampaign:editWorkflowCampaign,refreshWorkflow:loadWorkflowItem,goStep,currentCampaign:()=>project?.archiveCampaignId||null,imageStats:()=>fabricEditor?.imageStats?.()||null});
