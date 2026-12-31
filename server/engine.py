"""Closed-candle scanner based on user's uploaded TechnicalIndicators.kt."""
from datetime import datetime, timezone, timedelta
from dataclasses import dataclass
from math import isfinite
IST=timezone(timedelta(hours=5,minutes=30))
DEFAULTS=dict(timeframe=5,orb=15,vwap=30,dema=30,atr=14,min_atr=.10,vol_period=20,vol_ratio=1.0,sl_dema=30,sl_body=30,poll_seconds=300,paper=True,square_off=899,quantity=1)
def now_ms(): return int(datetime.now(timezone.utc).timestamp()*1000)
def day(ts): return datetime.fromtimestamp(ts/1000,IST).date().isoformat()
def mins(ts):
    d=datetime.fromtimestamp(ts/1000,IST); return d.hour*60+d.minute
def time_label(ts): return datetime.fromtimestamp(ts/1000,IST).strftime('%H:%M:%S') if ts else None
def session_time(date,h,m): return int(datetime.fromisoformat(date).replace(tzinfo=IST,hour=h,minute=m).timestamp()*1000)
@dataclass(frozen=True)
class Candle:
    ts:int; o:float; h:float; l:float; c:float; v:float
    def valid(self):
        return self.ts>0 and all(isfinite(x) for x in (self.o,self.h,self.l,self.c,self.v)) and 0 < self.l <= min(self.o,self.c) <= max(self.o,self.c) <= self.h and self.v>=0
def ema(values,p):
    if not values:return []
    # Seed once, so old indicator values never change as new bars arrive.
    k=2/(p+1);e=values[0];out=[e]
    for value in values[1:]:e+=(value-e)*k;out.append(e)
    return out
def dema(candles,p):
    a=ema([c.c for c in candles],p);b=ema(a,p)
    return [2*x-y for x,y in zip(a,b)]
def vwap(cs,p,is_index=False):
    out=[]
    for i,c in enumerate(cs):
        window=cs[max(0,i-p+1):i+1]
        vol=sum(b.v for b in window)
        if i<min(p-1,2):out.append(None)
        elif vol>0:out.append(sum((b.h+b.l+b.c)/3*b.v for b in window)/vol)
        elif is_index:out.append(sum((b.h+b.l+b.c)/3 for b in window)/len(window))
        else:out.append(None)
    return out
def atr(cs,p):
    out=[None]*len(cs)
    if len(cs)<p:return out
    tr=[cs[0].h-cs[0].l]+[max(c.h-c.l,abs(c.h-prev.c),abs(c.l-prev.c)) for prev,c in zip(cs,cs[1:])]
    a=sum(tr[:p])/p;out[p-1]=a
    for i in range(p,len(cs)):a=(a*(p-1)+tr[i])/p;out[i]=a
    return out
def side(line,c):
    return 'UP' if line is not None and line<c.l else 'DOWN' if line is not None and line>c.h else 'WAIT'
def zone(pct): return 'LOW' if pct<1.5 else 'MEDIUM' if pct<2.5 else 'EXCELLENT' if pct<=4 else 'HIGH'
def complete_session(candles,date,tf):
    start=session_time(date,9,15)
    expected=set(range(start,start+375*60000,tf*60000))
    actual={c.ts:c for c in candles if c.valid() and c.ts in expected}
    return [actual[t] for t in sorted(expected)] if expected.issubset(actual) else []

