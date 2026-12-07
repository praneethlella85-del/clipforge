import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {db,requireUser} from './accounts.js';
const {BASE_URL='http://localhost:3000',GOOGLE_CLIENT_ID,GOOGLE_CLIENT_SECRET,IG_APP_ID,IG_APP_SECRET,TOKEN_KEY,IG_GRAPH_VERSION='v21.0'}=process.env;
const DATA=path.resolve('data'),KEY=TOKEN_KEY?crypto.createHash('sha256').update(TOKEN_KEY).digest():null;
const YT=!!(KEY&&GOOGLE_CLIENT_ID&&GOOGLE_CLIENT_SECRET),IG=!!(KEY&&IG_APP_ID&&IG_APP_SECRET);
db.exec('create table if not exists connections(user_id integer,provider text,account_id text,account_name text,access text,refresh text,expires integer,primary key(user_id,provider))');
const enc=s=>{const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',KEY,iv),b=Buffer.concat([c.update(s,'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),b]).toString('base64')};
const dec=s=>{const b=Buffer.from(s,'base64'),d=crypto.createDecipheriv('aes-256-gcm',KEY,b.subarray(0,12));d.setAuthTag(b.subarray(12,28));return Buffer.concat([d.update(b.subarray(28)),d.final()]).toString('utf8')};
const sign=s=>crypto.createHmac('sha256',KEY).update(s).digest('hex');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const save=(uid,provider,id,name,access,refresh,exp)=>db.prepare('insert into connections values(?,?,?,?,?,?,?) on conflict(user_id,provider) do update set account_id=excluded.account_id,account_name=excluded.account_name,access=excluded.access,refresh=coalesce(excluded.refresh,connections.refresh),expires=excluded.expires').run(uid,provider,id,name,enc(access),refresh?enc(refresh):null,exp);
const states=new Map(),pubs=new Map();
const router=express.Router();
const redirect=p=>`${BASE_URL}/auth/${p}/callback`;
router.get('/auth/:p',requireUser,(req,res)=>{
  const p=req.params.p,st=crypto.randomBytes(16).toString('hex');
  if(!(p==='youtube'?YT:p==='instagram'?IG:false))return res.redirect('/accounts.html?error=notconfigured');
  states.set(st,{uid:req.user.id,p});setTimeout(()=>states.delete(st),6e5);
  res.redirect(p==='youtube'
    ?'https://accounts.google.com/o/oauth2/v2/auth?'+new URLSearchParams({client_id:GOOGLE_CLIENT_ID,redirect_uri:redirect(p),response_type:'code',access_type:'offline',prompt:'consent',scope:'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',state:st})
    :'https://www.instagram.com/oauth/authorize?'+new URLSearchParams({client_id:IG_APP_ID,redirect_uri:redirect(p),response_type:'code',scope:'instagram_business_basic,instagram_business_content_publish',state:st}));
});
const take=req=>{const k=String(req.query.state||''),s=states.get(k);states.delete(k);return s};
router.get('/auth/youtube/callback',async(req,res)=>{
  const s=take(req);if(!s||s.p!=='youtube'||!req.query.code)return res.redirect('/accounts.html?error=failed');
  try{
    const t=await (await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({code:String(req.query.code),client_id:GOOGLE_CLIENT_ID,client_secret:GOOGLE_CLIENT_SECRET,redirect_uri:redirect('youtube'),grant_type:'authorization_code'})})).json();
    const ch=await (await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',{headers:{Authorization:'Bearer '+t.access_token}})).json();
    const c=ch.items&&ch.items[0];if(!t.access_token||!c)return res.redirect('/accounts.html?error=nochannel');
    save(s.uid,'youtube',c.id,c.snippet.title,t.access_token,t.refresh_token,Date.now()+t.expires_in*1000);res.redirect('/accounts.html?connected=youtube');
  }catch{res.redirect('/accounts.html?error=failed')}});
router.get('/auth/instagram/callback',async(req,res)=>{
  const s=take(req);if(!s||s.p!=='instagram'||!req.query.code)return res.redirect('/accounts.html?error=failed');
  try{
    const t=await (await fetch('https://api.instagram.com/oauth/access_token',{method:'POST',body:new URLSearchParams({client_id:IG_APP_ID,client_secret:IG_APP_SECRET,grant_type:'authorization_code',redirect_uri:redirect('instagram'),code:String(req.query.code)})})).json();
    const l=await (await fetch(`https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${IG_APP_SECRET}&access_token=${t.access_token}`)).json();
    const me=await (await fetch(`https://graph.instagram.com/${IG_GRAPH_VERSION}/me?fields=user_id,username&access_token=${l.access_token}`)).json();
    if(!l.access_token||!me.username)return res.redirect('/accounts.html?error=failed');
    save(s.uid,'instagram',String(me.user_id||t.user_id),me.username,l.access_token,null,Date.now()+(l.expires_in||5184000)*1000);res.redirect('/accounts.html?connected=instagram');
  }catch{res.redirect('/accounts.html?error=failed')}});
