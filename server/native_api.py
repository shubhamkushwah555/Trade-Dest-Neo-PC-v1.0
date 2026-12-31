"""Versioned native app data contract. Scanner results and candles from one DB read."""
from datetime import datetime,timedelta
from engine import analyze,day,now_ms,mins,IST,session_time,complete_session
import store
import re
from trading import pnl,ranks,cutoff
from engine import stop_loss,dema

def snapshot(worker, requested_date=None):
    now=now_ms()
    s=store.settings()
    p=s['params']
    tf=p['timeframe']
    today=day(now)
    dates=store.day_options('kotak',tf)
    date=today if today in dates or not dates or (datetime.fromtimestamp(now/1000,IST).weekday()<5 and 555<=mins(now)<930) else dates[0]
    if requested_date is not None:date=requested_date
    groups,fetch=store.snapshot('kotak',tf,date)
    prev_date=store.cpr_reference(date,tf)
    # For already collected consecutive weekdays a stored session suffices.
    # For gaps/holidays wait until the collector identifies the preceding session.
    if not prev_date:
        candidate=datetime.fromisoformat(date)-timedelta(days=1)
        while candidate.weekday()>=5:candidate-=timedelta(days=1)
        if candidate.date().isoformat() in dates:prev_date=candidate.date().isoformat()
    prev_groups=store.snapshot('kotak',tf,prev_date)[0] if prev_date else {}

    catalog=store.all_catalog(s)
    status=worker.status()
    market=datetime.fromtimestamp(now/1000,IST).weekday()<5 and date==today and 555<=mins(now)<930
    quotes=store.quote_snapshot(date)
    cash=store.external('cash',date,earlier=True)
    vix=store.external('vix',date,earlier=True)
    sectors=store.external('sectors',date) or {}
    if market and now-sectors.get('ts',0)>600000:sectors={}
    rows=[]
    timers=store.timer_rows(date,tf);signature=store.param_signature(p)
    for sym in catalog:
        item=catalog[sym]
        candles=[c for c in groups.get(sym,[]) if c.ts+tf*60000<=now]
        result=analyze(candles,p,item['index'],now)
        fresh=bool(market and status['mode']=='KOTAK' and now-result.get('closed_at',0)<=tf*60000+120000)
        # Read-only clock projection; the collector alone writes timer starts.
        for kind,key,side in [('core','triple',result.get('triple')),('full','full',result.get('signal'))]:
            record=timers.get((sym,kind));first=result.get(key+'_start');closed=result.get('closed_at')
            if side in ('UP','DOWN','BUY','SELL') and first is not None:
                valid=record and record['side']==side and record['last_closed']==closed and record['signature']==signature
                start=record['start_ts'] if valid else first
                limit=min(session_time(date,15,30),closed+tf*60000+120000)
                live=bool(fresh and valid and now<=limit)
                end=min(now,limit) if live else min(now,limit,record['observed_at'] if valid else closed)
                result[key+'_timer']={'start':start,'end':max(start,end),'until':limit,'running':live}
        # CPR only when the prior saved trading session is complete.
        prev=complete_session(prev_groups.get(sym,[]),prev_date,tf) if prev_date else []
        cpr=None
        if prev:
            high=max(c.h for c in prev);low=min(c.l for c in prev);close=prev[-1].c
            pivot=(high+low+close)/3;bc=(high+low)/2;tc=2*pivot-bc
            bottom,top=sorted([bc,tc]);width=(top-bottom)/pivot*100
            cpr=dict(pivot=pivot,bc=bottom,tc=top,width=width,date=prev_date,
                direction='UP' if result.get('close',0)>top else 'DOWN' if 0<result.get('close',0)<bottom else 'IN' if result.get('close') else 'WAIT')
        # Do not synthesize previous close or quote information.
        quote=quotes.get(sym,{})
        quote_source='Kotak quote' if quote.get('price') else None
        if sym=='IDX_INDIAVIX' and vix and not candles and (not quote.get('price') or not quote.get('ts') or vix['ts']>=quote['ts']):
            quote=vix;quote_source=vix['source']
        rows.append({'instrument':item,'candles':[c.__dict__ for c in candles],
                     'analysis':result,'cpr':cpr,'fresh':fresh,'fetched_at':fetch.get(sym),
                     'prev_close':quote.get('prev_close'), 'quote_price':quote.get('price'), 'quote_ts':quote.get('ts'), 'quote_source':quote_source, 'open_interest':quote.get('open_interest'),
                     'oi_change_pct':quote.get('oi_change_pct')})
    current,history,events=store.leader_snapshot(date,now)
    for run in current.values():
        limit=session_time(date,15,15)
        run['running']=bool(market and status['mode']=='KOTAK' and not run['end_ts'] and now<limit)
        run['until']=limit
        run['display_end']=run['end_ts'] or (min(now,limit) if run['running'] else run['updated_at'])
    papers=store.trades(date)
    for t in papers:
        if t['exit_reason']:continue
        # First-touch progress; the independent exit loop owns closing trades.
        if t['day']==date:
            bars=groups.get(t['symbol'],[])
            if bars and bars[-1].ts>=t['signal_close_ts'] and bars[-1].ts+tf*60000<=now:
                sl_line=dema(bars,p['sl_dema'])[-1]
                if sl_line is not None and bars[-1].l<=sl_line<=bars[-1].h:t['sl_touch_count']=1
        q=store.quote_snapshot(t['day']).get(t['symbol'],{}) if t['day']!=date else quotes.get(t['symbol'],{})
        if q.get('price') and q.get('ts') and day(q['ts'])==t['day']:
            g,c,n=pnl(t['side'],t['entry_price'],q['price'],t['quantity'])
            t.update(mark_price=q['price'],mark_ts=q['ts'],open_gross=g,open_net=n)
    return dict(version=1,date=date,now=now,params=p,watch=s['watch'],status=status,rows=rows,
                fresh_count=sum(r['fresh'] for r in rows),papers=papers,catalog=list(catalog.values()),dates=dates,
                alerts=store.combined_alerts(date),preferences=store.web_preferences(),cash_flow=cash,cpr_reference=prev_date,leaders=current,leader_history=history,leader_events=events,sector_indices=sectors.get('values',{}))