def analyze(candles,params,is_index=False,asof=None):
    now=now_ms() if asof is None else asof
    tf=params['timeframe']*60000
    cs=sorted({c.ts:c for c in candles if c.valid() and c.ts+tf<=now and 555<=mins(c.ts)<930}.values(), key=lambda c:c.ts)
    if not cs:return dict(signal='NO DATA',reason='No completed candle')
    date=day(cs[-1].ts);cs=[c for c in cs if day(c.ts)==date]
    begin=session_time(date,9,15);end=begin+params['orb']*60000
    expected=set(range(begin,end,tf)); actual={c.ts for c in cs if begin<=c.ts<end}
    # Never form a partial ORB from a midday/missing feed.
    good_orb=expected.issubset(actual) and now>=end
    orb=[c for c in cs if begin<=c.ts<end]
    hi=max(c.h for c in orb) if good_orb else None;lo=min(c.l for c in orb) if good_orb else None
    vw=vwap(cs,params['vwap'],is_index);de=dema(cs,params['dema']);at=atr(cs,params['atr'])
    i=len(cs)-1;c=cs[i];breaktime=None;direction='WAIT';outside=False;reentries=0
    first_time=None;first_direction=None
    p=params['vol_period'];checks=[];triples=[];fulls=[];ratios=[];statuses=[];aps=[];orb_sides=[]
    for j,b in enumerate(cs):
        bull=bool(good_orb and b.ts>=end and b.c>b.o>hi)
        bear=bool(good_orb and b.ts>=end and b.c<b.o<lo)
        d='UP' if bull else 'DOWN' if bear else 'WAIT';orb_sides.append(d)
        if d!='WAIT':
            if first_time is None:first_time=b.ts+tf;first_direction=d
            if direction!=d:breaktime=b.ts+tf;direction=d
            outside=True
        elif good_orb and b.ts>=end and lo<=b.c<=hi and outside:
            reentries+=1;outside=False
        prior=cs[max(0,j-p):j];avg=sum(x.v for x in prior)/len(prior) if prior else 0
        auto=is_index and b.v==0
        ratio=1.0 if auto else b.v/avg if len(prior)>=p and avg>0 else None
        vol=auto or (b.v>0 and ratio is not None and ratio>=params['vol_ratio'])
        status='INDEX AUTO' if auto else 'DATA UNAVAILABLE' if b.v==0 else 'WARMING UP' if len(prior)<p else 'DATA UNAVAILABLE' if avg<=0 else 'PASS' if vol else 'FAIL'
        ap=100*at[j]/b.c if at[j] is not None else None
        good_atr=ap is not None and ap>=params['min_atr']
        vs,ds=side(vw[j],b),side(de[j],b)
        bc=[bull,bull and vol,vol,vs=='UP',ds=='UP',good_atr]
        sc=[bear,bear and vol,vol,vs=='DOWN',ds=='DOWN',good_atr]
        checks.append((bc,sc));ratios.append(ratio);statuses.append(status);aps.append(ap)
        triples.append('UP' if bull and vs==ds=='UP' else 'DOWN' if bear and vs==ds=='DOWN' else 'WAIT')
        fulls.append('BUY' if all(bc) else 'SELL' if all(sc) else 'WAIT')
    def streak(values):
        if values[-1]=='WAIT':return None,0
        j=i
        while j>0 and values[j-1]==values[i] and cs[j].ts-cs[j-1].ts==tf:j-=1
        return cs[j].ts+tf,i-j+1
    vs,ds=side(vw[i],c),side(de[i],c)
    tri_start,tri_bars=streak(triples);full_start,full_bars=streak(fulls)
    vw_start,vw_bars=streak([side(v,b) for v,b in zip(vw,cs)])
    de_start,de_bars=streak([side(v,b) for v,b in zip(de,cs)])
    bc,sc=checks[-1];ap=aps[-1]
    return dict(date=date,ts=c.ts,closed_at=c.ts+tf,close=c.c,orb_high=hi,orb_low=lo,orb=direction,orb_time=breaktime,orb_first_time=first_time,orb_first_direction=first_direction,orb_side=orb_sides[-1],orb_count=reentries,orb_locked=good_orb,
        vwap=vw[i],vwap_side=vs,dema=de[i],dema_side=ds,atr=at[i],atr_pct=ap,atr_zone=zone(ap) if ap is not None else 'WAIT',volume=c.v,volume_ratio=ratios[-1],
        volume_pass=bc[2],volume_status=statuses[-1],vwap_proxy=is_index and all(b.v==0 for b in cs[max(0,i-params['vwap']+1):]),
        bull_checks=bc,bear_checks=sc,signal=fulls[-1],bull_score=sum(bc),bear_score=sum(sc),
        reason='Opening range incomplete' if not good_orb else 'Completed candle',triple=triples[-1],triple_start=tri_start,triple_streak_bars=tri_bars,full_start=full_start,full_streak_bars=full_bars,
        vwap_start=vw_start,dema_start=de_start,vwap_duration_min=vw_bars*params['timeframe'],dema_duration_min=de_bars*params['timeframe'],
        vwap_series=vw,dema_series=de,triple_series=triples,signal_series=fulls)
def stop_loss(cs,entry_ts,is_buy,params,asof,include_entry_boundary=False):
    """Two consecutive, completed, post-entry candles touching their own DEMA."""
    tf=params['timeframe']*60000
    cs=sorted([c for c in cs if c.ts+tf<=asof],key=lambda c:c.ts)
    lines=dema(cs,params['sl_dema']);prior=None
    for c,d in zip(cs,lines):
        if c.ts<entry_ts or (c.ts==entry_ts and not include_entry_boundary):continue
        if d is None or not c.l<=d<=c.h:
            prior=None;continue
        low,high=sorted((c.o,c.c));body=high-low
        if prior is not None and c.ts-prior==tf and body>1e-9:
            fraction=((min(high,d)-low) if is_buy else (high-max(low,d)))/body
            if (c.c<d if is_buy else c.c>d) and fraction>=params['sl_body']/100:
                return dict(price=c.c,ts=c.ts+tf,reason='DEMA SL')
        prior=c.ts
    return None
