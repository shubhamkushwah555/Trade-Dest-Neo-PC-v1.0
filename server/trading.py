"""Shared paper trade calculations and global heatmap ranks (no broker orders)."""
from engine import day,session_time,mins
STRATEGIES=('3/3 CORE','6/6 FULL')
def cutoff(date,p):
    m=p.get('square_off',899)
    return session_time(date,m//60,m%60)
def pnl(side,entry,exit,qty=1):
    if exit is None:return None,None,None
    buy,sell=(entry*qty,exit*qty) if side=='BUY' else (exit*qty,entry*qty)
    turnover=buy+sell
    brokerage=min(20,buy*.0003)+min(20,sell*.0003)
    stt=sell*.00025;txn=turnover*.0000297;sebi=turnover*.000001
    stamp=buy*.00003;gst=.18*(brokerage+txn+sebi)
    gross=round(sell-buy,2);charges=round(brokerage+stt+txn+sebi+stamp+gst,2)
    return gross,charges,round(gross-charges,2)
def ranks(catalog,prices,quotes,official=None):
    eq=[]
    for sym,price in prices.items():
        item=catalog.get(sym);prev=quotes.get(sym,{}).get('prev_close')
        if item and not item['index'] and prev and prev>0 and price>0:
            eq.append((sym,item['sector'],(price/prev-1)*100))
    if not eq:return {}
    sectors={}
    for sym,sector,pct in eq:sectors.setdefault(sector,[]).append(pct)
    stock,_,sp=sorted(eq,key=lambda x:(-abs(x[2]),x[0]))[0]
    sector_scores={k:sum(v)/len(v) for k,v in sectors.items()}
    for k,v in (official or {}).items():sector_scores[k]=v['pct']
    sector,pct=sorted(sector_scores.items(),key=lambda x:(-abs(x[1]),x[0]))[0]
    return {'stock':(stock,sp),'sector':(sector,pct)}