# Native clients send only the fields edited, not stale watchlists or other clients' settings.
def patch_params(body,current,validate):
    if not isinstance(body,dict) or not body or not set(body)<=set(current['params'])-{'paper','poll_seconds'}:
        raise ValueError('Unknown native scanner setting')
    return validate({**current,'params':{**current['params'],**body}},current)

def patch_watch(body,current,validate):
    if not isinstance(body,dict) or set(body)!={'symbol','action'}:
        raise ValueError('Invalid watchlist edit')
    symbol=body['symbol']
    action=body['action']
    if not isinstance(symbol,str) or not re.fullmatch(r'[A-Z0-9&._-]{1,30}',symbol) or action not in ('add','remove'):
        raise ValueError('Invalid watchlist symbol or action')
    watch=list(current['watch'])
    custom=list(current.get('custom',[]))
    if action=='add':
        if symbol not in store.all_catalog(current):custom.append({'id':symbol})
        if symbol not in watch:watch.append(symbol)
    else:
        watch=[x for x in watch if x!=symbol]
    return validate({**current,'watch':watch,'custom':custom},current)

def demo_snapshot(worker):
    # Explicit preview only. Never stored, never fed to live alerts or paper trading.
    import random, math
    from engine import Candle,session_time
    s=store.settings();p=s['params'];catalog=store.all_catalog(s);now=now_ms()
    date=day(now);begin=session_time(date,9,15);tf=p['timeframe']*60000
    end=begin+max(1,375//p['timeframe'])*tf
    rows=[];candidates=[];pref=store.web_preferences()
    for j,item in enumerate(catalog.values()):
        rnd=random.Random(1000+j);base=100+rnd.random()*1800
        if item['id']=='IDX_INDIAVIX':base=14.3
        elif item['index']:base=23000+rnd.random()*40000
        trend=(rnd.random()-.5)*.0013;last=base;cs=[]
        for i in range((end-begin)//tf):
            o=last;last=o*(1+trend+rnd.uniform(-.002,.002));h=max(o,last)*(1+rnd.uniform(.0001,.001));l=min(o,last)*(1-rnd.uniform(.0001,.001))
            cs.append(Candle(begin+i*tf,o,h,l,last,0 if item['index'] else rnd.randint(7000,100000)))
        a=analyze(cs,p,item['index'],end)
        for key,side in [('triple',a.get('triple')),('full',a.get('signal'))]:
            if a.get(key+'_start') and side in ('UP','DOWN','BUY','SELL'):
                a[key+'_timer']={'start':now-max(0,end-a[key+'_start']),'end':now,'until':None,'running':True}
        if pref['demo_alerts']:
            for k,c in enumerate(cs):
                for strategy,sig in [('3/3 CORE',a['triple_series'][k]),('6/6 FULL',a['signal_series'][k])]:
                    side={'UP':'BUY','DOWN':'SELL'}.get(sig,sig)
                    if side in ('BUY','SELL'):candidates.append((c.ts+tf,item['id'],strategy,side,c.c,cs))
        rows.append(dict(instrument=item,candles=[c.__dict__ for c in cs],analysis=a,fresh=False,fetched_at=None,prev_close=base,quote_price=None,quote_ts=None,open_interest=None,oi_change_pct=None))
    papers=[];alerts=[];seen=set();available={};counts={'BUY':0,'SELL':0}
    for ts,symbol,strategy,side,price,cs in sorted(candidates,key=lambda x:(x[0],x[1],x[2])):
        key=(strategy,symbol,side)
        if key in seen or available.get((strategy,symbol),0)>ts:continue
        if strategy=='3/3 CORE' and counts[side]>=5:continue
        if not pref[side.lower()] or (catalog[symbol]['index'] and not pref['index']) or (strategy=='6/6 FULL' and not pref['full_alerts']):continue
        seen.add(key)
        if strategy=='3/3 CORE':counts[side]+=1
        sl=stop_loss(cs,ts,side,p,end,True)
        available[(strategy,symbol)]=sl['ts'] if sl else end+1
        g,c,n=pnl(side,price,sl['price'] if sl else None,p['quantity'])
        papers.append(dict(id=len(papers)+1,symbol=symbol,day=date,strategy=strategy,side=side,entry_ts=ts,entry_price=price,signal_close_ts=ts,quantity=p['quantity'],exit_ts=sl['ts'] if sl else None,exit_price=sl['price'] if sl else None,exit_reason=sl['reason'] if sl else None,gross_pnl=g,charges=c,net_pnl=n))
        alerts.append(dict(symbol=symbol,day=date,strategy=strategy,side=side,ts=ts,observed_at=ts,price=price))
    leaders={kind:dict(kind=kind,leader=name,change_pct=pct,start_ts=now,updated_at=now,end_ts=None,running=True,until=None,display_end=now) for kind,(name,pct) in ranks(catalog,{r['instrument']['id']:r['analysis']['close'] for r in rows},{r['instrument']['id']:dict(prev_close=r['prev_close']) for r in rows}).items()}
    return dict(version=1,date=date,now=now,params=p,watch=s['watch'],status={'mode':'DEMO','status':'SIMULATED DATA — preview only'},rows=rows,fresh_count=0,papers=papers,alerts=alerts,catalog=list(catalog.values()),dates=[],preferences=pref,demo=True,leaders=leaders,leader_history=[],leader_events=[])
