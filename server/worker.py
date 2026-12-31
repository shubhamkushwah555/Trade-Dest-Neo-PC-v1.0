import threading,time,json
from datetime import datetime,timedelta
from engine import now_ms,day,mins,IST,session_time,analyze,stop_loss,complete_session
from broker import BrokerError
import store
from external_feed import NSE
from trading import cutoff,ranks
class Worker:
    def __init__(self,broker):
        self.broker=broker;self.stop=threading.Event();self.lock=threading.Lock()
        self.state={'mode':'KOTAK' if broker else 'OFFLINE','status':'Starting' if broker else 'Offline; no broker session','last_cycle':None,'completed':0,'total':0,'errors':{}}
        self.tokens={};self.token_signature=();self.backup_date=None
        self.cpr_key=None;self.cpr_attempted=set();self.cpr_ref=None;self.cpr_finished=False;self.threads=[];self.seen={};self.after_hours_date=None;self.connect_lock=threading.Lock()
    def set(self,**kwargs):
        with self.lock:self.state.update(kwargs)
    def status(self):
        with self.lock:return dict(self.state)
    def connect(self,broker):
        if self.broker is not None:raise ValueError('Broker session already connected; restart to change it')
        self.tokens={};self.token_signature=();self.seen={};self.after_hours_date=None
        self.broker=broker;self.set(mode='KOTAK',status='Connected; waiting for candle collection')
    def observe(self,sym,item,result,p,n):
        # First observation per session/timeframe/symbol initializes timers,
        # but never creates a retrospective alert or paper trade.
        ts=result.get('closed_at',0)
        if not ts:return
        if store.settings()['params']!=p:return
        store.observe_timers(sym,result,p,n)
        key=(day(n),p['timeframe'],sym)
        previous=self.seen.get(key)
        self.seen[key]=max(previous or 0,ts)
        if previous is None or ts<=previous or day(ts)!=day(n) or not 555<=mins(n)<p.get('square_off',899) or n-ts>min(p['timeframe']*60000,120000):return
        pref=store.web_preferences()
        if pref['entry_window'] and not 570<=mins(n)<=885:return
        nifty_change=None
        if pref['nifty_alignment'] and not item['index']:
            q=store.quote_snapshot(day(n)).get('IDX_NIFTY50',{})
            if q.get('prev_close') and q.get('price') and q.get('ts') and day(q['ts'])==day(n) and 0<=n-q['ts']<=p['timeframe']*60000+120000:nifty_change=(q['price']/q['prev_close']-1)*100
        direction={'UP':'BUY','DOWN':'SELL'}.get(result.get('triple'))
        full=result.get('signal')
        for strategy,side in [('3/3 CORE',direction),('6/6 FULL',full)]:
            if side not in ('BUY','SELL') or not pref[side.lower()] or (item['index'] and not pref['index']):continue
            if nifty_change is not None and ((side=='BUY' and nifty_change<-.15) or (side=='SELL' and nifty_change>.15)):continue
            if pref['alerts'] and pref['history']:
                if strategy=='3/3 CORE':store.record_alert(sym,side,ts,n,result['close'])
                elif pref['full_alerts']:store.record_full_alert(sym,side,ts,n,result['close'])
            if pref['paper'] and (strategy=='3/3 CORE' or pref['full_alerts']):
                store.enter(sym,day(n),side,n,result['close'],p,strategy,ts)
    def launch(self):
        for f in (self.loop,self.paper_exit_loop,self.external_loop):
            t=threading.Thread(target=f,daemon=True);t.start();self.threads.append(t)
    def close(self):
        self.stop.set()
        for t in self.threads:t.join(timeout=1)
    def daily(self):
        date=day(now_ms())
        if self.backup_date==date:return
        try:
            store.prune()
            folder=store.DATA/'backups'
            if not list(folder.glob('TradeDesk-'+date.replace('-','')+'-*.sqlite3')):
                store.backup()
            cutoff=datetime.now(IST).timestamp()-30*86400
            for p in folder.glob('TradeDesk-*.sqlite3'):
                if p.stat().st_mtime<cutoff:p.unlink()
            self.backup_date=date
        except Exception:
            self.set(maintenance='Backup failed; check disk permissions')
    def external_loop(self):
        # Independent from Kotak collection. Poll a public snapshot at a modest
        # rate; keep dated last-good data if the endpoint is unavailable.
        nse=NSE();next_cash=0;next_vix=0
        while not self.stop.is_set():
            now=time.monotonic()
            for kind,deadline,interval,fn in (
                ('cash',next_cash,1800,nse.cash),('vix',next_vix,300,nse.vix)):
                if now<deadline or self.stop.is_set():continue
                try:
                    fn();self.set(**{kind+'_feed':'Updated from NSE'})
                except Exception as e:
                    self.set(**{kind+'_feed':'NSE unavailable; cached data only' if not getattr(e,'code',None) else 'NSE HTTP '+str(e.code)+'; cached data only'})
                # HTTP 403/429 and other failures are not bypassed.
                delay=max(interval,1800 if self.status().get(kind+'_feed','').startswith('NSE HTTP') else interval)
                if kind=='cash':next_cash=time.monotonic()+delay
                else:next_vix=time.monotonic()+delay
            self.stop.wait(15)

    def backfill_cpr(self,date,p,items,limit):
        """Find the preceding session using actual benchmark candles, then
        backfill missing complete sessions. Never call observe() on old data."""
        tf=p['timeframe'];key=(date,tf)
        if self.cpr_key!=key:
            self.cpr_key=key;self.cpr_attempted=set();self.cpr_ref=store.cpr_reference(date,tf);self.cpr_finished=False
        if self.cpr_finished:return
        bench='IDX_NIFTY50'
        if not self.cpr_ref:
            self.set(cpr_status='Finding previous trading session')
            if not self.tokens.get(bench):
                self.set(cpr_status='Previous session benchmark unavailable');self.cpr_finished=True;return
            for offset in range(1,11):
                if self.stop.is_set():return
                candidate=(datetime.fromisoformat(date)-timedelta(days=offset)).date().isoformat()
                if datetime.fromisoformat(candidate).weekday()>=5:continue
                cs=store.candles(bench,'kotak',tf,candidate)
                if not cs:
                    cs=self.broker.candles(self.tokens[bench],candidate,tf)
                    cs=[c for c in cs if day(c.ts)==candidate and 555<=mins(c.ts)<930]
                    if cs:store.put(bench,'kotak',tf,cs)
                    if self.stop.wait(1.2):return
                if cs:
                    self.cpr_ref=candidate;store.set_cpr_reference(date,tf,candidate);break
            if not self.cpr_ref:
                self.set(cpr_status='No prior benchmark candles in 10-day lookback');self.cpr_finished=True;return
        prior=self.cpr_ref
        groups,_=store.snapshot('kotak',tf,prior)
        ready=sum(bool(complete_session(groups.get(x['id'],[]),prior,tf)) for x in items)
        total=len(items);requested=0
        for item in items:
            if self.stop.is_set() or requested>=limit:break
            sym=item['id'];token=self.tokens.get(sym)
            if sym in self.cpr_attempted:continue
            if complete_session(groups.get(sym,[]),prior,tf):self.cpr_attempted.add(sym);continue
            if not token:self.cpr_attempted.add(sym);continue
            try:
                cs=self.broker.candles(token,prior,tf)
                cs=[c for c in cs if day(c.ts)==prior and 555<=mins(c.ts)<930]
                if cs:store.put(sym,'kotak',tf,cs)
                # A partial response can merge with existing saved candles.
                merged={c.ts:c for c in groups.get(sym,[])}
                merged.update({c.ts:c for c in cs})
                if complete_session(merged.values(),prior,tf):ready+=1
            except BrokerError as e:
                if e.status in (401,403,429):raise
            self.cpr_attempted.add(sym);requested+=1
            self.set(cpr_status=f'{prior}: {ready}/{total} complete sessions',cpr_date=prior,cpr_ready=ready,cpr_total=total)
            if self.stop.wait(1.2):break
        self.cpr_finished=all(x['id'] in self.cpr_attempted for x in items)
        self.set(cpr_status=f'{prior}: {ready}/{total} complete sessions',cpr_date=prior,cpr_ready=ready,cpr_total=total)

    def loop(self):
        while not self.stop.is_set():
            self.daily()
            n=now_ms();d=datetime.fromtimestamp(n/1000,IST)
            if not self.broker:self.stop.wait(10);continue
            if d.weekday()>=5 or mins(n)<555:
                self.set(status='Outside regular market hours; stored data available')
                self.stop.wait(20);continue
            s=store.settings();p=s['params'];catalog=store.all_catalog(s);date=day(n)
            after_only=mins(n)>935 and self.after_hours_date==(date,p['timeframe'])
            if after_only and self.cpr_finished:
                self.set(status='Outside regular market hours; stored data available');self.stop.wait(20);continue
            # Keep active paper symbols in the poll even if removed from watchlist.
            watch=list(dict.fromkeys([t['symbol'] for t in store.active() if t['day']==date]+list(catalog)))
            items=[catalog[sym] for sym in watch if sym in catalog]
            if not items:self.set(status='Watchlist empty');self.stop.wait(10);continue
            if not after_only:self.set(status='Fetching completed candles',completed=0,total=len(items),errors={})
            errors=dict(self.status().get('errors',{})) if after_only else {};start=time.monotonic()
            try:
                signature=(date,)+tuple(x['id'] for x in items)
                if self.token_signature and self.token_signature[0]!=date:self.broker.files={}
                if signature!=self.token_signature or not self.tokens:
                    self.tokens=self.broker.resolve(items);self.token_signature=signature
                if not after_only:
                    for count,item in enumerate(items,1):
                        if self.stop.is_set():break
                        sym=item['id'];key=self.tokens.get(sym)
                        if not key:
                            errors[sym]='Token not resolved';self.set(completed=count,errors=dict(errors));continue
                        try:
                            cs=self.broker.candles(key,date,p['timeframe'])
                            n=now_ms();tf=p['timeframe']*60000
                            cs=[c for c in cs if c.ts+tf<=n and 555<=mins(c.ts)<930]
                            if cs:
                                store.put(sym,'kotak',p['timeframe'],cs,n)
                                result=analyze(store.candles(sym,'kotak',p['timeframe'],date),p,item['index'],n)
                                self.observe(sym,item,result,p,n)
                            else:errors[sym]='No completed candles or history unavailable'
                        except BrokerError as e:
                            errors[sym]=str(e)
                            if e.status in (401,403,429):raise
                        self.set(completed=count,errors=dict(errors))
                        if self.stop.wait(1.2):break
                    # One batched quote request per 25 symbols for prev-close metadata; no second phone-side feed.
                    for offset in range(0,len(items),25):
                        batch=[x['id'] for x in items[offset:offset+25] if x['id'] in self.tokens]
                        if not batch:continue
                        try:
                            quoted=self.broker.quotes([self.tokens[x] for x in batch])
                            values={x:quoted[self.tokens[x]] for x in batch if self.tokens[x] in quoted}
                            if values:store.put_quotes(date,values)
                        except BrokerError as e:
                            if e.status in (401,403,429):raise
                        if self.stop.wait(1.2):break
                    # Coherent global leader calculation independent of UI filters.
                    observed=now_ms()
                    groups,_=store.snapshot('kotak',p['timeframe'],date)
                    prices={sym:bars[-1].c for sym,bars in groups.items() if bars and observed-bars[-1].ts<=2*p['timeframe']*60000+120000}
                    official=store.external('sectors',date) or {}
                    sectors=official.get('values',{}) if observed-official.get('ts',0)<=600000 else {}
                    store.observe_leaders(date,ranks(catalog,prices,store.quote_snapshot(date),sectors),observed,store.web_preferences()['leader_overtake'])
                    if mins(now_ms())>935:self.after_hours_date=(date,p['timeframe'])
                # Original current-session collection gets priority. Backfill 
                # in small batches in market hours, or finish the queue after close.
                available=store.day_options('kotak',p['timeframe'])
                target=date if date in available else (available[0] if available else date)
                try:
                    self.backfill_cpr(target,p,items,9999 if mins(now_ms())>935 else 12)
                except BrokerError as e:
                    if e.status in (401,403,429):raise
                    self.set(cpr_status='Prior-session history request unavailable');self.cpr_finished=True
                self.set(status='Cycle complete' if not errors else 'Cycle complete; some symbols unavailable',last_cycle=now_ms(),errors=errors)
            except BrokerError as e:
                self.set(status=str(e),errors=errors)
                if e.status in (401,403):
                    self.set(mode='OFFLINE',status='Kotak session expired/unauthorized. Restart and log in again.')
                    self.broker=None
                    self.stop.wait(10)
                else:self.stop.wait(max(180,e.retry_after) if e.status==429 else 60)
                continue
            except Exception:
                self.set(status='Scanner error; retrying in 60 seconds')
                self.stop.wait(60);continue
            self.stop.wait(max(5,p['poll_seconds']-(time.monotonic()-start)))
    def paper_exit_loop(self):
        # Market clock/SL checks independent of the lengthy full catalog cycle.
        next_quote=0;retry_after=0
        while not self.stop.is_set():
            try:
                n=now_ms();date=day(n);store.freeze_leaders(n);active=store.active()
                pending=[]
                for t in active:
                    if t['day']<date:
                        store.close_trade(t['id'],None,None,'MISSED EXIT — no observed quote');continue
                    p=json.loads(t['params']);end=cutoff(date,p);cs=store.candles(t['symbol'],'kotak',p['timeframe'],date)
                    sl=stop_loss(cs,t['signal_close_ts'] or t['entry_ts'],t['side']=='BUY',p,min(n,end),True)
                    if sl:
                        store.close_trade(t['id'],sl['ts'],sl['price'],sl['reason']);continue
                    if n>=end:
                        q=store.quote_snapshot(date).get(t['symbol'],{})
                        qt=q.get('ts')
                        if qt and end<=qt<=n and n-qt<=120000 and q.get('price',0)>0:
                            store.close_trade(t['id'],qt,q['price'],'AUTO '+datetime.fromtimestamp(end/1000,IST).strftime('%H:%M')+' (observed quote)');continue
                        if mins(n)>=930:store.close_trade(t['id'],None,None,'MISSED EXIT — no observed quote');continue
                        pending.append(t)
                # Quote requests are batched and serialized with the existing broker rate limiter.
                active=store.active()
                if self.broker and active and 555<=mins(n)<930 and time.monotonic()>=max(next_quote,retry_after):
                    syms=list(dict.fromkeys(t['symbol'] for t in active if t['day']==date and self.tokens.get(t['symbol'])))
                    next_quote=time.monotonic()+15
                    for i in range(0,len(syms),25):
                        batch=syms[i:i+25];q=self.broker.quotes([self.tokens[s] for s in batch]);observed=now_ms()
                        vals={s:q[self.tokens[s]] for s in batch if self.tokens[s] in q}
                        if vals:store.put_quotes(date,vals)
                        for t in active:
                            quote=vals.get(t['symbol'])
                            if t['day']!=date or not quote:continue
                            end=cutoff(date,json.loads(t['params']));qt=quote.get('ts')
                            if qt and end<=qt<=observed+30000 and observed-qt<=120000 and observed>=end:
                                store.close_trade(t['id'],qt,quote['price'],'AUTO '+datetime.fromtimestamp(end/1000,IST).strftime('%H:%M')+' (observed quote)')
                # At cutoff, break the normal quote delay once.
                if pending and next_quote-time.monotonic()>5:next_quote=time.monotonic()+5
            except BrokerError as e:
                if e.status in (401,403,429):
                    retry_after=time.monotonic()+max(60,e.retry_after)
            except Exception as e:self.set(paper_status='Paper monitor error: '+type(e).__name__)
            self.stop.wait(2)
