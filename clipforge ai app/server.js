import 'dotenv/config';
import express from 'express';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {createWriteStream,mkdirSync} from 'node:fs';
import {db,router,requireUser} from './accounts.js';
import videoRouter from './video.js';
import toolsRouter from './tools.js';
import socialRouter from './social.js';
const {PORT=3000,ACCESS_CODE='',OPENAI_API_KEY,ANTHROPIC_API_KEY,CLAUDE_MODEL='claude-sonnet-5-5',WHISPER_URL='https://api.openai.com/v1/audio/transcriptions'}=process.env;
const DATA=path.resolve('data');await fs.mkdir(DATA,{recursive:true});
const jobs=new Map();let active=0;
const app=express();app.set('trust proxy',1);app.use(router);app.use(express.json());app.use(videoRouter);app.use(toolsRouter);app.use(socialRouter);
const auth=requireUser;
const run=(cmd,args,cwd)=>new Promise((ok,no)=>{const p=spawn(cmd,args,{cwd});let err='';p.stderr.on('data',d=>err=(err+d).slice(-3000));p.on('error',no);p.on('close',c=>c?no(new Error(cmd+' failed: '+err.slice(-300))):ok())});
const ts=t=>{const h=Math.floor(t/3600),m=Math.floor(t%3600/60),s=Math.floor(t%60),ms=Math.floor(t%1*1000);const p=(n,l=2)=>String(n).padStart(l,'0');return `${p(h)}:${p(m)}:${p(s)},${p(ms,3)}`};

