'use strict';
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const safe=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=(n,d=2)=>typeof n==='number'&&Number.isFinite(n)?n.toFixed(d):'—';
const money=n=>typeof n==='number'&&Number.isFinite(n)?'₹'+n.toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}):'—';
const time=n=>n?new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}).format(n):'—';
const pct=n=>n==null?'—':(n>=0?'+':'')+num(n)+'%';
const cl=n=>n==null?'muted':n>=0?'green':'red';
const col=s=>s==='UP'||s==='BUY'?'green':s==='DOWN'||s==='SELL'?'red':'amber';
const badge=(s,c=col(s))=>'<span class="badge '+c+'">'+safe(s)+'</span>';
const sym=r=>r.instrument.index?r.instrument.neo:r.instrument.id;
const a=r=>r.analysis||{};
const displayPrice=r=>a(r).close>0?a(r).close:r.instrument?.id==='IDX_INDIAVIX'&&r.quote_price>0?r.quote_price:null;
const change=r=>r.prev_close>0&&displayPrice(r)>0?(displayPrice(r)/r.prev_close-1)*100:null;
const vixNote=r=>r?.candles?.length?(state.demo?'Demo candles':'Kotak candles'):r?.quote_price>0?(r.quote_source||'Kotak quote')+' · '+(r.quote_ts?new Date(r.quote_ts).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',hour12:false})+' IST':'time unavailable'):'No dated VIX data available';
const indexPrice=r=>r.instrument?.id==='IDX_INDIAVIX'?num(displayPrice(r)):money(displayPrice(r));
const sig=r=>a(r).signal==='BUY'||a(r).signal==='SELL'?a(r).signal:a(r).signal==='NO DATA'?'NO DATA':a(r).bull_score>=4&&a(r).bull_score>a(r).bear_score?'WATCH':a(r).bear_score>=4&&a(r).bear_score>a(r).bull_score?'WATCH':'WAIT';
const stored=(key,fallback)=>{try{return JSON.parse(localStorage.getItem(key))??fallback}catch{return fallback}};
const state={tab:'Scanner',data:null,selected:null,mobileDetail:false,search:'',group:'All',filter:'All',sort:'Momentum',atr:false,vol:false,triple:false,full:false,orb:'All',count:'All',pinned:stored('td-pinned',[]),favsOnly:false,heatScope:'Sectoral',heatMode:'|Chg %|',heatSector:null,sector:'All',heatSearch:'',theme:stored('td-theme','dark'),detailSide:'BUY',historyScope:'Today',historySide:'All',historyKind:'All',historyLeaderKind:'All',strategy:'Both',showAnalytics:false,showBrokerForm:false,history:[],paperHistory:[],date:null,demo:false,authed:false,busy:false,loaded:false,seenAlerts:new Set(),loadingHistory:false};
const applyTheme=()=>{document.documentElement.dataset.theme=state.theme==='light'?'light':'dark'};applyTheme();
const tabs=[['Scanner','▤'],['Heatmap','▦'],['Alerts','♢'],['Breadth','⌁'],['Params','☷'],['Broker','▣'],['Server','⌘'],['Settings','⚙']];
const rows=()=>state.data?.rows||[], equities=()=>rows().filter(r=>!r.instrument.index), params=()=>state.data?.params||{}, prefs=()=>state.data?.preferences||{};
const isLocal=()=>['127.0.0.1','localhost','[::1]','::1'].includes(location.hostname);
const isSecureForCreds=()=>isLocal()||location.protocol==='https:';
const feedCfg=()=>state.data?.feed_config||{mode:'BROKER_API',kotak:{connected:false},profile:{saved:false,ucc:'',mobile:'',tokenMasked:''},retention:{maxDays:30,daysSaved:0,candleCount:0},backfill:{running:false,barsSaved:0,message:''}};
const isFeedConnected=()=>Boolean(state.data?.status?.mode==='KOTAK'||feedCfg().kotak?.connected);
let timer,toastTimer,fetching=false,clockBase=performance.now(),seenLeaders=new Set();
async function api(path, body){const res=await fetch(path,{method:body===undefined?'GET':'POST',credentials:'same-origin',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const d=await res.json();if(!res.ok){if(res.status===401&&path!='/api/login'){showLogin()}throw new Error(d.error||'Server error '+res.status)}return d}
function toast(t){const el=$('#toast');el.textContent=t;el.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.hidden=true,5000)}
function showLogin(){state.authed=false;state.loaded=false;clearInterval(timer);$('#login').hidden=false;$('#app').hidden=true;}
function showApp(){state.authed=true;$('#login').hidden=true;$('#app').hidden=false;clearInterval(timer);refresh();timer=setInterval(()=>{if(state.authed&&!state.demo&&!document.hidden)refresh(false)},10000)}
$('#login-form').addEventListener('submit',async e=>{e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;try{await api('/api/login',{password:$('#password').value});$('#password').value='';$('#login-error').textContent='';showApp()}catch(e){$('#login-error').textContent=e.message}finally{b.disabled=false}});
async function refresh(force=true){if(fetching||!state.authed)return;fetching=true;try{const path=state.demo?'/api/web/demo':'/api/web/snapshot'+(state.date?'?date='+encodeURIComponent(state.date):'');const d=await api(path);if(!state.authed)return;state.data=d;clockBase=performance.now();const live=d.status.mode==='KOTAK'&&!state.date&&!state.demo;let newAlerts=[];for(const evt of d.alerts||[]){const key=(evt.strategy||'3/3 CORE')+evt.symbol+evt.ts;if(state.loaded&&live&&!state.seenAlerts.has(key)&&d.now-evt.observed_at<45000)newAlerts.push(evt);state.seenAlerts.add(key)}for(const evt of d.leader_events||[]){
const key=evt.id;if(state.loaded&&live&&prefs().leader_overtake&&!seenLeaders.has(key)&&d.now-evt.ts<45000){
  const msg='#1 '+evt.kind+' · '+evt.old_leader+' → '+evt.new_leader;
  toast(msg);if('Notification' in window&&Notification.permission==='granted')try{new Notification('Trade Desk · Leader change',{body:msg})}catch{}
}seenLeaders.add(key);
}state.loaded=true;if(newAlerts.length&&prefs().banner)toast((newAlerts[0].strategy||'3/3 CORE')+' · '+newAlerts[0].side+' ALERT · '+newAlerts[0].symbol+' @ '+money(newAlerts[0].price));if(live&&state.tab==='Alerts'&&state.historyScope==='All Days'&&!state.loadingHistory){const h=await api('/api/web/history');state.history=h.alerts;state.paperHistory=h.papers;}if(force||!['INPUT','SELECT','TEXTAREA'].includes(document.activeElement?.tagName)&&!['Params','Broker','Settings'].includes(state.tab))render();else renderTicker();}catch(e){if(state.authed)toast('Connection unavailable: '+e.message)}finally{fetching=false}}
const btn=(text,act,klass='',attrs='')=>'<button class="'+klass+'" data-act="'+act+'" '+attrs+'>'+safe(text)+'</button>';
const chip=(label,act,active=false,attrs='')=>btn(label,act,active?'active':'',attrs);
const opt=(items,current)=>items.map(x=>{const [v,t]=Array.isArray(x)?x:[x,x];return '<option value="'+safe(v)+'" '+(String(v)===String(current)?'selected':'')+'>'+safe(t)+'</option>'}).join('');
const metric=(label,value,color='')=>'<div class="metric"><small class="'+color+'">'+safe(label)+'</small><b>'+safe(value)+'</b></div>';
const themeBtn=()=>'<button class="icon theme-btn" data-act="theme" title="Toggle Dark / Light theme" aria-label="Toggle theme">'+(state.theme==='light'?'☾':'☀')+'</button>';
const header=(title,subtitle,actions='')=>'<div class="header"><div><h1>'+safe(title)+'</h1><p class="sub">'+safe(subtitle)+'</p></div><div class="actions">'+themeBtn()+actions+'</div></div>';
const TICKER_ORDER=['IDX_NIFTY50','IDX_BANKNIFTY','IDX_SENSEX','IDX_FINNIFTY','IDX_INDIAVIX'];
function renderTicker(){const r=rows().filter(x=>x.instrument.index).sort((a,b)=>{const ia=TICKER_ORDER.indexOf(a.instrument.id),ib=TICKER_ORDER.indexOf(b.instrument.id);return(ia<0?99:ia)-(ib<0?99:ib)});$('#ticker').innerHTML=r.map(x=>'<button class="ticker-item" data-act="stock" data-id="'+safe(x.instrument.id)+'"><small>'+safe(sym(x))+'</small><strong>'+indexPrice(x)+'</strong><small class="'+cl(change(x))+'">'+pct(change(x))+(x.instrument.id==='IDX_INDIAVIX'&&!x.candles.length?' · '+safe(vixNote(x)):'')+'</small></button>').join('')||'<div class="ticker-item"><small>Trade Desk · Neo pluse</small><strong>Connecting…</strong></div>'}
function render(){renderTicker();$('#nav').innerHTML=tabs.map(([t,i])=>'<button data-act="tab" data-id="'+t+'" class="navitem '+(state.tab===t?'active':'')+'">'+i+'<span>'+t+'</span></button>').join('');
const view=$('#view'),sp=$('.scan-pane')?.scrollTop||0,dp=$('.detail-pane')?.scrollTop||0,vs=view.scrollTop,focus=document.activeElement?.id,cursor=document.activeElement?.selectionStart;
const f={Scanner:scanner,Heatmap:heatmap,Alerts:alerts,Breadth:breadth,Params:parameterScreen,Broker:brokerScreen,Server:serverScreen,Settings:settingsScreen}[state.tab];view.innerHTML=state.data?f():'<div class="empty">Waiting for server…</div>';view.scrollTop=vs;if($('.scan-pane'))$('.scan-pane').scrollTop=sp;if($('.detail-pane'))$('.detail-pane').scrollTop=dp;
if(focus&&document.getElementById(focus)&&['search','heat-search'].includes(focus)){const el=document.getElementById(focus);el.focus();try{el.setSelectionRange(cursor,cursor)}catch{}}
drawCharts();updateClocks();
}
function statusBadge(){const d=state.data,m=d.status?.mode;return badge(d.demo?'DEMO':m==='KOTAK'?(d.fresh_count?'KOTAK LIVE':'KOTAK SESSION'):'OFFLINE',d.demo?'amber':m==='KOTAK'&&d.fresh_count?'green':m==='KOTAK'?'cyan':'muted')}
function scannerRows(){let r=equities().filter(r=>{
const x=a(r),q=state.search.toLowerCase();
return (!q||[sym(r),r.instrument.name,r.instrument.sector].join(' ').toLowerCase().includes(q))&&(state.group==='All'||r.instrument.groups.includes(state.group))&&(!state.favsOnly||state.data.watch.includes(r.instrument.id))&&(state.filter==='All'||sig(r)===state.filter)&&(!state.atr||x.atr_pct>=params().min_atr)&&(!state.vol||x.volume_pass)&&(!state.triple||x.triple==='UP'||x.triple==='DOWN')&&(!state.full||['BUY','SELL'].includes(sig(r)))&&(state.orb==='All'||x.orb_side===state.orb)&&(state.count==='All'||x.orb_count===Number(state.count));
});const score=r=>state.sort==='|Chg %|'?(change(r)==null?-1:Math.abs(change(r))):state.sort==='ATR %'?(a(r).atr_pct??-1):state.sort==='Vol x'?(a(r).volume_ratio??-1):state.sort==='ORB Time'?-(a(r).orb_time||Infinity):Math.max(a(r).bull_score||0,a(r).bear_score||0)*100+Math.abs(change(r)||0);return r.sort((x,y)=>score(y)-score(x)||sym(x).localeCompare(sym(y)))}
const timeSec=n=>n?new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(n):'—';
function duration(ms){const sec=Math.max(0,Math.floor(ms/1000)),pad=x=>String(x).padStart(2,'0');return (sec>=3600?pad(Math.floor(sec/3600))+':':'')+pad(Math.floor(sec/60)%60)+':'+pad(sec%60)}
function clock(t){if(!t)return '—';return '<span class="mono live-clock" data-start="'+Number(t.start)+'" data-end="'+Number(t.end)+'" data-until="'+(t.until??'')+'" data-running="'+(t.running?'1':'0')+'">'+duration(t.end-t.start)+'</span>'}
function updateClocks(){if(!state.data)return;const now=state.data.now+Math.max(0,performance.now()-clockBase);for(const el of $$('[data-running]')){let end=Number(el.dataset.end);if(el.dataset.running==='1'){end=Math.min(now,el.dataset.until?Number(el.dataset.until):Infinity);if(!state.demo)end=Math.min(end,state.data.now+30000)}el.textContent=duration(end-Number(el.dataset.start))}}
setInterval(updateClocks,1000);
function timerBox(label,side,ts,extra=''){return '<div class="timer"><small>'+safe(label)+'</small><b class="'+col(side)+'">'+safe(side||'WAIT')+'</b><span class="muted mono">'+timeSec(ts)+'</span>'+extra+'</div>'}
function matchClocks(x){return '<div class="two-col match-clocks">'+[['3/3 CORE',x.triple,x.triple_timer],['6/6 FULL',x.signal,x.full_timer]].map(([label,side,t])=>'<div class="timer"><div class="row between"><small>'+label+'</small>'+badge(t?side:'WAIT')+'</div><b class="'+col(side)+'">'+clock(t)+'</b><small>'+ (t?(t.running?'Running · ':'Stored · ')+timeSec(t.start):'Not matched')+'</small></div>').join('')+'</div>'}
function separation(x){return timerBox('ORB '+params().orb+'m · '+(x.orb_count??0),x.orb_side,x.orb_time,'<small>Last break '+safe(x.orb||'WAIT')+'</small>')+timerBox('VWAP',x.vwap_side,x.vwap_start,'<small>'+ (x.vwap_duration_min!=null?x.vwap_duration_min+' min':'—')+'</small>')+timerBox('DEMA',x.dema_side,x.dema_start,'<small>'+(x.dema_duration_min!=null?x.dema_duration_min+' min':'—')+'</small>')}
function leaderPanel(){const ls=state.data.leaders||{};return '<div class="panel stack"><div class="row between"><h3>Market Leaders · |Chg %|</h3>'+($('#dialog')?.open?'':btn('Leader History','leader-history','quiet'))+'</div><div class="two-col">'+['sector','stock'].map(k=>{const l=ls[k];return '<div class="timer"><small>#1 '+k.toUpperCase()+'</small><b>'+safe(l?.leader||'Awaiting data')+'</b><small class="'+cl(l?.change_pct)+'">'+pct(l?.change_pct)+'</small><b>'+clock(l?{start:l.start_ts,end:l.display_end,until:l.until,running:l.running}:null)+'</b><small>'+ (l?(l.end_ts&&l.end_ts===l.until?'CLOSED 15:15':l.running?'Since '+timeSec(l.start_ts):'Stored'):'—')+'</small></div>'}).join('')+'</div><small>Global catalog · NSE index where available, otherwise sector stock average</small></div>'}
function leaderHistory(){const hist=(state.data.leader_history||[]).filter(l=>state.historyLeaderKind==='All'||(state.historyLeaderKind==='Sector'?l.kind==='sector':l.kind==='stock'));openDialog('<div class="row between"><h2>Leader History · '+safe(state.data.date)+'</h2>'+badge(state.demo?'DEMO':'IST','cyan')+'</div><p class="smalltext">Today’s observed #1 Sector & Stock timeline (IST)</p><div class="chips">'+['All','Sector','Stock'].map(k=>chip(k,'leader-kind',state.historyLeaderKind===k,'data-id="'+k+'"')).join('')+'</div><div class="stack leader-hist-list">'+ (hist.length?hist.map(l=>{const cur=state.data.leaders?.[l.kind];const closed=l.end_ts||(!state.demo&&isMarketClosedIst(state.data.now));const endTs=l.end_ts||cur?.display_end||l.updated_at;const frozen1515=!state.demo&&isMarketClosedIst(state.data.now)&&l.end_ts===cur?.until;const displayKind=l.kind.startsWith('sector:')?'Sector · '+l.kind.slice(7):l.kind==='sector'?'SECTOR':'STOCK';return '<div class="panel stack leader-hist-row"><div class="row between"><b>#1 '+safe(displayKind)+' · '+safe(l.leader)+'</b><span class="'+cl(l.change_pct)+' mono">'+pct(l.change_pct)+'</span></div><div class="row between"><small class="mono">'+timeSec(l.start_ts)+' → '+(closed?(frozen1515?'15:15:00':timeSec(endTs)):'Current')+'</small><b>'+clock({start:l.start_ts,end:endTs,until:cur?.until,running:!l.end_ts&&(state.demo||!isMarketClosedIst(state.data.now))&&!!cur?.running})+'</b></div>'+(frozen1515?'<small class="amber">CLOSED 15:15</small>':'')+'</div>'}).join(''):'<div class="empty">No saved leader changes for this session.</div>')+'</div>');updateClocks()}
function card(r){const x=a(r),id=r.instrument.id,side=sig(r),score=Math.max(x.bull_score||0,x.bear_score||0),color=x.bull_score>x.bear_score?'green':'red',fav=state.data.watch.includes(id),pin=state.pinned.includes(id);
return '<article tabindex="0" role="button" aria-label="Open '+safe(sym(r))+'" class="stock '+(state.selected===id?'selected ':'')+side.toLowerCase()+'" data-act="stock" data-id="'+safe(id)+'"><div class="row between"><div><div class="row"><h3>'+safe(sym(r))+'</h3><small>'+safe(r.instrument.exchange.toUpperCase())+'</small></div><small>'+safe(r.instrument.groups.join(' • ')||r.instrument.sector)+'</small></div><div class="row"><div class="right"><b class="mono">'+money(x.close)+'</b><div class="'+cl(change(r))+' smalltext">'+(x.close?pct(change(r)):'Awaiting tick')+'</div></div>'+btn(pin?'◆':'◇','pin','icon '+(pin?'cyan':''),'data-id="'+safe(id)+'" title="Pin stock"')+btn(fav?'★':'☆','fav','icon '+(fav?'amber':''),'data-id="'+safe(id)+'" title="Favorite"')+'</div></div><div class="metric-grid">'+metric('VWAP',num(x.vwap),'cyan')+metric('DEMA',num(x.dema),'purple')+metric('ATR '+(x.atr_zone||'').slice(0,3),x.atr_pct==null?'—':num(x.atr_pct)+'%',x.atr_zone==='LOW'?'red':'teal')+metric('VOL',x.volume_ratio==null||r.instrument.index?'—':num(x.volume_ratio)+'x',x.volume_pass?'green':'')+'</div>'+
matchClocks(x)+
(x.close?'<div class="timer-grid">'+separation(x)+'</div>':'')+
'<div class="row between"><div class="checks">'+Array.from({length:6},(_,i)=>'<span class="tick '+(i<score?'on '+color:'')+'"></span>').join('')+'<span class="count">'+(x.close?score+'/6 checks':'Connect feed')+'</span></div>'+badge(side==='WATCH'?'WATCH '+(x.bull_score>x.bear_score?'▲':'▼'):side,side==='WATCH'?'amber':col(side))+'</div></article>'}
function cashPanel(){
 const f=state.data.cash_flow,has=f&&(f.fii!=null||f.dii!=null);
 return '<div class="panel stack"><div class="row between"><h3>FII / DII Cash Flow (₹ Cr)</h3>'+badge(has?(f.date===state.data.date?'PROVISIONAL':'LAST PUBLISHED'):'Awaiting NSE',has?'cyan':'amber')+'</div>'+
 '<div class="two-col">'+metric('FII Net Cash',f?.fii==null?'—':money(f.fii),cl(f?.fii))+metric('DII Net Cash',f?.dii==null?'—':money(f.dii),cl(f?.dii))+'</div><small>'+safe(has?'NSE · '+f.date+' · provisional daily report':state.demo?'Not included in demo':state.data.status.cash_feed||'Awaiting the published NSE daily report')+'</small></div>';
}
function scanner(){let r=scannerRows();if(!state.selected)state.selected=r[0]?.instrument.id||rows()[0]?.instrument.id;const selected=rows().find(r=>r.instrument.id===state.selected);const eq=equities(),n=s=>eq.filter(x=>sig(x)===s).length;const d=state.data;
return '<div class="split '+(state.mobileDetail?'show-detail':'')+'"><section class="scan-pane"><div class="stack">'+header('Trade Desk','Neo pluse',statusBadge()+btn('＋','add','icon amber','title="Add stock"')+btn('↻','refresh','icon cyan','title="Refresh"'))+
(d.demo?'<div class="panel amber">SIMULATED DATA — not live. '+btn('Exit Demo','demo')+'</div>':!isFeedConnected()?'<div class="panel connect-panel stack"><h3>Connect Kotak Neo Live Feed</h3><p class="smalltext">Connect Kotak Neo API to load live quotes & intraday candles. Stored 30-day data remains available.</p><div class="row">'+btn('Connect Broker','tab','primary','data-id="Broker"')+btn('Try Demo','demo')+'</div></div>':'')+
'<div class="statusline">'+safe(d.status.status)+' · '+d.date+' · '+params().timeframe+'m · '+d.fresh_count+' fresh / '+rows().length+' instruments</div>'+
cashPanel()+leaderPanel()+
'<div class="row between panel"><div><h3>Market Breadth</h3><small>A/D, PCR & VIX</small></div>'+btn('Open →','tab','quiet','data-id="Breadth"')+'</div>'+
(state.pinned.length?'<div class="panel"><small>PINNED WATCH ('+state.pinned.length+')</small><div class="pinned">'+state.pinned.map(id=>{const x=rows().find(r=>r.instrument.id===id);return x?btn(sym(x)+' '+money(a(x).close),'stock','','data-id="'+safe(id)+'"'):'';}).join('')+'</div></div>':'')+
'<div class="metric-grid">'+metric('BUY',n('BUY'),'green')+metric('SELL',n('SELL'),'red')+metric('WATCH',n('WATCH'),'amber')+metric('STOCKS',eq.length,'cyan')+'</div>'+

'<div class="chips">'+chip('Add Stock','add')+chip('FAV ('+d.watch.length+')','favs',state.favsOnly)+['All','N50','BNF','FIN','SX'].map(g=>chip(g,'group',state.group===g,'data-id="'+g+'"')).join('')+'</div>'+
'<div class="chips">'+['All','BUY','SELL','WATCH'].map(t=>chip(t+(t==='All'?'':' ('+n(t)+')'),'filter',state.filter===t,'data-id="'+t+'"')).join('')+chip('High ATR','atr',state.atr)+chip('High Vol','vol',state.vol)+chip('3/3 Timer','triple',state.triple)+chip('6/6 Timer','full',state.full)+'</div>'+
'<div class="searchline"><input id="search" placeholder="Search stock or sector…" value="'+safe(state.search)+'" aria-label="Search stocks"><select id="sort" aria-label="Sort">'+opt(['Momentum','|Chg %|','ATR %','Vol x','ORB Time'],state.sort)+'</select></div>'+
'<div class="searchline"><select id="orb" aria-label="ORB direction">'+opt([['All','ORB: All'],'UP','DOWN','WAIT'],state.orb)+'</select><select id="count" aria-label="Re-entry count">'+opt([['All','Re-entry: All'],'0','1','2','3','4'],state.count)+'</select><select id="date" aria-label="Market date">'+opt([['','Latest session'],...(d.dates||[])],state.date||'')+'</select></div>'+
'<div class="row between"><small>'+r.length+' stocks</small>'+btn('Clear ×','clear','quiet')+'</div><div class="list">'+(r.map(card).join('')||'<div class="empty">No matching stocks. Clear filters.</div>')+'</div></div></section><section class="detail-pane">'+(selected?detail(selected):'<div class="empty">Select a stock to inspect</div>')+'</section></div>'}
function detail(r){const x=a(r),c=r.candles.at(-1),p=params(),bull=state.detailSide==='BUY',flags=(bull?x.bull_checks:x.bear_checks)||Array(6).fill(false);const names=['ORB '+p.orb+'m Full Body '+(bull?'↑':'↓'),'ORB Volume Candle '+(bull?'↑':'↓'),'Strong Volume Surge ('+p.vol_period+' bar avg)','Rolling VWAP('+p.vwap+') '+(bull?'below':'above')+' candle','DEMA('+p.dema+') '+(bull?'below':'above')+' candle','Healthy ATR('+p.atr+') Volatility'];const actual=[c?'O:'+num(c.o)+' C:'+num(c.c):'—',x.volume_pass?'PASS':x.volume_status||'WAIT',x.volume_ratio==null?'—':num(x.volume_ratio)+'x',num(x.vwap),num(x.dema),x.atr_pct==null?'—':num(x.atr_pct)+'%'];const reqs=[bull?'Green O&C > ORB High':'Red O&C < ORB Low','100% body outside + volume','≥ '+num(p.vol_ratio)+'x',bull?'Below candle low':'Above candle high',bull?'Below candle low':'Above candle high','≥ '+num(p.min_atr)+'%'];
return '<div class="detail-page">'+btn('‹ Scanner','back','mobile-back quiet')+'<div class="detail-head"><div><h1>'+safe(sym(r))+'</h1><small>'+safe(r.instrument.name)+' · '+safe(r.instrument.sector)+'</small><div class="price">'+indexPrice(r)+'</div><small class="'+cl(change(r))+'">'+pct(change(r))+' · '+(r.instrument.id==='IDX_INDIAVIX'&&!r.candles.length?safe(vixNote(r)):time(x.closed_at)+' IST (closed candle)')+'</small></div><div class="right">'+badge(sig(r))+'<div class="row">'+btn(state.pinned.includes(r.instrument.id)?'◆':'◇','pin','icon cyan','data-id="'+safe(r.instrument.id)+'"')+btn(state.data.watch.includes(r.instrument.id)?'★':'☆','fav','icon amber','data-id="'+safe(r.instrument.id)+'"')+'</div></div></div>'+
'<div class="panel"><div class="section-title"><h3>Intraday Chart · '+p.timeframe+'m</h3>'+badge(state.data.demo?'DEMO':r.fresh?'FRESH':'STORED','cyan')+'</div><div class="indicator-legend"><span class="cyan">━ VWAP '+p.vwap+(x.vwap_proxy?' (index proxy)':'')+'</span><span class="purple">━ DEMA '+p.dema+'</span><span class="amber">┅ ORB '+p.orb+'m</span><span class="muted">■ Volume</span></div><canvas class="chart" data-chart="candle" data-id="'+safe(r.instrument.id)+'"></canvas><p class="chart-note">Completed candles · IST · '+r.candles.length+' bars · '+state.data.date+'</p></div>'+
'<div class="metric-grid">'+metric('OPEN',money(r.candles[0]?.o))+metric('HIGH',money(r.candles.length?Math.max(...r.candles.map(c=>c.h)):null))+metric('LOW',money(r.candles.length?Math.min(...r.candles.map(c=>c.l)):null))+metric('PREV CLOSE',money(r.prev_close))+'</div>'+
'<div class="metric-grid">'+metric('VWAP',money(x.vwap),'cyan')+metric('DEMA',money(x.dema),'purple')+metric('ATR',x.atr_pct==null?'—':num(x.atr_pct)+'%','teal')+metric('VOL',x.volume_ratio==null?'—':num(x.volume_ratio)+'x','green')+'</div>'+
'<div class="panel"><h3>Opening Range Breakout ('+p.orb+'m)</h3><div class="two-col">'+metric('ORB HIGH',money(x.orb_high),'green')+metric('ORB LOW',money(x.orb_low),'red')+'</div><div class="row between"><small>Re-entry count: '+(x.orb_count??'—')+'</small>'+badge(x.orb_locked?'LOCKED':'WAIT','amber')+'</div></div>'+
'<div class="panel stack"><h3>CPR (Central Pivot Range)</h3>'+(r.cpr?'<div class="three-col">'+metric('Pivot',money(r.cpr.pivot),'teal')+metric('BC',money(r.cpr.bc))+metric('TC',money(r.cpr.tc))+'</div><div class="row between"><small>Width '+num(r.cpr.width)+'% · '+safe(r.cpr.date)+'</small>'+badge(r.cpr.direction)+'</div>':'<p class="smalltext">Previous session candles pending. The server backfills CPR automatically when Kotak provides complete history.</p>')+'</div>'+
'<div class="panel stack"><h3>Breakout & Separation Timers (IST)</h3>'+matchClocks(x)+'<div class="timer-grid">'+separation(x)+'</div><small>First ORB: '+safe(x.orb_first_direction||'WAIT')+' · '+timeSec(x.orb_first_time)+' IST</small></div>'+
'<h2>Signal Condition Analyzer</h2><small>Conditions evaluated on closed candles.</small><div class="two-col">'+chip('BUY Setup ('+(x.bull_score||0)+'/6)','detail-side',bull,'data-id="BUY"')+chip('SELL Setup ('+(x.bear_score||0)+'/6)','detail-side',!bull,'data-id="SELL"')+'</div>'+
names.map((n,i)=>'<div class="checkrow '+(flags[i]?'pass':'fail')+'"><span class="check-icon '+(flags[i]?'green':'red')+'">'+(flags[i]?'✓':'×')+'</span><div><h3>'+safe(n)+'</h3><small>'+safe(reqs[i])+'</small></div><div class="result '+(flags[i]?'green':'muted')+'">'+safe(actual[i])+' · '+(flags[i]?'PASS':'FAIL')+'</div></div>').join('')+'</div>'}
// Canonical 23 official NSE Sectoral Indices matching nseindia.in/market-data/live-market-indices/heatmap
const NSE_SECTORAL_23=[
  {key:'NIFTY AUTO',name:'NIFTY AUTO',ref:27643.85,stocks:['M&M','MARUTI','TATAMOTORS','BAJAJ-AUTO','EICHERMOT','HEROMOTOCO','TVSMOTOR','ASHOKLEY','BHARATFORG','MOTHERSON','BALKRISIND','BOSCHLTD']},
  {key:'NIFTY BANK',name:'NIFTY BANK',ref:62519.60,stocks:['HDFCBANK','ICICIBANK','KOTAKBANK','AXISBANK','SBIN','INDUSINDBK','FEDERALBNK','IDFCFIRSTB','AUBANK','BANKBARODA','PNB','CANBK']},
  {key:'NIFTY FIN SERVICE',name:'NIFTY FINANCIAL SERVICES',ref:27968.20,stocks:['HDFCBANK','ICICIBANK','KOTAKBANK','AXISBANK','SBIN','BAJFINANCE','BAJAJFINSV','JIOFIN','SHRIRAMFIN','CHOLAFIN','SBILIFE','HDFCLIFE','ICICIGI','ICICIPRULI','PFC','RECLTD','MUTHOOTFIN','SBICARD','LICHSGFIN','HDFCAMC']},
  {key:'NIFTY FINSRV25 50',name:'NIFTY FINANCIAL SERVICES 25/50',ref:29665.50,stocks:['HDFCBANK','ICICIBANK','KOTAKBANK','AXISBANK','SBIN','BAJFINANCE','BAJAJFINSV','SHRIRAMFIN','CHOLAFIN','SBILIFE','HDFCLIFE','ICICIGI','PFC','RECLTD','MUTHOOTFIN','HDFCAMC','JIOFIN','ICICIPRULI','SBICARD','LICHSGFIN']},
  {key:'NIFTY FMCG',name:'NIFTY FMCG',ref:46981.10,stocks:['ITC','HINDUNILVR','NESTLEIND','BRITANNIA','TATACONSUM','DABUR','MARICO','GODREJCP','COLPAL','VBL','UBL','UNITDSPR']},
  {key:'NIFTY IT',name:'NIFTY IT',ref:31832.90,stocks:['TCS','INFY','HCLTECH','WIPRO','TECHM','LTIM','PERSISTENT','COFORGE','MPHASIS','LTTS','KPITTECH','TATAELXSI','CYIENT','ZENSARTECH','BSOFT']},
  {key:'NIFTY MEDIA',name:'NIFTY MEDIA',ref:1528.75,stocks:['ZEEL','SUNTV','PVRINOX','NETWORK18','SAREGAMA','NAZARA','TIPSMUSIC']},
  {key:'NIFTY METAL',name:'NIFTY METAL',ref:11336.80,stocks:['TATASTEEL','HINDALCO','JSWSTEEL','COALINDIA','VEDL','JINDALSTEL','NMDC','SAIL','NATIONALUM','HINDCOPPER']},
  {key:'NIFTY PHARMA',name:'NIFTY PHARMA',ref:31130.05,stocks:['SUNPHARMA','CIPLA','DRREDDY','DIVISLAB','LUPIN','AUROPHARMA','TORNTPHARM','ZYDUSLIFE','BIOCON','ALKEM','GLENMARK','IPCALAB','LAURUSLABS','GRANULES','NATCOPHARM']},
  {key:'NIFTY PSU BANK',name:'NIFTY PSU BANK',ref:9071.25,stocks:['SBIN','BANKBARODA','PNB','CANBK','UNIONBANK','INDIANB','BANKINDIA','MAHABANK','IOB','UCOBANK']},
  {key:'NIFTY REALTY',name:'NIFTY REALTY',ref:917.25,stocks:['DLF','GODREJPROP','OBEROIRLTY','PRESTIGE','PHOENIXLTD','BRIGADE','LODHA','SOBHA','ANANTRAJ','SIGNATURE']},
  {key:'NIFTY PVT BANK',name:'NIFTY PRIVATE BANK',ref:31098.80,stocks:['HDFCBANK','ICICIBANK','KOTAKBANK','AXISBANK','INDUSINDBK','FEDERALBNK','IDFCFIRSTB','AUBANK','BANDHANBNK','YESBANK','RBLBANK']},
  {key:'NIFTY HEALTHCARE INDEX',name:'NIFTY HEALTHCARE INDEX',ref:18929.90,stocks:['SUNPHARMA','CIPLA','DRREDDY','DIVISLAB','APOLLOHOSP','LUPIN','AUROPHARMA','TORNTPHARM','ZYDUSLIFE','BIOCON','ALKEM','GLENMARK','MAXHEALTH','FORTIS','SYNGENE','LALPATHLAB','METROPOLIS','KIMS','NH','ASTERDM']},
  {key:'NIFTY CONSR DURBL',name:'NIFTY CONSUMER DURABLES',ref:36101.80,stocks:['TITAN','ASIANPAINT','TRENT','HAVELLS','VOLTAS','DIXON','BLUESTARCO','CROMPTON','POLYCAB']},
  {key:'NIFTY OIL AND GAS',name:'NIFTY OIL & GAS',ref:10929.05,stocks:['RELIANCE','ONGC','BPCL','IOC','HINDPETRO','GAIL','PETRONET','IGL','MGL','GUJGASLTD','OIL','ATGL','CASTROLIND']},
  {key:'NIFTY MIDSML HLTH',name:'NIFTY MIDSMALL HEALTHCARE',ref:58538.25,stocks:['LAURUSLABS','GRANULES','NATCOPHARM','IPCALAB','SYNGENE','LALPATHLAB','METROPOLIS','KIMS','NH','ASTERDM','FORTIS','MAXHEALTH','GLENMARK','BIOCON','ALKEM']},
  {key:'NIFTY CHEMICALS',name:'NIFTY CHEMICALS',ref:28197.35,stocks:['PIDILITIND','SRF','DEEPAKNTR','TATACHEM','UPL','PIIND','NAVINFLUOR','ATUL','AARTIIND','COROMANDEL']},
  {key:'NIFTY500 HEALTH',name:'NIFTY500 HEALTHCARE',ref:24534.55,stocks:['SUNPHARMA','CIPLA','DRREDDY','DIVISLAB','APOLLOHOSP','LUPIN','AUROPHARMA','TORNTPHARM','ZYDUSLIFE','BIOCON','ALKEM','GLENMARK','MAXHEALTH','FORTIS','SYNGENE','LALPATHLAB','METROPOLIS','KIMS','NH','ASTERDM','IPCALAB','LAURUSLABS','GRANULES','NATCOPHARM']},
  {key:'NIFTY FINSEREXBNK',name:'NIFTY FINANCIAL SERVICES EX-BANK',ref:31286.00,stocks:['BAJFINANCE','BAJAJFINSV','JIOFIN','SHRIRAMFIN','CHOLAFIN','SBILIFE','HDFCLIFE','ICICIGI','ICICIPRULI','PFC','RECLTD','MUTHOOTFIN','SBICARD','LICHSGFIN','HDFCAMC','BSE','CDSL','ANGELONE','MCX','ABCAPITAL']},
  {key:'NIFTY MS FIN SERV',name:'NIFTY MIDSMALL FINANCIAL SERVICES',ref:22028.55,stocks:['BSE','CDSL','ANGELONE','MCX','ABCAPITAL','POONAWALLA','M&MFIN','MANAPPURAM','CAMS','LICHSGFIN','SBICARD','HDFCAMC','MUTHOOTFIN','PFC','RECLTD','IDFCFIRSTB','FEDERALBNK','AUBANK','RBLBANK','BANDHANBNK']},
  {key:'NIFTY MS IT TELCM',name:'NIFTY MIDSMALL IT & TELECOM',ref:9876.15,stocks:['MPHASIS','LTTS','KPITTECH','TATAELXSI','CYIENT','ZENSARTECH','BSOFT','INDUSTOWER','IDEA','TATACOMM','HFCL','ITI','COFORGE','PERSISTENT']},
  {key:'NIFTY CEMENT',name:'NIFTY CEMENT',ref:13117.65,stocks:['ULTRACEMCO','GRASIM','AMBUJACEM','SHREECEM','ACC','DALBHARAT','RAMCOCEM','JKCEMENT','NUVOCO']},
  {key:'NIFTY REITS REINV',name:'NIFTY REITS & INVITS',ref:1924.90,stocks:['NXST','BIRET','MINDSPACE','EMBASSY']},
];
const NSE_SECTORAL_MAP=Object.fromEntries(NSE_SECTORAL_23.map(s=>[s.key,s]));
const HEAT_MODES=['|Chg %|','ATM IV','|IV Chg|','IV %ile','Volume','|OI Chg|','PCR','Range %'];
const FNO_MODES=new Set(['ATM IV','|IV Chg|','IV %ile','|OI Chg|','PCR']);
const ABS_MODES=new Set(['|Chg %|','|IV Chg|','|OI Chg|']);
const HEAT_SCOPES=['Sectoral','All Stocks','Gainers 20','Losers 20'];
const fmtVol=v=>v==null||!Number.isFinite(v)?'—':v>=1e7?(v/1e7).toFixed(2)+'Cr':v>=1e5?(v/1e5).toFixed(2)+'L':v>=1e3?(v/1e3).toFixed(1)+'K':String(Math.round(v));
const fmtIdxPrice=v=>v==null||!Number.isFinite(v)?'—':v.toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
const asOnIst=n=>n?new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(n).replace(/ /g,'-').replace(',-',' ')+' IST':'—';
function nseScale(val){if(val==null||!Number.isFinite(val))return{label:'0%',cls:'nse-0'};if(val>=4)return{label:'5',cls:'nse-p5'};if(val>=2)return{label:'3',cls:'nse-p3'};if(val>0)return{label:'1',cls:'nse-p1'};if(val===0)return{label:'0%',cls:'nse-0'};if(val>-2)return{label:'-1',cls:'nse-m1'};if(val>-4)return{label:'-3',cls:'nse-m3'};return{label:'-5',cls:'nse-m5'}}
function isMarketClosedIst(ms){const d=new Date(ms+5.5*3600*1000);const wd=d.getUTCDay();const m=d.getUTCHours()*60+d.getUTCMinutes();return wd===0||wd===6||m<555||m>=915}
function ist1515Ms(dateStr){const [y,mo,d]=String(dateStr||dayStrIst()).split('-').map(Number);return Date.UTC(y,mo-1,d,15,15,0)-5.5*3600*1000}
function dayStrIst(){const d=new Date(Date.now()+5.5*3600*1000);return d.getUTCFullYear()+'-'+String(d.getUTCMonth()+1).padStart(2,'0')+'-'+String(d.getUTCDate()).padStart(2,'0')}
function heatRangePct(r){const x=a(r);return r.candles?.length&&x.close>0?100*(Math.max(...r.candles.map(c=>c.h))-Math.min(...r.candles.map(c=>c.l)))/x.close:null}
function heatVol(r){return r.candles?.length?r.candles.reduce((s,c)=>s+c.v,0):null}
function heatValue(r,mode=state.heatMode){switch(mode){case '|Chg %|':return change(r);case 'ATM IV':return r.atm_iv??null;case '|IV Chg|':return r.iv_chg??null;case 'IV %ile':return r.iv_pctile??null;case 'Volume':return heatVol(r);case '|OI Chg|':return r.oi_change_pct??null;case 'PCR':return r.pcr??null;case 'Range %':return heatRangePct(r);default:return change(r)}}
function fmtHeatMetric(v,mode=state.heatMode){if(v==null||!Number.isFinite(v))return '—';if(mode==='Volume')return fmtVol(v);if(mode==='PCR')return num(v,2);if(mode==='ATM IV'||mode==='IV %ile')return num(v,1)+'%';if(mode==='Range %')return num(v,2)+'%';return (v>=0?'':'')+num(v,2)+'%'}
function sortHeatItems(items,mode,scope){const isAbs=ABS_MODES.has(mode);return [...items].sort((x,y)=>{const vx=x.val,vy=y.val;if(vx==null&&vy==null)return x.name.localeCompare(y.name);if(vx==null)return 1;if(vy==null)return -1;if(scope==='Gainers 20'&&mode==='|Chg %|')return vy-vx;if(scope==='Losers 20'&&mode==='|Chg %|')return vx-vy;if(isAbs)return Math.abs(vy)-Math.abs(vx)||x.name.localeCompare(y.name);return vy-vx||x.name.localeCompare(y.name)})}
function feedBanner(){const d=state.data;const hasOfficial=Object.keys(d.sector_indices||{}).length>0;const modeLabel=d.demo?'DEMO ON':d.status.mode==='KOTAK'?(d.fresh_count?'LIVE ON':'KOTAK SESSION'):hasOfficial?'LIVE ON':d.status.mode==='OFFLINE'?'OFFLINE':'OFF';const cls=d.demo?'amber':modeLabel==='LIVE ON'?'green':'muted';const tickTs=d.demo?d.now:(d.sector_feed_ts||d.status.last_cycle||null);const frozen=!d.demo&&isMarketClosedIst(d.now);return '<div class="nse-toolbar row between"><div class="row">'+badge(modeLabel,cls)+'<span class="nse-stream-wrap"><span>Streaming</span><button type="button" role="switch" aria-checked="'+(d.demo?'true':'false')+'" class="nse-toggle '+(d.demo?'on':'')+'" data-act="demo" title="Toggle Demo Simulator streaming"><span></span></button><small>'+(d.demo?'Demo':'Live')+'</small></span></div><div class="row as-on"><span class="smalltext">'+(tickTs?'As on <b class="mono">'+safe(asOnIst(tickTs))+'</b>':'Fallback • AVG · No NSE tick yet')+(frozen?' · <span class="amber">CLOSED 15:15</span>':'')+'</span>'+btn('↻','heat-refresh','icon cyan','title="Refresh quotes & NSE indices"')+'</div></div>'}
function nseLegend(){return '<div class="nse-legend" aria-label="NSE 7-step intensity scale">'+[['5','nse-p5','≥+4%'],['3','nse-p3','+2..+4%'],['1','nse-p1','0..+2%'],['0%','nse-0','0% / —'],['-1','nse-m1','−2..0%'],['-3','nse-m3','−4..−2%'],['-5','nse-m5','≤−4%']].map(([lbl,c,rng])=>'<span class="nse-pill '+c+'" title="'+rng+'">'+lbl+'</span>').join('')+'</div>'}
function getLeaderClock(key,fallbackPct,fallbackName){const d=state.data;const run=d.leaders?.[key];const closedNow=!d.demo&&isMarketClosedIst(d.now);const limit=closedNow?ist1515Ms(d.date):run?.until||null;const start=run?.start_ts||d.now;const end=closedNow?(run?.end_ts||Math.min(d.now,limit)):(run?.display_end||d.now);const running=Boolean(run&&(d.demo||(!closedNow&&run.running)));return{name:run?.leader||fallbackName||'—',pct:run?.change_pct??fallbackPct??null,timer:{start,end:Math.max(start,end),until:limit,running},closed1515:closedNow}}
function leaderBar(title,lead){return '<div class="leader-bar panel row between"><div class="row"><span class="badge leader-pill">#1</span><div><small>'+safe(title)+'</small><div class="row"><b>'+safe(lead.name)+'</b><span class="mono '+cl(lead.pct)+'">'+pct(lead.pct)+'</span></div></div></div><div class="row"><div class="right"><div class="leader-clock mono">'+clock(lead.timer)+'</div><small>'+(lead.closed1515?'CLOSED 15:15':lead.timer.running?'Since '+timeSec(lead.timer.start)+' IST':'Stored')+'</small></div>'+btn('◷ History','leader-history','quiet','title="Leader History (IST)"')+'</div></div>'}
function sectorConstituents(secDef,eqById){const set=new Set(secDef.stocks);return Object.values(eqById).filter(r=>set.has(r.instrument.id))}
function tileBadgeHtml(isLeader,lead,scale){return (isLeader?'<span class="rank1-badge">#1 · '+clock(lead.timer)+'</span>':'')+'<span class="scale-label '+scale.cls+'">'+safe(scale.label)+'</span>'}
function heatmap(){const d=state.data,mode=state.heatMode,scope=state.heatScope,q=state.heatSearch.trim().toLowerCase(),officialMap=d.demo?{}:(d.sector_indices||{});const hasAnyFno=!d.demo&&equities().some(r=>r.atm_iv!=null||r.oi_change_pct!=null||r.pcr!=null);const showFnoWarn=FNO_MODES.has(mode)&&!d.demo&&!hasAnyFno;
const eqList=equities(),eqById=Object.fromEntries(eqList.map(r=>[r.instrument.id,r]));
const sectorKey=state.heatSector;
if(sectorKey){
  const secDef=NSE_SECTORAL_MAP[sectorKey];
  const secRows=(secDef?sectorConstituents(secDef,eqById):eqList.filter(r=>r.instrument.sector===sectorKey)).filter(r=>!q||[sym(r),r.instrument.name].join(' ').toLowerCase().includes(q));
  const title=secDef?secDef.name:sectorKey;
  const items=sortHeatItems(secRows.map(r=>({name:sym(r),r,val:heatValue(r,mode),chg:change(r)})),mode,'All Stocks');
  const top=items.find(it=>it.val!=null)||items[0];
  const lead=getLeaderClock('sector:'+sectorKey,top?.chg,top?.name);
  const off=officialMap[sectorKey];
  const avgChg=(()=>{const vs=secRows.map(change).filter(v=>v!=null);return vs.length?vs.reduce((x,y)=>x+y,0)/vs.length:null})();
  const dispPrice=off?off.price:(secDef&&avgChg!=null?secDef.ref*(1+avgChg/100):secDef?.ref);
  return '<div class="page">'+header(title+' ('+secRows.length+')',(off?'OFFICIAL NSE · /api/allIndices':'• AVG constituent average')+' · '+secRows.length+' stocks',btn('‹ All 23 Sectors','heat-back','quiet'))+feedBanner()+
  '<div class="panel row between"><div class="row"><h3>'+safe(sectorKey)+'</h3>'+badge(off?'OFFICIAL':'• AVG',off?'green':'amber')+'<b class="mono">'+fmtIdxPrice(dispPrice)+'</b><b class="mono '+cl(off?.pct??avgChg)+'">'+pct(off?.pct??avgChg)+'</b></div>'+nseLegend()+'</div>'+
  leaderBar('#1 Stock in '+sectorKey,lead)+
  '<div class="chips">'+HEAT_MODES.map(t=>chip(t,'heat-mode',mode===t,'data-id="'+safe(t)+'"')).join('')+'</div>'+
  (showFnoWarn?'<div class="panel amber fno-warn">⚠ Live cash equity feed does not provide F&O Greeks (ATM IV, IV Chg, IV %ile, OI Chg, PCR). Showing —. Turn ON <b>Streaming</b> (Demo) to preview these metrics.</div>':'')+
  '<div class="searchline"><input id="heat-search" placeholder="Search stock in '+safe(sectorKey)+'…" value="'+safe(state.heatSearch)+'"></div>'+
  '<div class="hm-grid">'+items.map((it,idx)=>{const isL=idx===0&&it.val!=null;const sc=nseScale(ABS_MODES.has(mode)?it.val:it.chg);return '<button class="hm-tile '+sc.cls+(isL?' is-leader':'')+'" data-act="stock" data-id="'+safe(it.r.instrument.id)+'" title="'+safe(it.r.instrument.name)+'"><div class="hm-top"><span class="hm-sym">'+safe(it.name)+'</span>'+tileBadgeHtml(isL,lead,sc)+'</div><div class="hm-bot"><span class="hm-price mono">'+(displayPrice(it.r)?num(displayPrice(it.r),2):'—')+'</span><span class="hm-val mono">'+fmtHeatMetric(it.val,mode)+'</span></div></button>'}).join('')+'</div>'+
  '<div class="panel stack"><h3>Detailed Derivative & Price Metrics</h3><div class="tablewrap"><table class="hm-table"><thead><tr><th>Stock</th><th>LTP</th><th>Chg %</th><th>Scale</th><th>Range %</th><th>Vol</th><th>IV</th><th>IVΔ</th><th>Pctl</th><th>OIΔ</th><th>PCR</th></tr></thead><tbody>'+items.map(it=>{const r=it.r,sc=nseScale(it.chg);return '<tr class="hm-row" data-act="stock" data-id="'+safe(r.instrument.id)+'"><td><b>'+safe(it.name)+'</b></td><td>'+money(displayPrice(r))+'</td><td class="'+cl(it.chg)+'">'+pct(it.chg)+'</td><td><span class="nse-pill '+sc.cls+'">'+sc.label+'</span></td><td>'+fmtHeatMetric(heatRangePct(r),'Range %')+'</td><td>'+fmtVol(heatVol(r))+'</td><td>'+(r.atm_iv!=null?num(r.atm_iv,1)+'%':'—')+'</td><td class="'+cl(r.iv_chg)+'">'+(r.iv_chg!=null?(r.iv_chg>=0?'+':'')+num(r.iv_chg,1)+'%':'—')+'</td><td>'+(r.iv_pctile!=null?num(r.iv_pctile,0):'—')+'</td><td class="'+cl(r.oi_change_pct)+'">'+(r.oi_change_pct!=null?pct(r.oi_change_pct):'—')+'</td><td>'+(r.pcr!=null?num(r.pcr,2):'—')+'</td></tr>'}).join('')+'</tbody></table></div></div></div>';
}
let gridHtml='',leadTitle='#1 Sector',leadObj=null,headingText='Market Heatmap';
if(scope==='Sectoral'){
  const secItems=NSE_SECTORAL_23.filter(def=>!q||def.key.toLowerCase().includes(q)||def.name.toLowerCase().includes(q)||def.stocks.some(s=>s.toLowerCase().includes(q))).map(def=>{
    const rs=sectorConstituents(def,eqById);
    const off=officialMap[def.key];
    const chgVals=rs.map(change).filter(v=>v!=null);
    const avgChg=chgVals.length?chgVals.reduce((x,y)=>x+y,0)/chgVals.length:null;
    const modeVals=rs.map(r=>heatValue(r,mode)).filter(v=>v!=null);
    const val=mode==='|Chg %|'?(off?off.pct:avgChg):mode==='Volume'?(modeVals.length?modeVals.reduce((x,y)=>x+y,0):null):(modeVals.length?modeVals.reduce((x,y)=>x+y,0)/modeVals.length:null);
    const chg=off?off.pct:avgChg;
    const level=off?off.price:(avgChg!=null?def.ref*(1+avgChg/100):def.ref);
    return{key:def.key,name:def.key,fullName:def.name,rs,off,val,chg,level};
  });
  const sorted=sortHeatItems(secItems,mode,scope);
  const top=sorted.find(it=>it.val!=null)||sorted[0];
  leadObj=getLeaderClock('sector',top?.chg,top?.key);
  headingText='Sectoral Indices('+sorted.length+')';
  gridHtml=sorted.map((it,idx)=>{const isL=idx===0&&it.val!=null;const sc=nseScale(ABS_MODES.has(mode)?it.val:it.chg);return '<button class="hm-tile hm-sector '+sc.cls+(isL?' is-leader':'')+'" data-act="heat-sector" data-id="'+safe(it.key)+'" title="'+safe(it.fullName)+' · '+it.rs.length+' stocks · '+(it.off?'OFFICIAL NSE':'• AVG')+'"><div class="hm-top"><span class="hm-sym">'+safe(it.key)+'</span>'+tileBadgeHtml(isL,leadObj,sc)+'</div><div class="hm-bot"><span class="hm-price mono">'+fmtIdxPrice(it.level)+'</span><span class="hm-val mono">'+fmtHeatMetric(it.val,mode)+'</span></div><div class="hm-meta"><span>'+(it.off?'OFFICIAL':'• AVG')+'</span><span>'+it.rs.length+' stk</span></div></button>'}).join('');
}else{
  let eq=eqList.filter(r=>!q||[sym(r),r.instrument.name,r.instrument.sector].join(' ').toLowerCase().includes(q));
  if(scope==='Gainers 20')eq=eq.filter(r=>(change(r)??0)>0);
  else if(scope==='Losers 20')eq=eq.filter(r=>(change(r)??0)<0);
  let items=sortHeatItems(eq.map(r=>({name:sym(r),r,val:heatValue(r,mode),chg:change(r)})),mode,scope);
  if(scope==='Gainers 20'||scope==='Losers 20')items=items.slice(0,20);
  const top=items.find(it=>it.val!=null)||items[0];
  leadTitle=scope==='All Stocks'?'#1 Stock':'#1 in '+scope;
  leadObj=getLeaderClock('stock',top?.chg,top?.name);
  headingText=scope+' ('+items.length+')';
  gridHtml=items.map((it,idx)=>{const isL=idx===0&&it.val!=null;const sc=nseScale(ABS_MODES.has(mode)?it.val:it.chg);return '<button class="hm-tile '+sc.cls+(isL?' is-leader':'')+'" data-act="stock" data-id="'+safe(it.r.instrument.id)+'" title="'+safe(it.r.instrument.name)+'"><div class="hm-top"><span class="hm-sym">'+safe(it.name)+'</span>'+tileBadgeHtml(isL,leadObj,sc)+'</div><div class="hm-bot"><span class="hm-price mono">'+(displayPrice(it.r)?num(displayPrice(it.r),2):'—')+'</span><span class="hm-val mono">'+fmtHeatMetric(it.val,mode)+'</span></div></button>'}).join('');
}
return '<div class="page hm-page">'+header('HEATMAP','Live Market Indices & Stocks · NSE 7-step scale',btn('↻','heat-refresh','icon cyan','title="Refresh quotes & NSE indices"'))+
'<div class="nse-head row between"><h2 class="nse-title">'+safe(headingText)+'</h2>'+nseLegend()+'</div>'+
feedBanner()+
'<div class="scope-tabs">'+HEAT_SCOPES.map(sc=>chip(sc==='Sectoral'?'Sectoral ('+NSE_SECTORAL_23.length+')':sc,'heat-scope',scope===sc,'data-id="'+safe(sc)+'"')).join('')+'</div>'+
leaderBar(leadTitle,leadObj)+
'<div class="chips">'+HEAT_MODES.map(t=>chip(t,'heat-mode',mode===t,'data-id="'+safe(t)+'"')).join('')+'</div>'+
(showFnoWarn?'<div class="panel amber fno-warn">⚠ Live cash equity feed does not provide F&O Greeks (ATM IV, IV Chg, IV %ile, OI Chg, PCR). Showing —. Turn ON <b>Streaming</b> (Demo) to preview these metrics.</div>':'')+
'<div class="searchline"><input id="heat-search" placeholder="Search sector index or stock…" value="'+safe(state.heatSearch)+'"></div>'+
'<div class="hm-grid">'+(gridHtml||'<div class="empty hm-empty">No matching data yet. Toggle <b>Streaming On</b> (Demo) or switch scope.</div>')+'</div></div>'}
function breadth(){const eq=equities().filter(r=>change(r)!=null),up=eq.filter(r=>change(r)>0).length,down=eq.filter(r=>change(r)<0).length,flat=eq.length-up-down,vwapEligible=equities().filter(r=>a(r).vwap!=null&&a(r).close>0),above=vwapEligible.filter(r=>a(r).close>a(r).vwap).length,vix=rows().find(r=>r.instrument.id==='IDX_INDIAVIX');
return '<div class="page">'+header('Market Breadth','A/D ratio, PCR, India VIX & institutional flows',statusBadge()+btn('↻','refresh','icon cyan'))+
(!eq.length?(!isFeedConnected()&&!state.demo?'<div class="panel stack"><h3>No live market quotes yet</h3><small>Connect your broker for live A/D, VWAP & VIX breadth.</small><div class="row">'+btn('Connect Broker','tab','primary','data-id="Broker"')+btn('Try Demo','demo')+'</div></div>':'<div class="panel stack"><h3>Live quotes syncing…</h3><small>Broker is connected — waiting for market quotes to populate A/D, VWAP & VIX breadth.</small></div>'):'')+
'<div class="two-col"><div class="panel stack"><small>Advance / Decline</small><div class="big">'+(eq.length?num(down?up/down:up||1):'—')+'</div><div class="row between"><span class="green">'+up+' Advancing</span><span class="red">'+down+' Declining</span><span class="muted">'+flat+' Flat</span></div></div><div class="panel stack"><small>Nifty PCR</small><div class="big">—</div><small>Option-chain feed unavailable</small></div><div class="panel stack"><small>India VIX</small><div class="big">'+num(displayPrice(vix||{}))+'</div><small class="'+cl(vix?change(vix):null)+'">'+pct(vix?change(vix):null)+'</small><small>'+safe(vixNote(vix))+'</small></div><div class="panel stack"><small>Stocks Above VWAP</small><div class="big">'+(vwapEligible.length?num(100*above/vwapEligible.length,1)+'%':'—')+'</div><small>'+above+' / '+vwapEligible.length+' with VWAP</small></div></div>'+cashPanel()+'<div class="panel stack"><small>FII Net Futures</small><div class="big">—</div><small>Futures feed unavailable</small></div><div class="two-col"><div class="panel"><h3>Intraday A/D Ratio</h3><canvas class="spark" data-chart="ad"></canvas></div><div class="panel"><h3>India VIX Trajectory</h3><small>Historical candles only; snapshots do not create candles.</small><canvas class="spark" data-chart="vix"></canvas></div></div></div>'}
function fmtAlertTime(ts){if(!ts)return '—';return new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(ts)}
function signedMoney(n){if(typeof n!=='number'||!Number.isFinite(n))return '—';return (n>=0?'+':'−')+'₹'+Math.abs(n).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}
function signedMoneyInt(n){if(typeof n!=='number'||!Number.isFinite(n))return '—';return (n>=0?'+':'−')+'₹'+Math.round(Math.abs(n)).toLocaleString('en-IN')}
function alerts(){
 const allAlerts=state.historyScope==='Today'||state.demo?state.data.alerts||[]:state.history;
 const allPapers=state.historyScope==='Today'||state.demo?state.data.papers||[]:state.paperHistory.map(t=>state.data.papers?.find(q=>q.id===t.id)||t);
 const rowById=new Map(rows().map(r=>[r.instrument.id,r]));
 const kind=x=>x.strategy||'6/6 FULL';
 const isIndex=sym=>Boolean(rowById.get(sym)?.instrument?.index);
 const netOn=Boolean(prefs().net_charges);
 const field=netOn?'net_pnl':'gross_pnl';
 const sideFilter=x=>state.historySide==='All'||x.side===state.historySide;
 const papersBase=allPapers.filter(sideFilter);
 const alertsBase=allAlerts.filter(sideFilter);

 const stratStats=k=>{
   const ts=papersBase.filter(t=>kind(t)===k);
   const open=ts.filter(t=>!t.exit_reason);
   const closed=ts.filter(t=>t.exit_reason);
   const wins=closed.filter(t=>(t[field]??0)>0).length;
   const losses=closed.filter(t=>(t[field]??0)<0).length;
   const openVal=open.reduce((s,t)=>s+((netOn?t.open_net:t.open_gross)??0),0);
   const bookedVal=closed.reduce((s,t)=>s+(t[field]??0),0);
   const grossVal=closed.reduce((s,t)=>s+(t.gross_pnl??0),0)+open.reduce((s,t)=>s+(t.open_gross??0),0);
   return{k,open:open.length,closed:closed.length,wins,losses,net:openVal+bookedVal,gross:grossVal,winRate:closed.length?num(wins/closed.length*100,0)+'%':'—'};
 };
 const s6=stratStats('6/6 FULL'), s3=stratStats('3/3 CORE');

 const allOpen=papersBase.filter(t=>!t.exit_reason);
 const allClosed=papersBase.filter(t=>t.exit_reason);
 const winTotal=allClosed.filter(t=>(t[field]??0)>0).length;
 const lossTotal=allClosed.filter(t=>(t[field]??0)<0).length;
 const bookedProfit=allClosed.filter(t=>(t[field]??0)>0).reduce((s,t)=>s+(t[field]??0),0);
 const bookedLoss=allClosed.filter(t=>(t[field]??0)<0).reduce((s,t)=>s+(t[field]??0),0);
 const bookedNet=allClosed.reduce((s,t)=>s+(t[field]??0),0);
 const floatingGross=allOpen.reduce((s,t)=>s+(t.open_gross??0),0);
 const floatingNet=allOpen.reduce((s,t)=>s+((netOn?t.open_net:t.open_gross)??0),0);
 const estChargesTotal=allOpen.reduce((s,t)=>s+(t.charges??Math.max(0,(t.open_gross??0)-(t.open_net??(t.open_gross??0)))),0)+allClosed.reduce((s,t)=>s+(t.charges??0),0);
 const netTotal=bookedNet+floatingNet;
 const winPct=allClosed.length?num(winTotal/allClosed.length*100,0)+'%':'—';

 const tabKind=state.historyKind||'All';
 const fullPapers=papersBase.filter(t=>kind(t)==='6/6 FULL');
 const selectedPaper=t=>{
   if(tabKind==='6/6')return kind(t)==='6/6 FULL';
   if(tabKind==='Live Open')return !t.exit_reason;
   if(tabKind==='Closed')return Boolean(t.exit_reason);
   return state.strategy==='Both'||kind(t)===state.strategy;
 };
 const shownPapers=papersBase.filter(selectedPaper);
 const shownOpen=shownPapers.filter(t=>!t.exit_reason);
 const shownClosed=shownPapers.filter(t=>t.exit_reason);
 const shownAlerts=alertsBase.filter(x=>state.strategy==='Both'||kind(x)===state.strategy);

 const slPeriod=params().sl_dema||30;
 const sqOff=params().square_off!=null?String(Math.floor(params().square_off/60)).padStart(2,'0')+':'+String(params().square_off%60).padStart(2,'0'):'14:59';

 const renderPaperCard=t=>{
   const isBuy=t.side==='BUY';
   const r=rowById.get(t.symbol);
   const aa=a(r||{});
   const ltp=t.exit_price??t.mark_price??displayPrice(r||{})??t.entry_price;
   const slVal=aa.dema??null;
   const pnlVal=t.exit_reason?(t[field]??0):((netOn?t.open_net:t.open_gross)??0);
   const grossVal=t.exit_reason?(t.gross_pnl??pnlVal):(t.open_gross??pnlVal);
   const charges=t.charges??Math.max(0,grossVal-pnlVal);
   const pctMove=t.entry_price>0?((ltp-t.entry_price)/t.entry_price*100*(isBuy?1:-1)):null;
   const stratShort=kind(t)==='6/6 FULL'?'6/6':'3/3';
   const progBase=slVal!=null&&Math.abs(t.entry_price-slVal)>0?Math.max(6,Math.min(94,50+((ltp-t.entry_price)/(Math.abs(t.entry_price-slVal)*2)*(isBuy?1:-1))*100)):Math.max(10,Math.min(90,50+(pctMove||0)*25));
   const orbTxt=aa.orb_high!=null&&aa.orb_low!=null?'ORB '+num(aa.orb_low,2)+'–'+num(aa.orb_high,2):'';
   const indLine=[orbTxt,aa.vwap!=null?'VWAP '+num(aa.vwap,2):'',aa.dema!=null?'DEMA '+num(aa.dema,2):'',aa.volume_ratio!=null?'Vol '+num(aa.volume_ratio,2)+'x':''].filter(Boolean).join(' • ');
   return '<div class="al-card '+t.side.toLowerCase()+'">'+
     '<div class="row between al-top"><div class="row al-tags">'+
       '<span class="al-side '+(isBuy?'buy':'sell')+'">'+safe(t.side)+'</span>'+
       '<b class="al-sym" data-act="stock" data-id="'+safe(t.symbol)+'">'+safe(r?.instrument?.name&&isIndex(t.symbol)?r.instrument.neo:t.symbol)+'</b>'+
       '<span class="al-tag green">'+stratShort+'</span>'+
       (!t.exit_reason&&t.sl_touch_count?'<span class="al-tag amber">TOUCH 1/2</span>':'')+
       (isIndex(t.symbol)?'<span class="al-tag amber">INDEX</span>':'')+
       (state.demo?'<span class="al-tag muted">DEMO</span>':'')+
     '</div><button class="icon al-del" data-act="paper-del" data-id="'+t.id+'" title="Remove">🗑</button></div>'+
     '<div class="row between al-price-row"><span class="al-entry-txt '+(isBuy?'green':'red')+'">Alert @ '+money(t.entry_price)+'</span><small class="mono">'+safe(fmtAlertTime(t.entry_ts))+'</small></div>'+
     (indLine?'<div class="al-ind-line">'+safe(indLine)+'</div>':'')+
     '<div class="row between al-pnl-strip"><div class="row">'+
       '<span class="al-state '+(t.exit_reason?'closed':'open')+'">'+(t.exit_reason?safe(t.exit_reason):'LIVE OPEN')+'</span>'+
       '<button class="al-qty" data-act="paper-qty" data-id="'+t.id+'" data-qty="'+(t.quantity||1)+'" title="Tap to adjust Qty">Qty: '+(t.quantity||1)+' ✎</button>'+
     '</div><div class="al-pnl-val mono '+(pnlVal>=0?'green':'red')+'">'+(pnlVal>=0?'↗ ':'↘ ')+signedMoney(grossVal)+'<span class="al-pct"> ('+(pctMove!=null?(pctMove>=0?'+':'')+num(pctMove,2)+'%':'—')+')</span></div></div>'+
     '<div class="al-metrics">'+
       '<div><small>ENTRY</small><b class="mono">'+money(t.entry_price)+'</b></div>'+
       '<div><small>'+(t.exit_reason?'EXIT':'LIVE LTP')+'</small><b class="mono '+(pnlVal>=0?'green':'red')+'">'+money(ltp)+'</b></div>'+
       '<div><small>SL (DEMA '+slPeriod+')</small><b class="mono amber">'+(slVal!=null?money(slVal):'—')+'</b></div>'+
       '<div><small>EXIT RULE</small><b class="mono">2T • '+sqOff+'</b></div>'+
     '</div>'+
     '<div class="al-track"><div class="al-track-fill" style="width:'+progBase+'%"></div><span class="al-track-dot" style="left:'+progBase+'%"></span></div>'+
     '<div class="row between al-foot"><small class="'+(t.sl_touch_count?'amber':'red')+'">SL: 2-Touch DEMA'+slPeriod+' ('+(t.sl_touch_count||0)+'/2)</small><small>No Fixed Target • Auto '+sqOff+' IST</small></div>'+
     '<div class="row between al-foot al-foot-net"><small>Est. Charges: −₹'+num(charges,2)+'</small><small class="mono '+(pnlVal>=0?'green':'red')+'"><b>Net: '+signedMoney(pnlVal)+'</b></small></div>'+
   '</div>';
 };

 const renderStratBox=s=>'<div class="al-strat-box"><div class="row between"><small>'+safe(s.k)+'</small><small class="mono muted">O:'+s.open+' • C:'+s.closed+'</small></div><div class="al-strat-pnl mono '+(s.net>=0?'green':'red')+'">'+signedMoney(s.net)+'</div><div class="row between"><small class="mono muted">W/L: '+s.wins+'/'+s.losses+'</small><small class="amber mono">WIN '+s.winRate+'</small></div><small class="muted mono">Gross '+signedMoneyInt(s.gross)+'</small></div>';

 const filters=[['All',papersBase.length],['6/6',fullPapers.length],['Live Open',allOpen.length],['Closed',allClosed.length]];

 return '<div class="page al-page">'+
   header('High-Quality Alerts','6/6 Full, 3/3 Core & Index alerts · Live Paper Tracker',statusBadge()+btn('↓','export','icon cyan','title="Export CSV"')+btn('🗑','alerts-clear','icon','title="Clear recorded alerts"'))+
   '<div class="panel al-summary-panel stack">'+
     '<div class="row between"><small class="al-label">STRATEGY P&L & WIN RATE</small>'+btn('✓ Both ('+papersBase.length+')','strategy','al-both-pill','data-id="Both"')+'</div>'+
     '<div class="two-col">'+renderStratBox(s6)+renderStratBox(s3)+'</div>'+
   '</div>'+
   '<div class="panel al-tracker-panel stack">'+
     '<div class="row between"><small class="al-label">PAPER P&L TRACKER</small><div class="al-stat-pills">'+
       '<div><small>OPEN</small><b class="cyan mono">'+allOpen.length+'</b></div>'+
       '<div><small>W/L</small><b class="mono">'+winTotal+'/'+lossTotal+'</b></div>'+
       '<div><small>WIN%</small><b class="amber mono">'+winPct+'</b></div>'+
     '</div></div>'+
     '<div class="al-tracker-grid">'+
       '<div class="al-tbox"><small>BOOKED (EXITS)</small><b class="mono '+(bookedNet>=0?'green':'red')+'">'+signedMoney(bookedNet)+'</b><small class="muted mono">W '+signedMoneyInt(bookedProfit)+' • L '+signedMoneyInt(bookedLoss)+'</small></div>'+
       '<div class="al-tbox"><small>LIVE OPEN</small><b class="mono '+(floatingGross>=0?'green':'red')+'">'+signedMoneyInt(floatingGross)+'</b><small class="muted">'+allOpen.length+' active</small></div>'+
       '<div class="al-tbox"><small>IF HELD (LTP)</small><b class="mono '+(floatingGross>=0?'green':'red')+'">'+signedMoneyInt(floatingGross)+'</b><small class="muted">No SL/Exit</small></div>'+
     '</div>'+
     '<div class="row between"><small>Est. Intraday Charges: <span class="red mono">−₹'+num(estChargesTotal,2)+'</span></small><small class="mono '+(netTotal>=0?'green':'red')+'"><b>Net P&L: '+signedMoneyInt(netTotal)+'</b></small></div>'+
     '<small class="muted">SL: 2-Touch DEMA '+slPeriod+' ('+(params().sl_body||30)+'% body) • No Fixed Target • Auto-Exit '+sqOff+' IST. Tap Qty to adjust.</small>'+
   '</div>'+
   '<div class="panel al-analytics-bar stack"><div class="row between"><div class="row"><small class="cyan"><b>ANALYTICS</b></small><small class="muted">'+allClosed.length+' closed • curve appears on exit</small></div>'+btn(state.showAnalytics?'HIDE':'SHOW','toggle-analytics','quiet')+'</div>'+(state.showAnalytics?'<canvas class="spark" data-chart="equity"></canvas>':'')+'</div>'+
   '<div class="al-chips-scroll">'+filters.map(([lbl,cnt])=>chip(lbl+' ('+cnt+')','history-kind',tabKind===lbl,'data-id="'+safe(lbl)+'"')).join('')+
     chip(state.historyScope,'history-scope',state.historyScope==='All Days','data-id="'+(state.historyScope==='Today'?'All Days':'Today')+'"')+
     ['All','BUY','SELL'].map(t=>chip(t==='All'?'All Sides':t,'history-side',state.historySide===t,'data-id="'+t+'"')).join('')+
   '</div>'+
   (shownOpen.length?'<div class="row between al-sec-head"><span class="cyan">● LIVE OPEN ('+shownOpen.length+')</span><small class="mono '+(floatingGross>=0?'green':'red')+'">Floating: '+signedMoneyInt(floatingGross)+'</small></div><div class="list">'+shownOpen.map(renderPaperCard).join('')+'</div>':'')+
   (shownClosed.length?'<div class="row between al-sec-head"><span class="muted">● CLOSED ('+shownClosed.length+')</span><small class="mono '+(bookedNet>=0?'green':'red')+'">Booked: '+signedMoneyInt(bookedNet)+'</small></div><div class="list">'+shownClosed.map(renderPaperCard).join('')+'</div>':'')+
   (!shownOpen.length&&!shownClosed.length?(shownAlerts.length?'<div class="list">'+shownAlerts.map(t=>'<div class="al-card '+t.side.toLowerCase()+'"><div class="row between al-top"><div class="row al-tags"><span class="al-side '+(t.side==='BUY'?'buy':'sell')+'">'+safe(t.side)+'</span><b class="al-sym" data-act="stock" data-id="'+safe(t.symbol)+'">'+safe(t.symbol)+'</b><span class="al-tag green">'+safe(kind(t)==='6/6 FULL'?'6/6':'3/3')+'</span></div><small class="mono">'+safe(fmtAlertTime(t.ts))+'</small></div><div class="row between"><span class="al-entry-txt '+(t.side==='BUY'?'green':'red')+'">Alert @ '+money(t.price)+'</span>'+btn('View chart','stock','quiet','data-id="'+safe(t.symbol)+'"')+'</div></div>').join('')+'</div>':'<div class="empty">No recorded alerts yet. Connect Kotak Neo or try Demo to see live cards.</div>'):'')+
 '</div>';
}
const fields=[['vwap','Rolling VWAP Period','Trailing volume-weighted average price window (default 30)',1,200,1],['dema','DEMA Period','Double Exponential Moving Average length (default 30)',1,200,1],['atr','ATR Period','Average True Range smoothing (default 14)',2,100,1],['orb','ORB Opening Range (minutes)','From 09:15 IST; must be a multiple of candle timeframe',5,60,1],['vol_period','Volume Average Period','Previous completed candles (current excluded)',1,200,1],['vol_ratio','Minimum Volume Ratio','Current volume / average — minimum multiplier',.01,100,.01],['min_atr','Min ATR Volatility (%)','ATR / close × 100',0,100,.01],['sl_dema','SL DEMA Period (2-Touch Close)','Two consecutive completed candles touching DEMA',1,200,1],['sl_body','SL Candle Body Percentage','Min opposite-side body % on second DEMA touch',5,100,1],['poll_seconds','Server collection interval (seconds)','REST polling; actual cycle depends on broker response and rate limits',60,1800,1]];
function parameterScreen(){const p=params();return '<div class="page">'+header('Indicator Parameters','Configure scanner · Kotak Neo API',btn('Reset defaults','reset','quiet'))+'<form id="params-form" class="stack"><div class="panel stack"><h3>INDICATORS</h3><div class="two-col">'+fields.slice(0,7).map(field).join('')+'</div><div class="metric-grid">'+metric('LOW','<1.5%','red')+metric('MEDIUM','1.5–2.5%','amber')+metric('EXCELLENT','2.5–4.0%','green')+metric('HIGH','>4.0%','cyan')+'</div></div><div class="panel stack"><h3>CANDLE TIMEFRAME & REFRESH</h3><div class="two-col"><div class="field"><label for="timeframe">Candle Timeframe</label><select id="timeframe" name="timeframe">'+opt([1,3,5,15].map(t=>[t,t+'m']),p.timeframe)+'</select></div>'+field(fields.at(-1))+'</div></div><div class="panel stack"><h3>STOP LOSS / SQUARE-OFF</h3><div class="two-col">'+fields.slice(7,9).map(field).join('')+'</div><div class="field"><label>Automatic Square-Off (IST)</label><input name="square_off" type="time" required value="'+String(Math.floor(p.square_off/60)).padStart(2,'0')+':'+String(p.square_off%60).padStart(2,'0')+'"><small>First usable broker quote at or after cutoff; no candle-close wait.</small></div>'+field(['quantity','Paper quantity','Per simulated trade; default 1',1,100000,1])+'</div><button class="primary" type="submit">Save Params</button></form></div>';function field([id,title,sub,min,max,step]){return '<div class="field"><label for="p-'+id+'">'+safe(title)+'</label><small>'+safe(sub)+'</small><input id="p-'+id+'" name="'+id+'" type="number" required min="'+min+'" max="'+max+'" step="'+step+'" value="'+safe(p[id])+'"></div>'}}
function brokerScreen(){const d=state.data,fc=feedCfg(),ks=fc.kotak||{},prof=fc.profile||{},connected=Boolean(ks.connected||d.status?.mode==='KOTAK'),showForm=!connected||state.showBrokerForm;return '<div class="page">'+header('Broker Connection','Direct Kotak Neo API v2',statusBadge())+
'<div class="chips">'+chip('Kotak Neo','broker-choice',true,'data-id="Kotak Neo"')+chip('Dhan','broker-choice',false,'data-id="Dhan"')+chip('Groww','broker-choice',false,'data-id="Groww"')+chip('Angel One','broker-choice',false,'data-id="Angel One"')+'</div>'+
'<div class="panel stack"><div class="row between"><h2>Kotak Neo Live Feed</h2>'+(prof.saved?btn('Clear Saved Key','broker-clear-profile','negative'):'')+'</div><p class="smalltext">'+safe(d.status.status)+'</p>'+
(prof.saved?'<div class="panel connect-panel row between"><small><b>Saved Profile:</b> Key '+safe(prof.tokenMasked)+' · UCC '+safe(prof.ucc)+' · Mobile '+safe(prof.mobile)+' (encrypted locally)</small>'+badge('SAVED','green')+'</div>':'')+
(ks.lastError?'<div class="panel amber"><small>'+safe(ks.lastError)+'</small></div>':'')+
(connected?'<div class="panel green row between"><div><b>Kotak Neo connected</b><br><small>Account: '+safe(ks.uccMasked||'Active session')+' · Live data saving automatically (30-day rolling)</small></div><div class="row">'+btn('Fetch 2-Day History','backfill-history')+btn(state.showBrokerForm?'Hide API Form':'Update API Key','broker-toggle-form')+btn('Disconnect','broker-disconnect')+'</div></div>':'')+
(showForm?(!isSecureForCreds()?'<div class="panel amber">For security, enter broker credentials over HTTPS or localhost (<code>http://127.0.0.1:3000</code> in the desktop app).</div>':'')+
'<form id="broker-form" class="stack"><div class="field"><label>Consumer Token (API Key)</label><input type="password" name="token" '+(prof.saved?'':'required')+' autocomplete="off" placeholder="'+(prof.saved?'Saved ('+safe(prof.tokenMasked)+') — leave blank to keep':'API access token from Kotak Neo dashboard')+'"></div><div class="two-col"><div class="field"><label>Unique ID (UCC)</label><input name="ucc" required autocomplete="off" value="'+safe(prof.ucc||'')+'" placeholder="e.g. AB123"></div><div class="field"><label>Mobile Number</label><input name="mobile" type="tel" required autocomplete="off" value="'+safe(prof.mobile||'')+'" placeholder="10-digit registered mobile"></div><div class="field"><label>6-digit TOTP</label><input name="totp" type="password" inputmode="numeric" maxlength="6" required autocomplete="off" placeholder="From Authenticator app"></div><div class="field"><label>MPIN</label><input name="mpin" type="password" inputmode="numeric" maxlength="6" required autocomplete="off" placeholder="6-digit Kotak MPIN"></div></div><label class="row"><input type="checkbox" name="remember" checked><small>Save API Key, UCC & Mobile (encrypted) for next login — TOTP & MPIN are never saved.</small></label><div class="row"><button type="submit" class="primary">Verify Kotak Neo Login</button>'+(prof.saved?btn('Clear Saved Key','broker-clear-profile'):'')+'</div></form>':'')+
'</div>'+(!isFeedConnected()?'<div class="panel stack"><h3>Offline Strategy Simulator (Demo Data)</h3><small>Explicit demo only. No demo candles or signals are stored as live data.</small>'+btn(state.demo?'Exit Demo':'Try Demo','demo','primary')+'</div>':'')+'</div>'}
function serverScreen(){const d=state.data,st=d.status,fc=feedCfg(),ret=fc.retention||{},bf=fc.backfill||{};return '<div class="page">'+header('Storage & Status','Kotak Neo API · 30-day rolling store',btn('↻','refresh','icon cyan'))+'<div class="panel stack"><div class="row between"><h3>30-Day Data Storage & Historical Backfill</h3>'+badge((ret.daysSaved||0)+' / '+(ret.maxDays||30)+' DAYS','cyan')+'</div><div class="metric-grid">'+metric('SAVED DAYS',String(ret.daysSaved||0),'cyan')+metric('AUTO-DELETE','> 30 Days','amber')+metric('CANDLES',String(ret.candleCount||0))+metric('QUOTES',String(ret.quoteCount||0))+'</div><small>'+safe(bf.message||'Fetches last 2 trading days on connect; live data keeps saving daily and data older than 30 days auto-deletes.')+(ret.earliestDate?' · Range: '+safe(ret.earliestDate)+' → '+safe(ret.latestDate):'')+'</small>'+(isFeedConnected()?'<div class="row">'+btn(bf.running?'Backfilling…':'Fetch Last 2 Days','backfill-history','primary',bf.running?'disabled':'')+'</div>':'<div class="row">'+btn('Connect Kotak Neo API','tab','primary','data-id="Broker"')+'</div>')+'</div><div class="panel stack"><div class="row between"><h3>Local Runtime Status</h3>'+statusBadge()+'</div><p>'+safe(st.status)+'</p><div class="metric-grid">'+metric('CATALOG',d.catalog.length,'cyan')+metric('FRESH',d.fresh_count,'green')+metric('COLLECTED',st.completed??0)+metric('CYCLE TOTAL',st.total??0)+'</div><p class="smalltext">Last cycle: '+(st.last_cycle?new Date(st.last_cycle).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'}):'—')+' IST</p><p>Saved session: <b>'+safe(d.date)+'</b></p><p class="smalltext">CPR: '+safe(st.cpr_status||'Waiting for previous-session collection')+'</p><p class="smalltext">FII/DII: '+safe(st.cash_feed||'Awaiting NSE')+' · VIX: '+safe(st.vix_feed||'Awaiting NSE')+'</p></div><div class="panel stack"><h3>This App URL</h3><input readonly value="'+safe(location.origin)+'"><p class="smalltext">Local desktop / browser address for Trade Desk Neo Plus.</p>'+btn('Backup database','backup','primary')+'</div><div class="panel stack"><h3>Collection errors ('+Object.keys(st.errors||{}).length+')</h3>'+(Object.entries(st.errors||{}).slice(0,40).map(([k,v])=>'<div class="row between"><b>'+safe(k)+'</b><small>'+safe(v)+'</small></div>').join('')||'<small>No recorded collection errors.</small>')+'</div>'+btn('Sign out','logout')+'</div>'}
function setting(key,title,desc){return '<label class="switch"><span><b>'+safe(title)+'</b><small>'+safe(desc)+'</small></span><input type="checkbox" data-pref="'+key+'" '+(prefs()[key]?'checked':'')+'></label>'}
function settingsScreen(){return '<div class="page">'+header('Settings','Alerts & delivery · Kotak Neo API')+'<div class="panel"><h3>MASTER ALERTS & DELIVERY</h3>'+setting('alerts','All App Alerts (Master Switch)','Enable newly observed live alerts on this app')+setting('banner','In-App Live Alert Banner','Show popup in this web page')+setting('history','Save to Alert History','Persist new observed alerts')+'</div><div class="panel"><h3>ALERT SOURCES</h3>'+setting('buy','BUY Signal Alerts','ORB, VWAP and DEMA aligned UP')+setting('sell','SELL Signal Alerts','ORB, VWAP and DEMA aligned DOWN')+setting('index','Index Alerts','Benchmarks included')+'</div><div class="panel"><h3>CONFLUENCE & RISK RULES</h3>'+setting('paper','Live Paper Tracking','Independent 3/3 and 6/6 paper trades; no real orders')+setting('full_alerts','6/6 Full Match Alerts','Separate full-match alerts and paper trades')+setting('net_charges','Estimated Charges / Net P&L','Show estimated net rather than gross paper P&L')+setting('demo_alerts','Demo Simulator Alerts','Simulated entries only; 3/3 max 5 BUY and 5 SELL')+setting('entry_window','Entry Time Window','09:30–14:45 IST only')+setting('nifty_alignment','NIFTY 50 Trend Alignment','Block BUY below −0.15% and SELL above +0.15% when benchmark data is available')+setting('leader_overtake','Leader Overtake Alerts','Notify if the previous leader held rank #1 at least 60 seconds')+'<p class="smalltext">Leader notifications require an open browser; enable browser permission for desktop popups. Android-specific OB filters are not enabled in this PC port.</p></div><div class="panel row between"><div><h3>About Trade Desk · Neo pluse</h3><small>Direct Kotak Neo API desktop & web edition</small></div>'+btn('Sign out','logout')+'</div></div>'}
function canvasPrepare(el){const box=el.getBoundingClientRect(),w=Math.max(1,box.width),h=Math.max(1,box.height),dpi=Math.min(devicePixelRatio||1,2);el.width=w*dpi;el.height=h*dpi;const c=el.getContext('2d');c.scale(dpi,dpi);c.font='10px Inter,Arial';return{c,w,h}}
function plotCandle(el,r){if(!r)return;const {c,w,h}=canvasPrepare(el),cs=r.candles;if(!cs.length){c.fillStyle='#94A3B8';c.textAlign='center';c.fillText('Awaiting completed candles',w/2,h/2);return}const a0=a(r),l={vw:a0.vwap_series||[],de:a0.dema_series||[]},left=12,right=55,top=12,btm=h-48,vals=cs.flatMap(x=>[x.h,x.l]).concat(l.vw.filter(x=>x!=null),l.de.filter(x=>x!=null),[a0.orb_high,a0.orb_low].filter(x=>x!=null)),lo=Math.min(...vals),hi=Math.max(...vals),pad=Math.max((hi-lo)*.08,hi*.0001),y=v=>top+(hi+pad-v)/(hi-lo+2*pad)*(btm-top-25),step=(w-left-right)/cs.length,x=i=>left+step*(i+.5);
c.strokeStyle='#23324E';for(let i=0;i<=5;i++){let v=lo-pad+(hi-lo+pad*2)*i/5,yy=y(v);c.beginPath();c.moveTo(left,yy);c.lineTo(w-right,yy);c.stroke();c.fillStyle='#94A3B8';c.textAlign='left';c.fillText(num(v),w-right+4,yy+3)}
const maxV=Math.max(1,...cs.map(d=>d.v));cs.forEach((d,i)=>{const xx=x(i),color=d.c>=d.o?'#00D09C':'#FF4D6A';c.strokeStyle=color;c.fillStyle=color;c.beginPath();c.moveTo(xx,y(d.h));c.lineTo(xx,y(d.l));c.stroke();c.fillRect(xx-Math.max(1,step*.31),Math.min(y(d.o),y(d.c)),Math.max(2,step*.62),Math.max(1,Math.abs(y(d.o)-y(d.c))));c.globalAlpha=.35;c.fillRect(xx-step*.3,h-24-16*d.v/maxV,Math.max(1,step*.6),16*d.v/maxV);c.globalAlpha=1;});
function line(series,color){c.strokeStyle=color;c.lineWidth=1.5;c.beginPath();let active=false;series.forEach((v,i)=>{if(v==null){active=false;return}if(active)c.lineTo(x(i),y(v));else{c.moveTo(x(i),y(v));active=true}});c.stroke()}
line(l.vw,'#38BDF8');line(l.de,'#A78BFA');c.setLineDash([5,4]);c.strokeStyle='#F5B041';for(const v of [a0.orb_high,a0.orb_low])if(v!=null){c.beginPath();c.moveTo(left,y(v));c.lineTo(w-right,y(v));c.stroke()}c.setLineDash([]);c.fillStyle='#94A3B8';c.textAlign='center';for(let i=0;i<cs.length;i+=Math.max(1,Math.ceil(cs.length/5)))c.fillText(time(cs[i].ts),x(i),h-5);
}
function spark(el,points){const {c,w,h}=canvasPrepare(el);if(points.length<2){c.fillStyle='#94A3B8';c.textAlign='center';c.fillText('Not enough intraday points',w/2,h/2);return}const vs=points.map(p=>p.v),lo=Math.min(...vs),hi=Math.max(...vs),pad=Math.max(.0001,(hi-lo)*.1),x=i=>12+i*(w-24)/(points.length-1),y=v=>10+(hi+pad-v)/(hi-lo+2*pad)*(h-36);c.strokeStyle='#23324E';for(let i=0;i<4;i++){let yy=10+(h-36)*i/3;c.beginPath();c.moveTo(10,yy);c.lineTo(w-10,yy);c.stroke()}c.strokeStyle='#22D3EE';c.lineWidth=2;c.beginPath();points.forEach((v,i)=>i?c.lineTo(x(i),y(v.v)):c.moveTo(x(i),y(v.v)));c.stroke();c.fillStyle='#94A3B8';c.textAlign='left';c.fillText(time(points[0].t),12,h-5);c.textAlign='right';c.fillText(time(points.at(-1).t),w-12,h-5)}
function drawCharts(){for(const el of $$('canvas[data-chart]')){if(el.offsetWidth===0)continue;const type=el.dataset.chart;if(type==='candle')plotCandle(el,rows().find(r=>r.instrument.id===el.dataset.id));else if(type==='vix')spark(el,(rows().find(r=>r.instrument.id==='IDX_INDIAVIX')?.candles||[]).map(c=>({t:c.ts,v:c.c})));else if(type==='equity'){const closed=(state.data?.papers||[]).filter(t=>t.exit_reason&&t.exit_ts).sort((a,b)=>a.exit_ts-b.exit_ts);let sum=0;const pts=closed.map(t=>{sum+=(prefs().net_charges?t.net_pnl:t.gross_pnl)||0;return{t:t.exit_ts,v:sum}});spark(el,pts)}else{const m={};for(let r of equities())if(r.prev_close>0)for(let c of r.candles){const v=m[c.ts]??={u:0,d:0};if(c.c>r.prev_close)v.u++;else if(c.c<r.prev_close)v.d++}spark(el,Object.entries(m).map(([t,v])=>({t:Number(t),v:v.d?v.u/v.d:v.u||1})).sort((a,b)=>a.t-b.t))}}}
function openDialog(html){$('#dialog-content').innerHTML=html;const dlg=$('#dialog');if(!dlg.open)dlg.showModal()}
$('#dialog-close').onclick=()=>$('#dialog').close();
async function loadHistory(){if(state.loadingHistory)return;state.loadingHistory=true;try{const d=await api('/api/web/history');state.history=d.alerts;state.paperHistory=d.papers}catch(e){toast(e.message)}finally{state.loadingHistory=false;render()}}
let actionBusy=false;
document.addEventListener('click',async e=>{const el=e.target.closest('[data-act]');if(!el||!state.authed)return;const act=el.dataset.act,id=el.dataset.id;
if(['fav','pin','stock'].includes(act))e.stopPropagation();if(actionBusy&&['fav','add-custom','backup','logout'].includes(act))return;
try{switch(act){
case 'tab':state.tab=id;state.mobileDetail=false;render();if(id==='Alerts'&&state.historyScope==='All Days')loadHistory();return;
case 'stock':state.tab='Scanner';state.selected=id;state.mobileDetail=true;render();return;
case 'back':state.mobileDetail=false;break;
case 'refresh':await refresh();return;
case 'demo':state.demo=!state.demo;state.date=null;state.loaded=false;state.seenAlerts.clear();seenLeaders.clear();await refresh();return;
case 'group':state.group=id;break;case 'filter':state.filter=id;break;case 'favs':state.favsOnly=!state.favsOnly;break;
case 'atr':state.atr=!state.atr;break;case 'vol':state.vol=!state.vol;break;case 'triple':state.triple=!state.triple;break;case 'full':state.full=!state.full;break;
case 'clear':Object.assign(state,{search:'',group:'All',filter:'All',sort:'Momentum',atr:false,vol:false,triple:false,full:false,orb:'All',count:'All',favsOnly:false});break;
case 'detail-side':state.detailSide=id;break;
case 'pin':state.pinned=state.pinned.includes(id)?state.pinned.filter(x=>x!==id):[...state.pinned,id];localStorage.setItem('td-pinned',JSON.stringify(state.pinned));break;
case 'fav':if(state.demo){toast('Exit demo to change shared watchlist');return}actionBusy=true;await api('/api/native/watch',{symbol:id,action:state.data.watch.includes(id)?'remove':'add'});await refresh();return;
case 'add':openDialog('<h2>Add Stock</h2><form id="custom-form" class="stack"><label for="stock-symbol">NSE symbol</label><input id="stock-symbol" required pattern="[A-Za-z0-9&._-]{1,30}" placeholder="e.g. ITC"><button class="primary" type="submit">Add to favorites / catalog</button></form>');return;
case 'heat-mode':state.heatMode=id;break;
case 'heat-scope':state.heatScope=id;state.heatSector=null;break;
case 'heat-sector':state.heatSector=id;state.heatSearch='';break;
case 'heat-back':state.heatSector=null;state.heatSearch='';break;
case 'heat-refresh':if(!state.demo){try{await api('/api/web/refresh-nse',{})}catch{}}await refresh();return;
case 'theme':state.theme=state.theme==='light'?'dark':'light';localStorage.setItem('td-theme',JSON.stringify(state.theme));applyTheme();render();return;
case 'leader-kind':state.historyLeaderKind=id;leaderHistory();return;
case 'history-scope':state.historyScope=id;if(id==='All Days'&&!state.demo){await loadHistory();return}break;
case 'leader-history':state.historyLeaderKind='All';leaderHistory();return;case 'strategy':state.strategy=id;break;case 'history-side':state.historySide=id;break;case 'history-kind':state.historyKind=id;break;
case 'broker-toggle-form':state.showBrokerForm=!state.showBrokerForm;break;
case 'broker-disconnect':actionBusy=true;state.showBrokerForm=false;await api('/api/web/broker/disconnect',{});toast('Kotak session disconnected');await refresh();return;
case 'broker-clear-profile':actionBusy=true;{const r=await api('/api/web/broker/clear-profile',{});toast(r.message||'Saved key cleared');await refresh();return}
case 'backfill-history':actionBusy=true;toast('Fetching last 2 trading days in background…');{const r=await api('/api/web/backfill-history',{});toast(r.message||'Historical backfill done');await refresh();return}
case 'toggle-analytics':state.showAnalytics=!state.showAnalytics;break;
case 'paper-qty':openDialog('<h2>Update Quantity</h2><form id="qty-form" class="stack"><input type="hidden" name="id" value="'+safe(id)+'"><label for="qty-input">Quantity</label><input id="qty-input" name="quantity" type="number" min="1" max="100000" required value="'+safe(el.dataset.qty||1)+'"><button class="primary" type="submit">Save Quantity</button></form>');return;
case 'paper-del':if(state.demo){state.data.papers=(state.data.papers||[]).filter(t=>String(t.id)!==String(id));break}await api('/api/web/paper/delete',{id:Number(id)});toast('Removed paper trade');await refresh();return;
case 'alerts-clear':if(state.demo){state.data.alerts=[];state.data.papers=[];break}await api('/api/web/alerts/clear',{});toast('Recorded alerts cleared');await refresh();return;
case 'broker-choice':if(id!=='Kotak Neo')toast(id+' adapter is not available yet — use Kotak Neo.');return;
case 'backup':actionBusy=true;{const b=await api('/api/backup',{});toast('Saved backup: '+b.filename);return}
case 'logout':actionBusy=true;await api('/api/logout',{});state.data=null;state.demo=false;state.seenAlerts.clear();showLogin();return;
case 'reset':{const defs={vwap:30,dema:30,atr:14,orb:15,vol_period:20,vol_ratio:1,min_atr:.10,sl_dema:30,sl_body:30,poll_seconds:300,timeframe:5,square_off:'14:59',quantity:1};for(const [k,v]of Object.entries(defs)){const el=$('#params-form [name="'+k+'"]');if(el)el.value=v}toast('Defaults loaded; click Save Params');return}
case 'export':{const hist=state.historyScope==='Today'?state.data.alerts||[]:state.history;const csv='strategy,symbol,day,side,candle_close_ist,observed_ist,price\n'+hist.filter(x=>(state.historySide==='All'||x.side===state.historySide)&&(state.strategy==='Both'||x.strategy===state.strategy)).map(x=>[x.strategy||'3/3 CORE',x.symbol,x.day,x.side,time(x.ts),time(x.observed_at),x.price].join(',')).join('\n');const url=URL.createObjectURL(new Blob([csv],{type:'text/csv'})),a=document.createElement('a');a.href=url;a.download='TradeDesk-alerts.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);return}
}render()}catch(e){toast(e.message)}finally{actionBusy=false}});
document.addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.matches('article[role=button]'))e.target.click()});
document.addEventListener('input',e=>{const key={search:'search','heat-search':'heatSearch'}[e.target.id];if(key){state[key]=e.target.value;render()}});
document.addEventListener('change',async e=>{const el=e.target,key={sort:'sort',orb:'orb',count:'count',sector:'sector'}[el.id];if(key){state[key]=el.value;render();return}if(el.id==='date'){state.date=el.value||null;await refresh();return}if(el.dataset.pref){try{if(el.dataset.pref==='leader_overtake'&&el.checked&&'Notification' in window&&Notification.permission==='default')Notification.requestPermission();const p=await api('/api/web/preferences',{[el.dataset.pref]:el.checked});state.data.preferences=p;toast('Saved');if(state.demo&&el.dataset.pref==='demo_alerts')await refresh()}catch(e){toast(e.message);el.checked=!el.checked}}});
document.addEventListener('submit',async e=>{if(!['params-form','broker-form','custom-form','qty-form'].includes(e.target.id))return;e.preventDefault();const f=e.target,b=f.querySelector('button[type=submit]');if(b)b.disabled=true;try{if(f.id==='params-form'){const values=Object.fromEntries([...new FormData(f)].map(([k,v])=>[k,k==='square_off'?Number(v.split(':')[0])*60+Number(v.split(':')[1]):Number(v)]));await api('/api/web/params',values);toast('Shared parameters saved');await refresh()}
else if(f.id==='broker-form'){const fd=new FormData(f);const values={token:fd.get('token')||'',ucc:fd.get('ucc')||'',mobile:fd.get('mobile')||'',totp:fd.get('totp')||'',mpin:fd.get('mpin')||'',remember:fd.get('remember')==='on'};f.querySelector('[name="totp"]').value='';f.querySelector('[name="mpin"]').value='';const res=await api('/api/web/broker',values);state.showBrokerForm=false;toast(res.message||'Kotak session connected');await refresh()}
else if(f.id==='qty-form'){const fd=new FormData(f);const id=Number(fd.get('id')),qty=Number(fd.get('quantity'));if(state.demo){const t=(state.data.papers||[]).find(p=>Number(p.id)===id);if(t)t.quantity=qty;$('#dialog').close();render();toast('Demo qty updated');return}await api('/api/web/paper/qty',{id,quantity:qty});$('#dialog').close();toast('Quantity updated');await refresh()}
else{const symbol=$('#stock-symbol').value.trim().toUpperCase();if(state.demo)throw new Error('Exit demo to edit catalog');await api('/api/native/watch',{symbol,action:'add'});$('#dialog').close();toast(symbol+' added');await refresh()}
}catch(e){toast(e.message)}finally{if(b)b.disabled=false}});
let resizeTimer;window.addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(drawCharts,120)});
(async()=>{try{const h=await api('/api/health');h.authenticated?showApp():showLogin()}catch(e){showLogin();$('#login-error').textContent='Cannot connect to PC server: '+e.message}})();
