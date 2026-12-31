"""Read-only Kotak Neo adapter ported from the uploaded Kotlin client.
No orders, no credential logging/persistence. Endpoint compatibility must be verified using a real session.
"""
import csv,io,json,ssl,urllib.request,urllib.parse,urllib.error,math,time,threading
from datetime import datetime
from engine import Candle,IST,day
class BrokerError(Exception):
    def __init__(self,msg,status=0,retry_after=0):super().__init__(msg);self.status=status;self.retry_after=retry_after
def valid_url(url):
    u=urllib.parse.urlsplit(url);h=u.hostname or ''
    return u.scheme=='https' and (h=='kotaksecurities.com' or h.endswith('.kotaksecurities.com')) and not u.username and not u.password and u.port in (None,443)
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a,**kw): return None
OPENER=urllib.request.build_opener(NoRedirect())
def request(url,headers=None,body=None,raw=False):
    if not valid_url(url):raise BrokerError('Untrusted Kotak URL')
    h={'Accept':'application/json',**(headers or {})}
    data=None
    if body is not None:data=json.dumps(body).encode();h['Content-Type']='application/json'
    try:
        with OPENER.open(urllib.request.Request(url,data,h),timeout=25) as r:
            b=r.read(25_000_001)
            if len(b)>25_000_000:raise BrokerError('Broker response too large')
        return b.decode('utf-8-sig') if raw else json.loads(b)
    except urllib.error.HTTPError as e:
        try:retry=int(e.headers.get('Retry-After','0'))
        except (ValueError,TypeError):retry=0
        raise BrokerError('Kotak HTTP '+str(e.code),e.code,retry) from None
    except (OSError,ValueError,UnicodeError):raise BrokerError('Kotak network/response error') from None
def session_data(obj):
    if not isinstance(obj,dict):raise BrokerError('Unexpected Kotak login response')
    d=obj.get('data',obj)
    if not isinstance(d,dict) or not d.get('token') or not d.get('sid'):raise BrokerError('Kotak login rejected or session missing')
    return d
def number(x):
    try:
        n=float(str(x).replace(',',''));return n if math.isfinite(n) else 0
    except (ValueError,TypeError):return 0
def timestamp(x):
    try:
        n=float(x);return int(n if n>1e11 else n*1000)
    except (ValueError,TypeError,OverflowError):
        try:
            d=datetime.fromisoformat(str(x).replace('Z','+00:00'));return int(d.replace(tzinfo=d.tzinfo or IST).timestamp()*1000)
        except ValueError:return 0
def parse_candles(obj,date):
    rows=obj
    if isinstance(obj,dict):
        rows=obj.get('data',obj.get('candles',obj.get('ohlc',[])))
        if isinstance(rows,dict):rows=rows.get('candles',[])
    if not isinstance(rows,list):raise BrokerError('Historical data unavailable')
    out={}
    for r in rows:
        if isinstance(r,list) and len(r)>=5: vals=r[:6]+([0] if len(r)==5 else [])
        elif isinstance(r,dict):vals=[r.get('timestamp',r.get('time',r.get('t'))),r.get('open',r.get('o')),r.get('high',r.get('h')),r.get('low',r.get('l')),r.get('close',r.get('c')),r.get('volume',r.get('v',0))]
        else:continue
        c=Candle(timestamp(vals[0]),*(number(x) for x in vals[1:]))
        if c.valid() and day(c.ts)==date:out[c.ts]=c
    return sorted(out.values(),key=lambda c:c.ts)
