import Database from 'better-sqlite3';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
const {STRIPE_SECRET_KEY,STRIPE_PRICE_ID,STRIPE_WEBHOOK_SECRET,BASE_URL='http://localhost:3000',FREE_CREDITS='30',PRO_CREDITS='100',ADMIN_EMAIL=''}=process.env;
fs.mkdirSync('data',{recursive:true});
export const db=new Database('data/app.db');
db.exec(`create table if not exists users(id integer primary key,email text unique,hash text,salt text,plan text default 'free',credits integer,stripe_customer text,created integer);
create table if not exists sessions(token text primary key,user_id integer,created integer);
create table if not exists jobs(id text primary key,user_id integer,title text,status text,created integer);`);
const {RESEND_API_KEY,EMAIL_FROM='ClipForge <onboarding@resend.dev>'}=process.env;
try{db.exec('alter table users add column verified integer default 0');db.exec('update users set verified=1')}catch{}
try{db.exec('alter table users add column reset_day text')}catch{}
db.exec('create table if not exists tokens(hash text primary key,user_id integer,kind text,expires integer)');
async function mail(to,subject,text){
  if(!RESEND_API_KEY){console.log(`[email to ${to}] ${subject}\n${text}`);return}
  await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+RESEND_API_KEY,'content-type':'application/json'},body:JSON.stringify({from:EMAIL_FROM,to,subject,text})}).catch(()=>{});
}
const sha=t=>crypto.createHash('sha256').update(t).digest('hex');
function token(uid,kind,ttl){const t=crypto.randomBytes(32).toString('hex');db.prepare('delete from tokens where user_id=? and kind=?').run(uid,kind);db.prepare('insert into tokens values(?,?,?,?)').run(sha(t),uid,kind,Date.now()+ttl);return t}
const sendVerify=(uid,email)=>mail(email,'Confirm your ClipForge email',`Welcome to ClipForge! Confirm your email to start clipping:\n\n${BASE_URL}/api/verify?token=${token(uid,'verify',864e5*3)}\n\nThis link works for 3 days.`);
const hits=new Map();
const limited=(req,key,max=10,win=9e5)=>{const k=key+(req.ip||''),now=Date.now(),a=(hits.get(k)||[]).filter(t=>now-t<win);a.push(now);hits.set(k,a);return a.length>max};
const hashPw=(p,s)=>crypto.scryptSync(p,s,64).toString('hex');
const cookie=(req,n)=>(req.headers.cookie||'').split(';').map(c=>c.trim().split('=')).find(([k])=>k===n)?.[1];
const login=(res,id)=>{const t=crypto.randomBytes(32).toString('hex');db.prepare('insert into sessions values(?,?,?)').run(t,id,Date.now());
  res.setHeader('Set-Cookie',`sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${BASE_URL.startsWith('https')?'; Secure':''}`)};
export const requireUser=(req,res,next)=>{const t=cookie(req,'sid');
  const u=t&&db.prepare('select u.* from sessions s join users u on u.id=s.user_id where s.token=?').get(t);
  if(!u)return res.status(401).json({error:'Please log in.'});
  if(u.plan==='free'){const d=new Date().toISOString().slice(0,10);if(u.reset_day!==d){db.prepare('update users set credits=?,reset_day=? where id=?').run(+FREE_CREDITS,d,u.id);u.credits=+FREE_CREDITS;u.reset_day=d}}
  req.user=u;next()};
const pub=u=>({email:u.email,plan:u.plan,credits:u.credits,verified:!!u.verified,admin:!!ADMIN_EMAIL&&u.email===ADMIN_EMAIL.toLowerCase()});
export const router=express.Router();
router.post('/api/stripe/webhook',express.raw({type:'*/*'}),(req,res)=>{
  const sig=Object.fromEntries((req.get('stripe-signature')||'').split(',').map(p=>p.split('=')));
  const want=crypto.createHmac('sha256',STRIPE_WEBHOOK_SECRET||'x').update(`${sig.t}.${req.body}`).digest('hex');
  if(!STRIPE_WEBHOOK_SECRET||!sig.v1||sig.v1.length!==want.length||!crypto.timingSafeEqual(Buffer.from(sig.v1),Buffer.from(want)))return res.sendStatus(400);
  const ev=JSON.parse(req.body),o=ev.data.object;
  if(ev.type==='checkout.session.completed')db.prepare("update users set plan='pro',credits=?,stripe_customer=? where id=?").run(+PRO_CREDITS,o.customer,+o.client_reference_id);
  if(ev.type==='invoice.paid')db.prepare("update users set credits=? where stripe_customer=? and plan='pro'").run(+PRO_CREDITS,o.customer);
  if(ev.type==='customer.subscription.deleted')db.prepare("update users set plan='free',credits=0 where stripe_customer=?").run(o.customer);
  res.sendStatus(200)});
