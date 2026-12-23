const $=i=>document.getElementById(i);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const post=(u,b)=>fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})});
async function adminPost(u,b){ // prompts for ADMIN_KEY if the server requires one
  let h={'Content-Type':'application/json'},k=sessionStorage&&sessionStorage.getItem('adminKey');if(k)h['x-admin-key']=k;
  let r=await fetch(u,{method:'POST',headers:h,body:JSON.stringify(b||{})});
  if(r.status===401){k=prompt('Admin key required:');if(!k)return r;try{sessionStorage.setItem('adminKey',k)}catch(e){}h['x-admin-key']=k;r=await fetch(u,{method:'POST',headers:h,body:JSON.stringify(b||{})})}
  return r}
const NAV='<div class="nav"><a href="/">🗺 Dispatch</a><a href="/help.html">⛑ First aid</a><a href="/driver.html">🚑 Driver</a><a href="/hospital.html">🏥 Hospital</a><a href="/analytics.html">📊 Analytics</a></div>';
