function share(kind,id,c){
  const w=document.createElement('div');w.className='row';w.style.marginTop='8px';
  const sel=document.createElement('select');sel.title='YouTube visibility (Instagram posts are always public)';
  [['private','Private'],['unlisted','Unlisted'],['public','Public']].forEach(([v,t])=>{const o=document.createElement('option');o.value=v;o.textContent=t;sel.appendChild(o)});
  const msg=document.createElement('small');msg.style.cssText='display:block;width:100%;color:var(--mu)';
  [['youtube','YouTube'],['instagram','Instagram']].forEach(([p,n])=>{
    const b=document.createElement('button');b.className='btn alt';b.style.cssText='padding:6px 12px;font-size:14px';b.textContent='Post to '+n;
    b.onclick=async()=>{b.disabled=true;msg.className='';msg.textContent='Posting to '+n+'…';
      try{const j=await J('/api/publish',{method:'POST',body:JSON.stringify({kind,id,file:c.file,provider:p,title:c.title,privacy:sel.value,caption:(c.hook?c.hook+'\n\n':'')+(c.caption||'')+' '+(c.hashtags||'')})});
        const t=setInterval(async()=>{const d=await J('/api/publish/'+j.id).catch(()=>({status:'error',error:'Lost the job. Check your account.'}));
          if(d.status==='running')return;clearInterval(t);b.disabled=false;
          if(d.status==='error'){msg.className='err';msg.textContent=d.error;return}
          msg.textContent='Posted to '+n+'. ';if(d.url&&d.url.startsWith('https://')){const a=document.createElement('a');a.href=d.url;a.target='_blank';a.rel='noopener';a.textContent='Open it';msg.appendChild(a)}},3000)
      }catch(e){b.disabled=false;msg.className='err';msg.textContent=e.message}};
    w.appendChild(b)});
  w.append(sel,msg);return w}