async function access(row){
  const tok=dec(row.access);
  if(row.provider==='youtube'){
    if(row.expires>Date.now()+3e5)return tok;
    if(!row.refresh)throw new Error('YouTube access expired. Reconnect your account.');
    const t=await (await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({client_id:GOOGLE_CLIENT_ID,client_secret:GOOGLE_CLIENT_SECRET,refresh_token:dec(row.refresh),grant_type:'refresh_token'})})).json();
    if(!t.access_token)throw new Error('YouTube access expired. Reconnect your account.');
    save(row.user_id,'youtube',row.account_id,row.account_name,t.access_token,null,Date.now()+t.expires_in*1000);return t.access_token}
  if(row.expires>Date.now()+6048e5)return tok;
  try{const t=await (await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${tok}`)).json();
    if(t.access_token){save(row.user_id,'instagram',row.account_id,row.account_name,t.access_token,null,Date.now()+t.expires_in*1000);return t.access_token}}catch{}
  if(row.expires<Date.now())throw new Error('Instagram access expired. Reconnect your account.');return tok}
async function postYouTube(row,file,o){
  const tok=await access(row),buf=await fs.readFile(file);
  const meta={snippet:{title:o.title,description:(o.caption+(o.shorts?'\n\n#Shorts':'')).slice(0,4900),categoryId:'22'},status:{privacyStatus:o.privacy,selfDeclaredMadeForKids:false}};
  const init=await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',{method:'POST',headers:{Authorization:'Bearer '+tok,'content-type':'application/json; charset=UTF-8','X-Upload-Content-Type':'video/mp4','X-Upload-Content-Length':String(buf.length)},body:JSON.stringify(meta)});
  if(!init.ok)throw new Error(init.status===403?'YouTube refused the upload (quota or permissions). Check your Google project settings.':'YouTube upload could not start.');
  const up=await fetch(init.headers.get('location'),{method:'PUT',headers:{'content-type':'video/mp4','content-length':String(buf.length)},body:buf});
  if(!up.ok)throw new Error('YouTube upload failed. Try again.');
  return 'https://youtu.be/'+(await up.json()).id}
async function postInstagram(row,id,name,o){
  if(!BASE_URL.startsWith('https'))throw new Error('Instagram needs the site to run on a public https address.');
  const tok=await access(row),exp=Date.now()+36e5,G=`https://graph.instagram.com/${IG_GRAPH_VERSION}`;
  const c=await (await fetch(`${G}/${row.account_id}/media`,{method:'POST',body:new URLSearchParams({media_type:'REELS',video_url:`${BASE_URL}/pub/${id}/${name}?exp=${exp}&sig=${sign(`${id}/${name}/${exp}`)}`,caption:o.caption.slice(0,2200),access_token:tok})})).json();
  if(!c.id)throw new Error('Instagram rejected the video. The account must be a Business or Creator account.');
  for(let i=0;;i++){await sleep(5000);const s=await (await fetch(`${G}/${c.id}?fields=status_code&access_token=${tok}`)).json();
    if(s.status_code==='FINISHED')break;if(s.status_code==='ERROR'||s.status_code==='EXPIRED')throw new Error('Instagram could not process this video.');if(i>=60)throw new Error('Instagram took too long. Try again.')}
  const p=await (await fetch(`${G}/${row.account_id}/media_publish`,{method:'POST',body:new URLSearchParams({creation_id:c.id,access_token:tok})})).json();
  if(!p.id)throw new Error('Instagram could not publish this video. Try again.');
  const pm=await (await fetch(`${G}/${p.id}?fields=permalink&access_token=${tok}`)).json().catch(()=>({}));return pm.permalink||null}
router.get('/pub/:id/:name',(req,res)=>{const {id,name}=req.params,{exp,sig}=req.query;
  if(!KEY||!/^[a-f0-9]{12}$/.test(id)||!/^(clip\d+|video)\.mp4$/.test(name)||!(+exp>Date.now())||String(sig).length!==64||!crypto.timingSafeEqual(Buffer.from(String(sig)),Buffer.from(sign(`${id}/${name}/${exp}`))))return res.sendStatus(403);
  res.sendFile(path.join(DATA,id,name),e=>e&&!res.headersSent&&res.sendStatus(404))});
router.get('/api/social',requireUser,(req,res)=>res.json({configured:{youtube:YT,instagram:IG},connections:db.prepare('select provider,account_name from connections where user_id=?').all(req.user.id)}));
router.delete('/api/social/:p',requireUser,(req,res)=>{db.prepare('delete from connections where user_id=? and provider=?').run(req.user.id,req.params.p);res.json({})});
router.post('/api/publish',requireUser,(req,res)=>{
  const b=req.body||{},{kind,id,provider}=b;
  if(!/^[a-f0-9]{12}$/.test(id||'')||!['clip','video'].includes(kind)||!['youtube','instagram'].includes(provider))return res.status(400).json({error:'Bad request.'});
  const name=kind==='video'?'video.mp4':String(b.file||'');
  const own=db.prepare(kind==='clip'?'select 1 x from jobs where id=? and user_id=?':'select 1 x from videos where id=? and user_id=?').get(id,req.user.id);
  if(!own||!(kind==='video'||/^clip\d+\.mp4$/.test(name)))return res.status(404).json({error:'Video not found.'});
  const row=db.prepare('select * from connections where user_id=? and provider=?').get(req.user.id,provider);
  if(!row)return res.status(400).json({error:`Connect your ${provider==='youtube'?'YouTube':'Instagram'} account first on the Accounts page.`});
  const o={title:String(b.title||'My video').slice(0,100),caption:String(b.caption||'').slice(0,4500),privacy:['private','unlisted','public'].includes(b.privacy)?b.privacy:'private',shorts:kind==='clip'};
  const job={userId:req.user.id,status:'running'},pid=crypto.randomBytes(6).toString('hex');pubs.set(pid,job);
  (provider==='youtube'?postYouTube(row,path.join(DATA,id,name),o):postInstagram(row,id,name,o)).then(u=>{job.status='done';job.url=u}).catch(e=>{job.status='error';job.error=e.message||'Posting failed.'});
  res.json({id:pid})});
router.get('/api/publish/:id',requireUser,(req,res)=>{const j=pubs.get(req.params.id);j&&j.userId===req.user.id?res.json({status:j.status,url:j.url,error:j.error}):res.sendStatus(404)});
export default router;
