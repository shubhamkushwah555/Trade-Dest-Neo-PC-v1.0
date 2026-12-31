"""Optional NSE public snapshots. No broker credentials are sent to NSE.
No fabricated values; if NSE rejects access, retain the last dated valid result.
"""
import http.cookiejar,json,math,urllib.request,urllib.error,urllib.parse
from datetime import datetime
from engine import IST,now_ms,day
import store

HOME='https://www.nseindia.com/'
HEADERS={'User-Agent':'TradeDesk-PC/1.1','Accept':'application/json, text/html;q=0.8','Referer':HOME}

def decimal(value):
    try:
        x=float(str(value).strip().replace(',',''))
        return x if math.isfinite(x) else None
    except (ValueError,TypeError):return None

def date_time(value):
    value=str(value or '').strip()
    for fmt in ('%d-%b-%Y %H:%M:%S','%d-%b-%Y %H:%M','%d-%b-%Y','%d-%m-%Y %H:%M:%S','%d-%m-%Y','%Y-%m-%d %H:%M:%S','%Y-%m-%d'):
        try:return datetime.strptime(value,fmt).replace(tzinfo=IST)
        except ValueError:pass
    return None

def parse_cash(obj):
    if not isinstance(obj,list):return []
    groups={}
    for r in obj:
        if not isinstance(r,dict):continue
        dt=date_time(r.get('date'));category=str(r.get('category','')).upper()
        side='dii' if 'DII' in category else 'fii' if 'FII' in category or 'FPI' in category else None
        net=decimal(r.get('netValue'))
        if dt and side and net is not None:
            date=dt.date().isoformat()
            groups.setdefault(date,{'date':date,'source':'NSE (provisional)','fetched_at':now_ms()})[side]=net
    return list(groups.values())

def parse_vix(obj):
    if not isinstance(obj,dict) or not isinstance(obj.get('data'),list):return None
    for r in obj['data']:
        if not isinstance(r,dict):continue
        if not any(str(r.get(k,'')).strip().upper()=='INDIA VIX' for k in ('index','indexSymbol')):continue
        price=decimal(r.get('last'));prev=decimal(r.get('previousClose'))
        dt=date_time(r.get('timestamp') or obj.get('timestamp'))
        if price is None or price<=0 or not dt:return None
        return dict(date=dt.date().isoformat(),price=price,prev_close=prev if prev and prev>0 else None,
                    ts=int(dt.timestamp()*1000),source='NSE snapshot',fetched_at=now_ms())
    return None

# Map only sectors that have a corresponding named NSE sectoral index.
SECTOR_INDEX={'Banking':'NIFTY BANK','PSU Bank':'NIFTY PSU BANK','Financials':'NIFTY FINANCIAL SERVICES',
 'Pharma':'NIFTY PHARMA','IT':'NIFTY IT','Auto':'NIFTY AUTO','FMCG':'NIFTY FMCG','Metals':'NIFTY METAL',
 'Realty':'NIFTY REALTY','Consumer Durables':'NIFTY CONSUMER DURABLES'}
def parse_sectors(obj):
    if not isinstance(obj,dict):return None
    names={v:k for k,v in SECTOR_INDEX.items()};values={};date=None;latest=0
    for row in obj.get('data',[]):
        if not isinstance(row,dict):continue
        sector=names.get(str(row.get('index','')).strip().upper()) or names.get(str(row.get('indexSymbol','')).strip().upper())
        dt=date_time(row.get('timestamp') or obj.get('timestamp'));last=decimal(row.get('last'));pct=decimal(row.get('percentChange'))
        if not sector or not dt or last is None or last<=0 or pct is None:continue
        d=dt.date().isoformat()
        if date and d!=date:continue
        date=d;ts=int(dt.timestamp()*1000);latest=max(latest,ts)
        values[sector]=dict(price=last,pct=pct,ts=ts,index=SECTOR_INDEX[sector])
    return dict(date=date,ts=latest,values=values,source='NSE sectoral indices') if values else None

class NSE:
    def get(self,path):
        # A normal session, no proxy, CAPTCHA, or access-control bypass.
        opener=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        with opener.open(urllib.request.Request(HOME,headers=HEADERS),timeout=12) as response:
            response.read(1024)
        with opener.open(urllib.request.Request(HOME+path,headers=HEADERS),timeout=15) as response:
            if urllib.parse.urlsplit(response.geturl()).hostname!='www.nseindia.com':raise ValueError('Unexpected NSE host')
            b=response.read(4_000_001)
            if len(b)>4_000_000:raise ValueError('NSE response too large')
            return json.loads(b)
    def cash(self):
        rows=parse_cash(self.get('api/fiidiiTradeReact'))
        if not rows:raise ValueError('No dated FII/DII data in response')
        for row in rows:
            if row['date']<=day(now_ms()):store.put_external('cash',row)
    def vix(self):
        obj=self.get('api/allIndices')
        sectors=parse_sectors(obj)
        if sectors and sectors['date']<=day(now_ms()):store.put_external('sectors',sectors)
        row=parse_vix(obj)
        if not row or row['date']>day(now_ms()):raise ValueError('No dated India VIX quote in response')
        store.put_external('vix',row)
