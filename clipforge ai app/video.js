import express from 'express';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {db,requireUser} from './accounts.js';
const {REPLICATE_API_TOKEN,VIDEO_MODEL,VIDEO_COST='1',VIDEO_EXTRA_INPUT='{}',VIDEO_SEND_ASPECT='0',ANTHROPIC_API_KEY,CLAUDE_MODEL='claude-sonnet-5-5'}=process.env;
const DATA=path.resolve('data'),vids=new Map(),SIZES={'9:16':[1080,1920],'16:9':[1920,1080],'1:1':[1080,1080]};
let active=0;
db.exec(`create table if not exists videos(id text primary key,user_id integer,prompt text,status text,created integer);`);
const run=(cmd,args,cwd)=>new Promise((ok,no)=>{const p=spawn(cmd,args,{cwd});let e='';p.stderr.on('data',d=>e=(e+d).slice(-2000));p.on('error',no);p.on('close',c=>c?no(new Error('Video processing failed.')):ok())});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const rp=(url,opt={})=>fetch(url,{...opt,headers:{Authorization:'Bearer '+REPLICATE_API_TOKEN,'content-type':'application/json'}});
const LENGTHS=[5,15,30,60,120],SCENE=Math.max(2,+(process.env.VIDEO_SCENE_SECONDS||5));
async function planScenes(prompt,n){
  if(n===1)return [prompt];
  if(!ANTHROPIC_API_KEY)throw new Error('Long videos need ANTHROPIC_API_KEY to plan the scenes.');
  const r=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'x-api-key':ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01','content-type':'application/json'},body:JSON.stringify({model:CLAUDE_MODEL,max_tokens:6000,messages:[{role:'user',content:`Turn this idea into a story of exactly ${n} consecutive scenes for a text-to-video model. Each scene is one self-contained prompt of 40-70 words (subject, action, camera, lighting). Repeat the same character descriptions, setting and visual style in every scene so they look consistent. Return ONLY a JSON array of ${n} strings.\n\nIdea: ${prompt}`}]})});
  if(!r.ok)throw new Error('Scene planning failed. Try again.');
  const t=(await r.json()).content[0].text;
  try{const a=JSON.parse(t.slice(t.indexOf('['),t.lastIndexOf(']')+1));if(Array.isArray(a)&&a.length===n)return a.map(String)}catch{}
  return Array.from({length:n},(_,k)=>`Scene ${k+1} of ${n}: ${prompt}`);
}
async function oneScene(prompt,aspect,k,dir){
  const input={prompt,...(VIDEO_SEND_ASPECT==='1'?{aspect_ratio:aspect}:{}),...JSON.parse(VIDEO_EXTRA_INPUT)};
  for(let attempt=0;attempt<2;attempt++){
    const r=await rp(`https://api.replicate.com/v1/models/${VIDEO_MODEL}/predictions`,{method:'POST',body:JSON.stringify({input})});
    if(!r.ok)throw new Error('The video AI rejected the request ('+r.status+'). Check VIDEO_MODEL and VIDEO_EXTRA_INPUT.');
    let pred=await r.json();
    for(let i=0;i<150&&!['succeeded','failed','canceled'].includes(pred.status);i++){await sleep(4000);pred=await (await rp(pred.urls.get)).json()}
    if(pred.status!=='succeeded')continue;
    const out=Array.isArray(pred.output)?pred.output[0]:pred.output,[w,h]=SIZES[aspect];
    await fs.writeFile(path.join(dir,`raw${k}.mp4`),Buffer.from(await (await fetch(out)).arrayBuffer()));
    await run('ffmpeg',['-y','-i',`raw${k}.mp4`,'-vf',`scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h},fps=30`,'-an','-c:v','libx264','-preset','medium','-crf','18','-pix_fmt','yuv420p',`seg${k}.mp4`],dir);
    await fs.rm(path.join(dir,`raw${k}.mp4`),{force:true});return;
  }
  throw new Error(`Scene ${k+1} could not be generated. No credits were charged. Try a different prompt.`);
}
async function generate(v,prompt,aspect,scenes){
  const dir=path.join(DATA,v.id),set=(s,p)=>{v.step=s;v.progress=p};
  try{
    set(scenes>1?`Planning ${scenes} scenes`:'Sending your idea to the video AI',3);
    const plan=await planScenes(prompt,scenes);let done=0,next=0;
    const worker=async()=>{while(next<scenes){const k=next++;await oneScene(plan[k],aspect,k,dir);done++;set(`AI is generating scene ${done} of ${scenes} (long videos take a while)`,5+Math.round(85*done/scenes))}};
    await Promise.all(Array.from({length:Math.min(3,scenes)},worker));
    set('Joining scenes into one 1080p video',93);
    await fs.writeFile(path.join(dir,'list.txt'),Array.from({length:scenes},(_,k)=>`file 'seg${k}.mp4'`).join('\n'));
    await run('ffmpeg',['-y','-f','concat','-safe','0','-i','list.txt','-c','copy','-movflags','+faststart','video.mp4'],dir);
    for(let k=0;k<scenes;k++)await fs.rm(path.join(dir,`seg${k}.mp4`),{force:true});
    db.prepare('update users set credits=max(0,credits-?) where id=?').run(+VIDEO_COST*scenes,v.userId);
    v.status='done';set('Done',100);
  }catch(e){v.status='error';v.error=e.message}
  db.prepare('update videos set status=? where id=?').run(v.status,v.id);
  await fs.writeFile(path.join(dir,'video.json'),JSON.stringify(v)).catch(()=>{});
  active--;
}
const router=express.Router();
const owned=req=>/^[a-f0-9]{12}$/.test(req.params.id)&&db.prepare('select 1 x from videos where id=? and user_id=?').get(req.params.id,req.user.id);
router.post('/api/video/enhance',requireUser,async(req,res)=>{
  const idea=String((req.body||{}).idea||'').slice(0,500);
  if(idea.length<3)return res.status(400).json({error:'Describe your idea first.'});
  if(!ANTHROPIC_API_KEY)return res.status(503).json({error:'AI prompt helper is not set up.'});
  const r=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'x-api-key':ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01','content-type':'application/json'},body:JSON.stringify({model:CLAUDE_MODEL,max_tokens:400,messages:[{role:'user',content:'Rewrite this idea as one detailed text-to-video prompt (60-90 words): subject, setting, action, camera movement, lighting, mood, visual style. Return only the prompt.\n\nIdea: '+idea}]})});
  if(!r.ok)return res.status(502).json({error:'The prompt helper failed. Try again.'});
  res.json({prompt:(await r.json()).content[0].text.trim()})});
