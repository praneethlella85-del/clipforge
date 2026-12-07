import express from 'express';
import {spawn} from 'node:child_process';
import {createWriteStream,mkdirSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {db,requireUser} from './accounts.js';
const {OPENAI_API_KEY,WHISPER_URL='https://api.openai.com/v1/audio/transcriptions'}=process.env;
const DATA=path.resolve('data'),jobs=new Map();let active=0;
const run=(cmd,args,cwd)=>new Promise((ok,no)=>{const p=spawn(cmd,args,{cwd});let e='';p.stderr.on('data',d=>e=(e+d).slice(-2000));p.on('error',no);p.on('close',c=>c?no(new Error('This file could not be processed. Try another video.')):ok())});
const ts=t=>{const p=(n,l=2)=>String(Math.floor(n)).padStart(l,'0');return `${p(t/3600)}:${p(t%3600/60)}:${p(t%60)},${p(t%1*1000,3)}`};
const num=(v,d=0)=>(v!==undefined&&v!==''&&Number.isFinite(+v))?String(+v):String(d);
const V=['-c:v','libx264','-preset','medium','-crf','20','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart'];
const blur=(w,h)=>`[0:v]split[a][b];[a]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=30:5[bg];[b]scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2[v]`;
const fit=(w,h)=>async d=>{await run('ffmpeg',['-y','-i','src','-filter_complex',blur(w,h),'-map','[v]','-map','0:a?',...V,'out.mp4'],d);return 'out.mp4'};
async function srt(d){
  if(!OPENAI_API_KEY)throw new Error('AI captions are not set up on this server.');
  await run('ffmpeg',['-y','-i','src','-vn','-ac','1','-ar','16000','-b:a','32k','a.mp3'],d);
  const fd=new FormData();fd.append('file',new Blob([await fs.readFile(path.join(d,'a.mp3'))]),'a.mp3');fd.append('model','whisper-1');fd.append('response_format','verbose_json');
  const r=await fetch(WHISPER_URL,{method:'POST',headers:{Authorization:'Bearer '+OPENAI_API_KEY},body:fd});
  if(!r.ok)throw new Error('Transcription failed. Audio over 25 MB is not supported.');
  const segs=(await r.json()).segments||[];if(!segs.length)throw new Error('No speech found.');
  await fs.writeFile(path.join(d,'in.srt'),segs.map((s,i)=>`${i+1}\n${ts(s.start)} --> ${ts(s.end)}\n${s.text.trim()}\n`).join('\n'));
}
const T={
  trim:async(d,q)=>{const s=+num(q.start),e=+num(q.end,36000);await run('ffmpeg',['-y','-ss',String(s),'-to',String(e>s?e:s+36000),'-i','src',...V,'out.mp4'],d);return 'out.mp4'},
  vertical:fit(1080,1920),square:fit(1080,1080),wide:fit(1920,1080),
  compress:async d=>{await run('ffmpeg',['-y','-i','src','-vf','scale=-2:720','-c:v','libx264','-crf','28','-preset','medium','-pix_fmt','yuv420p','-c:a','aac','-b:a','96k','-movflags','+faststart','out.mp4'],d);return 'out.mp4'},
  audio:async d=>{await run('ffmpeg',['-y','-i','src','-vn','-c:a','libmp3lame','-q:a','2','out.mp3'],d);return 'out.mp3'},
  speed:async(d,q)=>{const f=Math.min(2,Math.max(.5,+num(q.factor,1.5)));await run('ffmpeg',['-y','-i','src','-filter_complex',`[0:v]setpts=PTS/${f}[v];[0:a]atempo=${f}[a]`,'-map','[v]','-map','[a]',...V,'out.mp4'],d);return 'out.mp4'},
  gif:async(d,q)=>{await run('ffmpeg',['-y','-ss',num(q.start),'-t','8','-i','src','-vf','fps=12,scale=480:-1:flags=lanczos','out.gif'],d);return 'out.gif'},
  thumbnail:async(d,q)=>{await run('ffmpeg',['-y','-ss',num(q.at,1),'-i','src','-frames:v','1','-q:v','2','out.jpg'],d);return 'out.jpg'},
  srt:async d=>{await srt(d);await fs.rename(path.join(d,'in.srt'),path.join(d,'out.srt'));return 'out.srt'},
  captions:async d=>{await srt(d);await run('ffmpeg',['-y','-i','src','-vf',"subtitles=in.srt:force_style='FontName=DejaVu Sans,Bold=1,FontSize=11,Alignment=2,MarginV=40,Outline=3,PrimaryColour=&H00FFFFFF'",...V,'out.mp4'],d);return 'out.mp4'},
};
const PAID=['srt','captions'];
const router=express.Router();
router.post('/api/tool',requireUser,(req,res)=>{
  const name=String(req.query.name||''),u=req.user;
  if(!T[name])return res.status(400).json({error:'Unknown tool.'});
  if(!u.verified)return res.status(403).json({error:'Verify your email first. Check your inbox for the link.'});
  if((+req.get('content-length')||0)>1.5e9)return res.status(413).json({error:'Files over 1.5 GB are not supported.'});
  if(PAID.includes(name)&&u.credits<1)return res.status(402).json({error:'No credits left today. They refill tomorrow.'});
  if(active>=2)return res.status(429).json({error:'Busy. Try again in a few minutes.'});
  active++;const job={id:crypto.randomBytes(6).toString('hex'),userId:u.id,status:'running',step:'Working on it'};
  jobs.set(job.id,job);const dir=path.join(DATA,job.id);mkdirSync(dir,{recursive:true});
  const ws=createWriteStream(path.join(dir,'src'));req.pipe(ws);
  ws.on('error',()=>{active--;res.status(500).json({error:'Upload failed.'})});
  ws.on('finish',()=>{res.json({id:job.id});
    T[name](dir,req.query).then(f=>{if(PAID.includes(name))db.prepare('update users set credits=max(0,credits-1) where id=?').run(u.id);job.file=f;job.status='done'})
      .catch(e=>{job.status='error';job.error=e.message}).finally(()=>{active--;fs.rm(path.join(dir,'src'),{force:true})})});
});
router.get('/api/tool/:id',requireUser,(req,res)=>{const j=jobs.get(req.params.id);j&&j.userId===req.user.id?res.json({status:j.status,step:j.step,file:j.file,error:j.error}):res.sendStatus(404)});
router.get('/tfiles/:id/:name',requireUser,(req,res)=>{const j=jobs.get(req.params.id);
  if(!j||j.userId!==req.user.id||!/^out\.(mp4|mp3|jpg|gif|srt)$/.test(req.params.name))return res.sendStatus(404);
  res.sendFile(path.join(DATA,req.params.id,req.params.name),e=>e&&!res.headersSent&&res.sendStatus(404))});
export default router;