class Kotak:
    LOGIN='https://mis.kotaksecurities.com'
    def __init__(self,base,token):
        if not valid_url(base):raise BrokerError('Invalid Kotak server')
        self.base=base.rstrip('/');self.token=token;self.files={};self.lock=threading.Lock();self.backoff_until=0.0
    @classmethod
    def login(cls,token,ucc,mobile,totp,mpin):
        digits=''.join(x for x in mobile if x.isdigit())
        if len(digits)==10:digits='91'+digits
        if len(digits)!=12 or not digits.startswith('91') or len(totp)!=6 or not totp.isdigit() or len(mpin)!=6 or not mpin.isdigit() or not token or not ucc:raise BrokerError('Invalid login input')
        h={'Authorization':token,'neo-fin-key':'neotradeapi'}
        d=session_data(request(cls.LOGIN+'/login/1.0/tradeApiLogin',h,{'mobileNumber':'+'+digits,'ucc':ucc.upper(),'totp':totp}))
        d2=session_data(request(cls.LOGIN+'/login/1.0/tradeApiValidate',{**h,'sid':d['sid'],'Auth':d['token']},{'mpin':mpin}))
        return cls(d2.get('baseUrl') or d2.get('base_url') or cls.LOGIN,token)
    def get(self,path):
        with self.lock:
            if time.monotonic()<self.backoff_until:raise BrokerError('Kotak rate-limit cooldown',429,int(self.backoff_until-time.monotonic())+1)
            try:return request(self.base+path,{'Authorization':self.token})
            except BrokerError as e:
                if e.status==429:self.backoff_until=time.monotonic()+max(180,e.retry_after)
                raise
    def resolve(self,instruments):
        result={x['id']:x['exchange']+'|'+x['neo'] for x in instruments if x['index']}
        eq=[x for x in instruments if not x['index']]
        if not eq:return result
        if not self.files:
            d=self.get('/script-details/1.0/masterscrip/file-paths')
            paths=d.get('data',d).get('filesPaths',[])
            for seg in ('nse_cm','bse_cm'):
                url=next((u for u in paths if isinstance(u,str) and seg in u.lower() and valid_url(u)),None)
                if not url:continue
                content=request(url,raw=True)
                mapping={}
                for row in csv.DictReader(io.StringIO(content)):
                    a={k.strip().lower().rstrip(';'):str(v or '').strip() for k,v in row.items() if k}
                    token=a.get('psymbol',''); tr=a.get('ptrdsymbol','').upper(); name=a.get('psymbolname','').upper()
                    group=a.get('pgroup',a.get('pseries','')).upper()
                    if not token:continue
                    for key in (tr,tr.removesuffix('-EQ'),name):
                        if key and (key not in mapping or group=='EQ' or tr.endswith('-EQ')):mapping[key]=token
                self.files[seg]=mapping
        for x in eq:
            m=self.files.get(x['exchange'],{});tok=m.get(x['neo'].upper()) or m.get(x['id'].upper())
            if tok:result[x['id']]=x['exchange']+'|'+tok
        return result
    def candles(self,key,date,tf):
        q=urllib.parse.urlencode(dict(neosymbol=key,fromdate=date,todate=date,interval=str(tf)+'min'),safe='|')
        return parse_candles(self.get('/market-data/1.0/historical/details?'+q),date)
    def quotes(self,keys):
        q=','.join(urllib.parse.quote(x,safe='|') for x in keys)
        obj=self.get('/script-details/1.0/quotes/neosymbol/'+q+'/all')
        rows=obj.get('data',[obj]) if isinstance(obj,dict) else obj
        out={}
        if not isinstance(rows,list):return out
        for r in rows:
            if not isinstance(r,dict):continue
            ex=str(r.get('exchange','')).lower(); tok=str(r.get('exchange_token',r.get('instrument_token',r.get('pSymbol',''))))
            sym=str(r.get('display_symbol',r.get('trading_symbol','')))
            ltp=number(r.get('ltp',r.get('last_price',r.get('last_traded_price'))))
            if ltp>0:
                ohlc=r.get('ohlc') if isinstance(r.get('ohlc'),dict) else {}
                previous=number(ohlc.get('close',r.get('prev_close')))
                quote={'price':ltp,'ts':timestamp(r.get('lstup_time')),'prev_close':previous if previous>0 else None}
                for field,keys2 in [('open_interest',('open_interest','oi')),('oi_change_pct',('oi_change_pct','oi_change_percent'))]:
                    value=next((r[k] for k in keys2 if k in r and r[k] not in (None,'')),None)
                    if value is not None:quote[field]=number(value)
                if tok:out[ex+'|'+tok]=quote
                if sym:out[ex+'|'+sym]=quote
        return out