router.post('/api/video',requireUser,async(req,res)=>{
  if(!req.user.verified)return res.status(403).json({error:'Verify your email first. Check your inbox for the link.'});
  const b=req.body||{},prompt=String(b.prompt||'').trim(),aspect=SIZES[b.aspect]?b.aspect:'9:16';
  const length=LENGTHS.includes(+b.length)?+b.length:SCENE,scenes=Math.min(24,Math.max(1,Math.ceil(length/SCENE))),cost=+VIDEO_COST*scenes;
  if(!REPLICATE_API_TOKEN||!VIDEO_MODEL)return res.status(503).json({error:'AI video is not set up on this server yet.'});
  if(prompt.length<5||prompt.length>1000)return res.status(400).json({error:'Write a prompt between 5 and 1000 characters.'});
  if(req.user.credits<cost)return res.status(402).json({error:`This video costs ${cost} credits. You have ${req.user.credits}. Upgrade for more.`});
  if(active>=3)return res.status(429).json({error:'Busy. Try again in a few minutes.'});
  active++;const v={id:crypto.randomBytes(6).toString('hex'),userId:req.user.id,prompt,aspect,status:'running',step:'Starting',progress:0};
  vids.set(v.id,v);await fs.mkdir(path.join(DATA,v.id),{recursive:true});
  db.prepare('insert into videos values(?,?,?,?,?)').run(v.id,v.userId,prompt.slice(0,200),'running',Date.now());
  generate(v,prompt,aspect,scenes);res.json({id:v.id})});
router.get('/api/video/config',requireUser,(req,res)=>res.json({cost:+VIDEO_COST,scene:SCENE}));
router.get('/api/video',requireUser,(req,res)=>res.json(db.prepare('select id,prompt,status,created from videos where user_id=? order by created desc limit 20').all(req.user.id)));
router.get('/api/video/:id',requireUser,async(req,res)=>{if(!owned(req))return res.sendStatus(404);let v=vids.get(req.params.id);
  if(!v)try{v=JSON.parse(await fs.readFile(path.join(DATA,req.params.id,'video.json')))}catch{return res.status(404).json({error:'This video expired or is missing.'})}
  res.json(v)});
router.get('/vfiles/:id/video.mp4',requireUser,(req,res)=>{if(!owned(req))return res.sendStatus(404);
  res.sendFile(path.join(DATA,req.params.id,'video.mp4'),e=>e&&!res.headersSent&&res.sendStatus(404))});
export default router;