async function transcribe(file){
  if(!OPENAI_API_KEY)throw new Error('OPENAI_API_KEY is not set.');
  const fd=new FormData();fd.append('file',new Blob([await fs.readFile(file)]),'a.mp3');fd.append('model','whisper-1');fd.append('response_format','verbose_json');
  const r=await fetch(WHISPER_URL,{method:'POST',headers:{Authorization:'Bearer '+OPENAI_API_KEY},body:fd});
  if(!r.ok)throw new Error('Transcription failed ('+r.status+'). Audio over 25 MB is not supported.');
  return (await r.json()).segments.map(s=>({start:s.start,end:s.end,text:s.text.trim()}));
}
async function choose(segs,n,maxLen=120){
  if(!ANTHROPIC_API_KEY)throw new Error('ANTHROPIC_API_KEY is not set.');
  const text=segs.map(s=>`[${Math.floor(s.start)}] ${s.text}`).join('\n').slice(0,150000);
  const prompt=`You are a short-form video editor. From this transcript (seconds in brackets), choose the ${n} best self-contained moments for TikTok, Reels and Shorts. Each runs 20-${maxLen} seconds, starts at the beginning of a thought, ends at a natural stop, opens with a strong hook, and does not overlap another. Return ONLY a JSON array of {"start":number,"end":number,"title":string,"hook":string,"caption":string,"hashtags":string,"score":integer 1-100}.\n\n${text}`;
  const r=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'x-api-key':ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01','content-type':'application/json'},body:JSON.stringify({model:CLAUDE_MODEL,max_tokens:3000,messages:[{role:'user',content:prompt}]})});
  if(!r.ok)throw new Error('AI step failed ('+r.status+').');
  const t=(await r.json()).content[0].text;
  const arr=JSON.parse(t.slice(t.indexOf('['),t.lastIndexOf(']')+1));
  const end=segs.at(-1).end;
  return arr.filter(c=>c.end>c.start+10).map(c=>({...c,start:Math.max(0,c.start),end:Math.min(end,Math.min(c.end,c.start+maxLen))})).slice(0,n);
}
async function pipeline(job,url,count,layout){
  const dir=path.join(DATA,job.id);await fs.mkdir(dir,{recursive:true});
  const step=(s,p)=>{job.step=s;job.progress=p};
  try{
    step('Downloading video, up to 1080p',5);
    if(url)await run('yt-dlp',['-f','bv*[height<=1080]+ba/b[height<=1080]/b','--merge-output-format','mp4','--no-playlist','--max-filesize','2G','-o','src.%(ext)s',url],dir);
    step('Extracting audio',25);
    await run('ffmpeg',['-y','-i','src.mp4','-vn','-ac','1','-ar','16000','-b:a','32k','a.mp3'],dir);
    step('Transcribing speech',35);
    const segs=await transcribe(path.join(dir,'a.mp3'));
    if(!segs.length)throw new Error('No speech found in this video.');
    step('AI is choosing the best moments',55);
    const picks=await choose(segs,count,job.maxLen);
    for(let i=0;i<picks.length;i++){
      const c=picks[i];step(`Rendering clip ${i+1} of ${picks.length} at 1080x1920`,60+Math.round(38*i/picks.length));
      const srt=segs.filter(s=>s.end>c.start&&s.start<c.end).map((s,k)=>`${k+1}\n${ts(Math.max(0,s.start-c.start))} --> ${ts(Math.min(c.end,s.end)-c.start)}\n${s.text}\n`).join('\n');
      await fs.writeFile(path.join(dir,`c${i}.srt`),srt);
      const sub=`subtitles=c${i}.srt:force_style='FontName=DejaVu Sans,Bold=1,FontSize=11,Alignment=2,MarginV=45,Outline=3,PrimaryColour=&H00FFFFFF'`;
      const fc=layout==='fill'
        ?`[0:v]crop=ih*9/16:ih,scale=1080:1920:flags=lanczos,${sub}[v]`
        :`[0:v]split[a][b];[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=30:5[bg];[b]scale=1080:-2:flags=lanczos[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,${sub}[v]`;
      await run('ffmpeg',['-y','-ss',String(c.start),'-to',String(c.end),'-i','src.mp4','-filter_complex',fc,'-map','[v]','-map','0:a?','-c:v','libx264','-preset','medium','-crf','20','-pix_fmt','yuv420p','-c:a','aac','-b:a','160k','-movflags','+faststart',`clip${i+1}.mp4`],dir);
      job.clips.push({...c,file:`clip${i+1}.mp4`});
    }
    await fs.rm(path.join(dir,'src.mp4'),{force:true});
    db.prepare('update users set credits=max(0,credits-?) where id=?').run(job.clips.length,job.userId);
    job.status='done';step('Done',100);
  }catch(e){job.status='error';job.error=e.message}
  db.prepare('update jobs set status=? where id=?').run(job.status,job.id);
  await fs.writeFile(path.join(dir,'job.json'),JSON.stringify(job)).catch(()=>{});
  active--;
}
const owned=req=>/^[a-f0-9]{12}$/.test(req.params.id)&&db.prepare('select 1 x from jobs where id=? and user_id=?').get(req.params.id,req.user.id);
function begin(req,res,{url,upload,title}){
  const u=req.user,q=req.body||req.query;
  if(!u.verified)return res.status(403).json({error:'Verify your email first. Check your inbox for the link.'});
  
  if(!(q.rights===true||q.rights==='1'))return res.status(400).json({error:'Confirm you own this video or have permission to clip it.'});
  if(u.credits<1)return res.status(402).json({error:'No credits left. Upgrade to keep clipping.'});
  if(active>=2)return res.status(429).json({error:'Busy. Try again in a few minutes.'});
  const count=Math.min(8,u.credits,Math.max(1,+q.count||5)),layout=q.layout==='fill'?'fill':'fit';
  active++;const job={maxLen:[60,90,120].includes(+q.maxLen)?+q.maxLen:120,id:crypto.randomBytes(6).toString('hex'),userId:u.id,title,status:'running',step:'Starting',progress:0,clips:[]};
  jobs.set(job.id,job);db.prepare('insert into jobs values(?,?,?,?,?)').run(job.id,u.id,title,'running',Date.now());
  const dir=path.join(DATA,job.id);mkdirSync(dir,{recursive:true});
  if(!upload){pipeline(job,url,count,layout);return res.json({id:job.id})}
  const ws=createWriteStream(path.join(dir,'src.mp4'));req.pipe(ws);
  ws.on('finish',()=>pipeline(job,null,count,layout));
  ws.on('error',()=>{job.status='error';job.error='Upload failed.';active--});
  res.json({id:job.id});
}
app.post('/api/jobs',auth,(req,res)=>{const url=(req.body||{}).url||'';
  if(!/^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//.test(url))return res.status(400).json({error:'Paste a youtube.com or youtu.be link.'});
  begin(req,res,{url,title:url.slice(0,120)})});
app.post('/api/upload',auth,(req,res)=>{if((+req.get('content-length')||0)>2e9)return res.status(413).json({error:'Files over 2 GB are not supported.'});
  begin(req,res,{upload:true,title:String(req.query.name||'Upload').slice(0,120)})});
app.get('/api/jobs',auth,(req,res)=>res.json(db.prepare('select id,title,status,created from jobs where user_id=? order by created desc limit 20').all(req.user.id)));
app.get('/api/jobs/:id',auth,async(req,res)=>{if(!owned(req))return res.sendStatus(404);let j=jobs.get(req.params.id);
  if(!j)try{j=JSON.parse(await fs.readFile(path.join(DATA,req.params.id,'job.json')))}catch{return res.status(404).json({error:'This project expired or is missing.'})}
  res.json(j)});
app.get('/files/:id/:name',auth,(req,res)=>{const {id,name}=req.params;
  if(!owned(req)||!/^clip\d+\.mp4$/.test(name))return res.sendStatus(404);
  res.sendFile(path.join(DATA,id,name),e=>e&&!res.headersSent&&res.sendStatus(404))});

// Owner-only administration API. Set ADMIN_EMAIL in the deployment environment.
const isAdmin=(req,res,next)=>{
  if(!req.user || !process.env.ADMIN_EMAIL || req.user.email!==process.env.ADMIN_EMAIL.toLowerCase())
    return res.status(403).json({error:'Admin access only.'});
  next();
};
app.get('/api/admin/overview',auth,isAdmin,(req,res)=>{
  const users=db.prepare('select id,email,plan,credits,verified,created from users order by created desc limit 250').all();
  const counts=db.prepare("select count(*) total, sum(case when plan='pro' then 1 else 0 end) pro from users").get();
  const jobsCount=db.prepare('select count(*) total from jobs').get().total;
  const videosCount=db.prepare('select count(*) total from videos').get().total;
  res.json({counts:{users:counts.total||0,pro:counts.pro||0,jobs:jobsCount||0,videos:videosCount||0},users,
    features:{clipMaker:!!process.env.OPENAI_API_KEY&&!!process.env.ANTHROPIC_API_KEY,
      transcription:!!process.env.OPENAI_API_KEY,promptAI:!!process.env.ANTHROPIC_API_KEY,
      textToVideo:!!process.env.REPLICATE_API_TOKEN&&!!process.env.VIDEO_MODEL,
      youtube:!!process.env.GOOGLE_CLIENT_ID&&!!process.env.GOOGLE_CLIENT_SECRET,
      instagram:!!process.env.IG_APP_ID&&!!process.env.IG_APP_SECRET,
      email:!!process.env.RESEND_API_KEY,payments:!!process.env.STRIPE_SECRET_KEY&&!!process.env.STRIPE_PRICE_ID}});
});
app.patch('/api/admin/users/:id',auth,isAdmin,(req,res)=>{
  const id=Number(req.params.id),b=req.body||{},u=db.prepare('select id,email from users where id=?').get(id);
  if(!u)return res.status(404).json({error:'User not found.'});
  if(u.email===process.env.ADMIN_EMAIL.toLowerCase())return res.status(400).json({error:'Owner account cannot be edited here.'});
  const sets=[],vals=[];
  if(b.credits!==undefined){const n=Number(b.credits);if(!Number.isInteger(n)||n<0||n>100000)return res.status(400).json({error:'Credits must be a whole number from 0 to 100000.'});sets.push('credits=?');vals.push(n)}
  if(b.plan!==undefined){if(!['free','pro'].includes(b.plan))return res.status(400).json({error:'Plan must be free or pro.'});sets.push('plan=?');vals.push(b.plan)}
  if(!sets.length)return res.status(400).json({error:'No valid changes supplied.'});
  vals.push(id);db.prepare(`update users set ${sets.join(',')} where id=?`).run(...vals);
  res.json(db.prepare('select id,email,plan,credits,verified,created from users where id=?').get(id));
});

app.use(express.static('public'));
setInterval(async()=>{for(const d of await fs.readdir(DATA)){const p=path.join(DATA,d);if(Date.now()-(await fs.stat(p)).mtimeMs>864e5){await fs.rm(p,{recursive:true,force:true});jobs.delete(d)}}},36e5);
app.listen(PORT,()=>console.log('ClipForge on :'+PORT));