router.use(express.json());
router.post('/api/signup',(req,res)=>{if(limited(req,'su',10,36e5))return res.status(429).json({error:'Too many sign-ups from this network. Try later.'});const {email='',password=''}=req.body||{};
  if(!/^\S+@\S+\.\S+$/.test(email)||password.length<8)return res.status(400).json({error:'Use a valid email and a password of 8+ characters.'});
  const salt=crypto.randomBytes(16).toString('hex');
  try{const r=db.prepare('insert into users(email,hash,salt,credits,created) values(?,?,?,?,?)').run(email.toLowerCase(),hashPw(password,salt),salt,+FREE_CREDITS,Date.now());
    sendVerify(r.lastInsertRowid,email.toLowerCase());login(res,r.lastInsertRowid);res.json(pub(db.prepare('select * from users where id=?').get(r.lastInsertRowid)))}
  catch{res.status(409).json({error:'That email already has an account. Log in instead.'})}});
router.post('/api/login',(req,res)=>{if(limited(req,'lg',15))return res.status(429).json({error:'Too many attempts. Wait 15 minutes.'});const {email='',password=''}=req.body||{};
  const u=db.prepare('select * from users where email=?').get(email.toLowerCase());
  if(!u||!crypto.timingSafeEqual(Buffer.from(hashPw(password,u.salt)),Buffer.from(u.hash)))return res.status(401).json({error:'Wrong email or password.'});
  login(res,u.id);res.json(pub(u))});
router.post('/api/logout',(req,res)=>{db.prepare('delete from sessions where token=?').run(cookie(req,'sid')||'');res.setHeader('Set-Cookie','sid=; Max-Age=0; Path=/');res.json({})});
router.get('/api/me',(req,res)=>requireUser(req,res,()=>res.json(pub(req.user))));
router.post('/api/billing/checkout',requireUser,async(req,res)=>{
  if(!STRIPE_SECRET_KEY||!STRIPE_PRICE_ID)return res.status(503).json({error:'Payments are not set up yet.'});
  const b=new URLSearchParams({mode:'subscription','line_items[0][price]':STRIPE_PRICE_ID,'line_items[0][quantity]':'1',success_url:BASE_URL+'/?upgraded=1',cancel_url:BASE_URL+'/',client_reference_id:String(req.user.id),customer_email:req.user.email});
  const r=await fetch('https://api.stripe.com/v1/checkout/sessions',{method:'POST',headers:{Authorization:'Bearer '+STRIPE_SECRET_KEY},body:b});
  const d=await r.json();r.ok?res.json({url:d.url}):res.status(502).json({error:'Could not start checkout.'})});
router.get('/api/verify',(req,res)=>{
  const row=db.prepare("select * from tokens where hash=? and kind='verify' and expires>?").get(sha(String(req.query.token||'')),Date.now());
  if(row){db.prepare('update users set verified=1 where id=?').run(row.user_id);db.prepare('delete from tokens where hash=?').run(row.hash)}
  res.redirect(row?'/?verified=1':'/?verified=0')});
router.post('/api/verify/resend',requireUser,async(req,res)=>{
  if(req.user.verified)return res.json({});
  if(limited(req,'rs'+req.user.id,3,36e5))return res.status(429).json({error:'Too many emails. Try again in an hour.'});
  await sendVerify(req.user.id,req.user.email);res.json({})});
router.post('/api/password/forgot',async(req,res)=>{
  if(limited(req,'fg',5))return res.status(429).json({error:'Too many requests. Wait 15 minutes.'});
  const u=db.prepare('select * from users where email=?').get(String((req.body||{}).email||'').toLowerCase());
  if(u)await mail(u.email,'Reset your ClipForge password',`Use this link to choose a new password. It works for 1 hour.\n\n${BASE_URL}/?reset=${token(u.id,'reset',36e5)}\n\nIf you did not ask for this, ignore this email.`);
  res.json({})});
router.post('/api/password/reset',(req,res)=>{
  const {token:t='',password=''}=req.body||{};
  if(password.length<8)return res.status(400).json({error:'Use a password of 8+ characters.'});
  const row=db.prepare("select * from tokens where hash=? and kind='reset' and expires>?").get(sha(String(t)),Date.now());
  if(!row)return res.status(400).json({error:'This reset link expired. Ask for a new one.'});
  const salt=crypto.randomBytes(16).toString('hex');
  db.prepare('update users set hash=?,salt=?,verified=1 where id=?').run(hashPw(password,salt),salt,row.user_id);
  db.prepare('delete from sessions where user_id=?').run(row.user_id);db.prepare('delete from tokens where hash=?').run(row.hash);
  login(res,row.user_id);res.json(pub(db.prepare('select * from users where id=?').get(row.user_id)))});
