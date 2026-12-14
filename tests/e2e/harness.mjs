// 端到端測試的環境：臨時資料夾的後端（uvicorn）、與 nginx 相同路徑的靜態伺服器（/api 轉交後端），以及本機 Chrome。
// 只在本機（127.0.0.1）運行，用測試產生的管理員帳號；不連接正式伺服器。
import {spawn} from 'node:child_process';
import {createServer,request} from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,extname,resolve,dirname} from 'node:path';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import net from 'node:net';

export const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const TYPES={'.html':'text/html; charset=utf-8','.js':'application/javascript','.mjs':'application/javascript','.css':'text/css',
 '.png':'image/png','.jpg':'image/jpeg','.json':'application/json','.svg':'image/svg+xml','.ttf':'font/ttf','.otf':'font/otf','.woff2':'font/woff2'};
const CHROME=['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/google-chrome','/usr/bin/chromium'];

const freePort=()=>new Promise((ok,fail)=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const {port}=s.address();s.close(()=>ok(port));});s.on('error',fail);});

async function waitFor(url,ms=60000){
 const until=Date.now()+ms;
 while(Date.now()<until){try{if((await fetch(url)).ok)return;}catch{/* 尚未啟動 */}await new Promise(r=>setTimeout(r,300));}
 throw new Error(`服務沒有啟動：${url}`);
}

function staticServer(apiPort){
 return createServer(async(req,res)=>{
  const url=new URL(req.url,'http://local');
  if(url.pathname.startsWith('/api/')){                       // 與 nginx 相同：/api 交後端，保留原本的 Host（後端按此核對來源）
   const upstream=request({host:'127.0.0.1',port:apiPort,path:req.url,method:req.method,headers:req.headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});
   upstream.on('error',error=>{res.writeHead(502);res.end(String(error));});
   req.pipe(upstream);
   return;
  }
  const path=url.pathname==='/'?'/index.html':decodeURIComponent(url.pathname);
  const file=join(ROOT,path);
  if(!file.startsWith(ROOT)||!existsSync(file)){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'content-type':TYPES[extname(file)]||'application/octet-stream','cache-control':'no-store'});
  res.end(await readFile(file));
 });
}

export async function startStack(){
 const data=await mkdtemp(join(tmpdir(),'poster-e2e-'));
 const password=randomBytes(18).toString('base64url');      // 每次測試另行產生，只存在本機測試環境
 const apiPort=await freePort(),webPort=await freePort();
 const python=process.env.PYTHON||'python3';
 const api=spawn(python,['-m','uvicorn','backend.app:app','--host','127.0.0.1','--port',String(apiPort),'--log-level','warning'],
  {cwd:ROOT,env:{...process.env,POSTER_DATA_DIR:data,ADMIN_USERNAME:'admin',ADMIN_PASSWORD:password,COOKIE_SECURE:'false',SMTP_HOST:'',MSSQL_HOST:''},stdio:['ignore','inherit','inherit']});
 const web=staticServer(apiPort);await new Promise(ok=>web.listen(webPort,'127.0.0.1',ok));
 await waitFor(`http://127.0.0.1:${apiPort}/api/health`);
 const {chromium}=await import('playwright-core');
 const executablePath=process.env.CHROME_PATH||CHROME.find(existsSync);
 if(!executablePath)throw new Error('找不到 Chrome：請安裝 Google Chrome 或設定 CHROME_PATH');
 const browser=await chromium.launch({executablePath,headless:true});
 const base=`http://127.0.0.1:${webPort}`;
 return {base,browser,password,data,
  async stop(){await browser.close().catch(()=>{});api.kill();web.close();await rm(data,{recursive:true,force:true});}};
}

// 每個頁面：記下頁面錯誤、主控台錯誤、崩潰（crash）及失敗的請求，測試結束時一併檢查。
export function watch(page){
 const problems=[];
 page.on('pageerror',e=>problems.push(`頁面錯誤：${e.message}`));
 page.on('console',m=>{if(m.type()==='error'&&!/Failed to load resource/.test(m.text()))problems.push(`主控台：${m.text()}`);});
 page.on('crash',()=>problems.push('頁面崩潰（crash）'));
 page.on('response',r=>{if(r.status()>=500)problems.push(`伺服器錯誤 ${r.status()}：${r.url()}`);});
 return problems;
}

export async function login(page,base,password){
 await page.goto(`${base}/login.html`);
 await page.fill('#username','admin');
 await page.fill('#password',password);
 await Promise.all([page.waitForURL(url=>!url.pathname.endsWith('/login.html')),page.click('#login-submit')]);
}
