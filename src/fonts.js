// 設計師字體（assets/fonts，見 styles.css @font-face）。@font-face 只在用到時才下載，
// 生成或匯出前必須確保已載入，否則量度及繪製會用到後備字體。
export const POSTER_FONTS=['700 100px "MHeiHK-Bold"','800 100px "MHeiHK-Xbold"','800 100px "URW DIN Arabic Cond"'];
let loading=null;
export function loadPosterFonts(){
 if(!globalThis.document?.fonts)return Promise.resolve();
 loading??=Promise.all(POSTER_FONTS.map(font=>document.fonts.load(font,'平均每件$0123456789./–').catch(()=>[]))).then(()=>{});
 return loading;
}
