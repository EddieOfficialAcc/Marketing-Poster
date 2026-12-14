import test from 'node:test';
import assert from 'node:assert/strict';
import {buildPosterPdf,PAPERS,PRINT_MARGIN_MM} from '../src/print-pdf.js';
// Minimal JPEG: SOI + SOF0 (3508×4961) + EOI; the builder only reads the SOF header.
const jpeg=new Uint8Array([0xff,0xd8,0xff,0xc0,0,17,8,0x13,0x61,0x0d,0xb4,3,1,0x22,0,2,0x11,1,3,0x11,1,0xff,0xd9]);
const text=async blob=>new TextDecoder('latin1').decode(new Uint8Array(await blob.arrayBuffer()));
const placement=pdf=>/q ([\d. ]+) cm/.exec(pdf)[1].split(' ').map(n=>Number(n)*25.4/72);
const media=pdf=>/\/MediaBox \[([^\]]+)\]/.exec(pdf)[1].split(' ').map(n=>Number(n)*25.4/72);
test('A3 poster downloads as an A4 page, shrunk inside the printer margin',async()=>{
 const pdf=await text(buildPosterPdf(jpeg,297,420,0,PAPERS.a4));
 const [,,pw,ph]=media(pdf);
 assert.ok(Math.abs(pw-210)<.01&&Math.abs(ph-297)<.01);
 assert.match(pdf,/\/Width 3508 \/Height 4961/);
 assert.deepEqual(PRINT_MARGIN_MM,{x:4,y:7});
 const [w,,,h,x,y]=placement(pdf);
 assert.ok(x>=3.99&&y>=6.99&&x+w<=206.01&&y+h<=290.01&&Math.abs(x-(210-w)/2)<.01&&Math.abs(y-(297-h)/2)<.01);
});
test('original-size A3 PDF keeps 4 mm left/right and at least 7 mm top/bottom',async()=>{
 const pdf=await text(buildPosterPdf(jpeg,297,420));
 const [,,pw,ph]=media(pdf);
 assert.ok(Math.abs(pw-297)<.01&&Math.abs(ph-420)<.01);
 const [w,,,h,x,y]=placement(pdf);
 assert.ok(Math.abs(h-406)<.05&&Math.abs(y-7)<.01&&x>=3.99&&x+w<=293.01);
});
test('margin can be turned off, bleed is refused with a margin, and an oversized margin is refused',async()=>{
 const [w,,,h,x,y]=placement(await text(buildPosterPdf(jpeg,297,420,0,null,null)));
 assert.ok(Math.abs(w-297)<.01&&Math.abs(h-420)<.01&&x===0&&y===0);
 assert.throws(()=>buildPosterPdf(jpeg,297,420,3,PAPERS.a4,null));
 assert.throws(()=>buildPosterPdf(jpeg,297,420,3));
 assert.doesNotThrow(()=>buildPosterPdf(jpeg,297,420,3,null,null));
 assert.throws(()=>buildPosterPdf(jpeg,297,420,0,PAPERS.a4,{x:120,y:7}));
});
test('a tiny original-size page shrinks its margins instead of flipping the poster',async()=>{
 // 200×200 px @ 600 DPI＝8.47 mm：固定上下 14 mm 白框會令縮放為負（圖片倒轉 180°）；原尺寸頁面的白框按頁面比例縮小。
 const side=200*25.4/600,pdf=await text(buildPosterPdf(jpeg,side,side));
 const [,,pw,ph]=media(pdf),[w,b,c,h,x,y]=placement(pdf);
 assert.ok(Math.abs(pw-side)<.01&&Math.abs(ph-side)<.01);
 assert.ok(w>0&&h>0&&b===0&&c===0&&x>=0&&y>=0&&x+w<=side+.01&&y+h<=side+.01);
 assert.ok(h>=side*.9-.01);                                                     // 每邊最多 5% 白框
});
