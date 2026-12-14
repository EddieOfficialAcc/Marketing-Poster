import test from 'node:test';
import assert from 'node:assert/strict';
import {afterLogin} from '../src/login.js';

// 登入後回到原本要開的頁面（伺服器在原網址顯示登入頁；session 過期則由 /login.html?next= 帶回）。
test('login returns to the page that asked for it',()=>{
 const at=url=>{const u=new URL(url,'https://poster.example');return afterLogin({pathname:u.pathname,search:u.search,hash:u.hash});};
 assert.equal(at('/index.html?campaign=QA'),'/index.html?campaign=QA');
 assert.equal(at('/#task=abc'),'/#task=abc');
 assert.equal(at('/'),'/#tasks');
 assert.equal(at('/login.html?next='+encodeURIComponent('/index.html?campaign=QA#edit')),'/index.html?campaign=QA#edit');
 assert.equal(at('/login.html'),'/#tasks');
 for(const bad of ['//evil.example/','https://evil.example/','/\\evil.example','/login.html?next=/'])assert.equal(at('/login.html?next='+encodeURIComponent(bad)),'/#tasks');   // 只回本站
});
