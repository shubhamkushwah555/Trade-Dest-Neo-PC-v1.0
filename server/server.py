#!/usr/bin/env python3
"""Portable local scanner server. Python 3.11+ standard library only."""
import argparse,csv,getpass,hmac,io,json,math,os,re,secrets,socket,sys,threading,time,webbrowser
from datetime import date,datetime
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from http.cookies import SimpleCookie
from urllib.parse import urlsplit,parse_qs
from engine import *
from broker import Kotak,BrokerError,timestamp
import store
import native_api
from worker import Worker
PORT=int(os.environ.get('TRADEDESK_PORT','8767'))
STATIC=Path(__file__).parent/'static'
ASSETS={'/':('index.html','text/html; charset=utf-8'),'/app.js':('app.js','text/javascript; charset=utf-8'),'/style.css':('style.css','text/css; charset=utf-8')}
ASSETS.update({('/'+name):(name,'font/ttf') for name in ('inter.ttf','space_grotesk.ttf','jetbrains_mono.ttf')})
TOKENFILE=store.DATA/'server-password.txt'
STOPFILE=store.DATA/'stop.request'
def password():
    if not TOKENFILE.exists():
        with open(TOKENFILE,'x',encoding='utf-8') as f:f.write(secrets.token_urlsafe(24))
        try:os.chmod(TOKENFILE,0o600)
        except OSError:pass
    key=TOKENFILE.read_text().strip()
    if len(key)<24:raise ValueError('Server password file is invalid. Remove it while server is stopped to regenerate.')
    return key
def validate_settings(body,current):
    if not isinstance(body,dict):raise ValueError('Settings must be an object')
    p=body.get('params')
    if not isinstance(p,dict) or not set(p)<=set(DEFAULTS):raise ValueError('Unknown params')
    p={**current['params'],**p}
    for k,low,high in [('vwap',1,200),('dema',1,200),('atr',2,100),('vol_period',1,200),('sl_dema',1,200),('poll_seconds',60,1800),('orb',5,60),('square_off',570,929),('quantity',1,100000)]:
        if type(p[k]) is not int or not low<=p[k]<=high:raise ValueError(k+' outside allowed range')
    for k,low,high in [('min_atr',0,100),('vol_ratio',0.01,100),('sl_body',5,100)]:
        if type(p[k]) not in (int,float) or not math.isfinite(p[k]) or not low<=p[k]<=high:raise ValueError(k+' outside allowed range')
    if type(p['paper']) is not bool or type(p['timeframe']) is not int or p['timeframe'] not in (1,3,5,15) or p['orb']%p['timeframe']:raise ValueError('ORB must be a multiple of timeframe (1, 3, 5 or 15 min)')
    custom=body.get('custom',[])
    if not isinstance(custom,list) or len(custom)>100:raise ValueError('Custom ticker limit is 100')
    cleaned=[];known=set(store.CAT)
    for x in custom:
        sym=x.get('id','').strip().upper() if isinstance(x,dict) and isinstance(x.get('id'),str) else ''
        if not re.fullmatch(r'[A-Z0-9&._-]{1,30}',sym) or sym in known:raise ValueError('Invalid or duplicate custom ticker')
        known.add(sym);cleaned.append(dict(id=sym,name=sym,sector='Custom',exchange='nse_cm',neo=sym+'-EQ',index=False,groups=[]))
    watch=body.get('watch')
    if not isinstance(watch,list) or len(watch)>len(known) or any(not isinstance(s,str) or s not in known for s in watch) or len(set(watch))!=len(watch):raise ValueError('Select valid instruments without duplicates')
    if store.active() and (p!=current['params'] or cleaned!=current.get('custom',[])):raise ValueError('Wait until open paper positions are closed before changing params/custom tickers')
    return dict(params=p,watch=watch,custom=cleaned)
class WebServer(ThreadingHTTPServer):
    daemon_threads=True
    allow_reuse_address=(os.name!="nt")
    def __init__(self,port,worker,key):
        self.worker=worker;self.key=key;self.sessions={};self.session_lock=threading.Lock();self.failures=[];self.write_lock=threading.Lock()
        super().__init__(('127.0.0.1',port),Handler)
class Handler(BaseHTTPRequestHandler):
    server_version='TradeDesk'
    sys_version=''
    def setup(self):
        super().setup();self.connection.settimeout(15)
    def log_message(self,*args):pass
    def host(self):
        h=self.headers.get('Host','').lower()
        # Tailscale Serve may preserve Host or send it as X-Forwarded-Host.
        # Listener is loopback only; accept private HTTPS names, never public origins.
        forwarded=self.headers.get('X-Forwarded-Host','').lower()
        if self.headers.get('X-Forwarded-Proto','').lower()=='https' and re.fullmatch(r'[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net(?::443)?',forwarded):
            h=forwarded
        name=h.split(':')[0]
        if name in ('localhost','127.0.0.1') and h in (name,name+':'+str(self.server.server_port)):return h
        if re.fullmatch(r'[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net(?::443)?',h):return h
        return None
    def remote(self):return (self.host() or '').split(':')[0].endswith('.ts.net')
    def reply(self,n,body=b'',ctype='application/json; charset=utf-8',headers=None):
        if not isinstance(body,bytes):body=json.dumps(body,allow_nan=False,ensure_ascii=False).encode()
        try:
            self.send_response(n);self.send_header('Content-Type',ctype);self.send_header('Content-Length',str(len(body)))
            self.send_header('Cache-Control','no-store');self.send_header('X-Content-Type-Options','nosniff')
            self.send_header('Referrer-Policy','no-referrer');self.send_header('X-Frame-Options','DENY')
            self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
            for k,v in (headers or {}).items():self.send_header(k,v)
            self.end_headers()
            if body:self.wfile.write(body)
        except (OSError,ConnectionError):pass
    def failure(self,n,msg):self.reply(n,{'error':msg})
    def authenticated(self):
        try:
            c=SimpleCookie();c.load(self.headers.get('Cookie',''));sid=c['td_session'].value
            with self.server.session_lock:
                return self.server.sessions.get(sid,0)>time.monotonic()
        except (KeyError,ValueError):return False
    def origin_ok(self):
        expected=('https://' if self.remote() else 'http://')+(self.host() or '')
        return self.headers.get('Origin','').rstrip('/')==expected
    def read_json(self):
        if not self.headers.get('Content-Type','').split(';')[0]=='application/json':raise ValueError('JSON expected')
        n=int(self.headers.get('Content-Length','0'))
        if not 0<n<=200000:raise ValueError('Invalid request size')
        return json.loads(self.rfile.read(n))
    def do_GET(self):
        if not self.host():return self.failure(403,'Invalid host. Use localhost or Tailscale Serve HTTPS URL.')
        url=urlsplit(self.path)
        if url.path in ASSETS:
            filename,ctype=ASSETS[url.path]
            return self.reply(200,(STATIC/filename).read_bytes(),ctype)
        if url.path=='/api/health':return self.reply(200,{'ok':True,'authenticated':self.authenticated()})
        if not self.authenticated():return self.failure(401,'Sign in to TradeDesk Server')
        try:
            if url.path=='/api/native/snapshot':
                return self.reply(200,native_api.snapshot(self.server.worker))
            if url.path=='/api/web/demo':
                return self.reply(200,native_api.demo_snapshot(self.server.worker))
            if url.path=='/api/web/snapshot':
                q=parse_qs(url.query);selected=q.get('date',[None])[0]
                if selected and date.fromisoformat(selected).isoformat()!=selected:raise ValueError('Invalid date')
                return self.reply(200,native_api.snapshot(self.server.worker,selected))
            if url.path=='/api/web/history':
                return self.reply(200,{'alerts':store.combined_alerts(),'papers':store.paper_history()})
            if url.path=='/api/settings':
                s=store.settings()
                return self.reply(200,{**s,'catalog':list(store.all_catalog(s).values())})
            if url.path=='/api/status':
                return self.reply(200,{**self.server.worker.status(),'now':now_ms()})
            if url.path=='/api/scan':
                q=parse_qs(url.query);s=store.settings();p=s['params'];source=q.get('source',['kotak'])[0]
                if source not in ('kotak','import'):raise ValueError('Invalid source')
                today=day(now_ms());dates=store.day_options(source,p['timeframe'])
                date_str=q.get('date',[today if source=='kotak' else (dates[0] if dates else today)])[0]
                if date.fromisoformat(date_str).isoformat()!=date_str:raise ValueError('Invalid date')
                groups,fetch=store.snapshot(source,p['timeframe'],date_str)
                cat=store.all_catalog(s);results=[]
                # Imported files may contain symbols outside today's watchlist.
                watch=s['watch'] if source=='kotak' else sorted(groups)
                for symbol in watch:
                    item=cat.get(symbol,dict(id=symbol,name=symbol,index=False,sector='Imported'))
                    r=analyze(groups.get(symbol,[]),p,item['index'])
                    r.update(symbol=symbol,name=item['name'],sector=item['sector'],fetched_at=fetch.get(symbol),source=source)
                    # Always label stale days/closed candles; never promote stale BUY/SELL as live.
                    age=now_ms()-r.get('closed_at',0)
                    r['fresh']=source=='kotak' and date_str==today and 555<=mins(now_ms())<930 and age<=p['timeframe']*60000+120000 and self.server.worker.status()['mode']=='KOTAK'
                    results.append(r)
                return self.reply(200,{'results':results,'date':date_str,'dates':dates,'params':p,'source':source,'papers':store.trades(date_str) if source=='kotak' else [],'status':self.server.worker.status(),'now':now_ms()})
            if url.path=='/api/candles':
                q=parse_qs(url.query);symbol=q.get('symbol',[''])[0];date_str=q.get('date',[''])[0];source=q.get('source',['kotak'])[0];tf=store.settings()['params']['timeframe']
                if source not in ('kotak','import') or date.fromisoformat(date_str).isoformat()!=date_str:raise ValueError('Invalid request')
                cs=store.candles(symbol,source,tf,date_str)
                p=store.settings()['params'];cs=[c for c in cs if c.ts+tf*60000<=now_ms()]
                item=store.all_catalog(store.settings()).get(symbol,{})
                a=analyze(cs,p,item.get('index',False))
                return self.reply(200,{'candles':[c.__dict__ for c in cs],'vwap':vwap(cs,p['vwap'],item.get('index',False)),'dema':dema(cs,p['dema']),'orb_high':a.get('orb_high'),'orb_low':a.get('orb_low')})
            return self.failure(404,'Not found')
        except (ValueError,TypeError):return self.failure(400,'Invalid request')
        except Exception:return self.failure(500,'Server data error')
    def do_POST(self):
        if not self.host() or not self.origin_ok():return self.failure(403,'Origin not permitted; use the server dashboard')
        try:
            if self.path=='/api/login':
                data=self.read_json();attempt=data.get('password') if isinstance(data,dict) else None
                with self.server.session_lock:
                    t=time.monotonic();self.server.failures=[x for x in self.server.failures if t-x<60]
                    if len(self.server.failures)>=8:return self.failure(429,'Too many attempts; wait 60 seconds')
                    if not isinstance(attempt,str) or not hmac.compare_digest(attempt,self.server.key):
                        self.server.failures.append(t);return self.failure(401,'Incorrect server password')
                    self.server.sessions={k:v for k,v in self.server.sessions.items() if v>t}
                    sid=secrets.token_urlsafe(32);self.server.sessions[sid]=t+43200
                cookie='td_session='+sid+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200'+('; Secure' if self.remote() else '')
                return self.reply(200,{'ok':True},headers={'Set-Cookie':cookie})
            if not self.authenticated():return self.failure(401,'Sign in to TradeDesk Server')
            if self.path=='/api/logout':
                c=SimpleCookie();c.load(self.headers.get('Cookie',''))
                with self.server.session_lock:self.server.sessions.pop(c['td_session'].value,None)
                return self.reply(200,{'ok':True},headers={'Set-Cookie':'td_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'+('; Secure' if self.remote() else '')})
            if self.path=='/api/web/params':
                patch=self.read_json()
                if not isinstance(patch,dict) or not patch or not set(patch)<=set(DEFAULTS)-{'paper'}:raise ValueError('Invalid parameters')
                with self.server.write_lock:
                    current=store.settings()
                    s=validate_settings({**current,'params':{**current['params'],**patch}},current);store.save_settings(s)
                return self.reply(200,{'ok':True})
            if self.path=='/api/web/preferences':
                with self.server.write_lock:p=store.save_web_preferences(self.read_json())
                return self.reply(200,p)
            if self.path=='/api/web/broker':
                if self.remote():return self.failure(403,'Enter broker credentials on the PC at localhost only.')
                b=self.read_json()
                if not isinstance(b,dict) or set(b)!={'token','ucc','mobile','totp','mpin'} or any(not isinstance(v,str) or len(v)>4096 for v in b.values()):raise ValueError('Invalid broker input')
                with self.server.worker.connect_lock:
                    if self.server.worker.broker is not None:raise ValueError('Broker session already connected')
                    try:self.server.worker.connect(Kotak.login(b['token'],b['ucc'],b['mobile'],b['totp'],b['mpin']))
                    except BrokerError as e:return self.failure(400,str(e))
                return self.reply(200,{'ok':True})
            if self.path=='/api/native/watch':
                with self.server.write_lock:
                    s=native_api.patch_watch(self.read_json(),store.settings(),validate_settings);store.save_settings(s)
                return self.reply(200,{'ok':True})
            if self.path=='/api/native/params':
                with self.server.write_lock:
                    s=native_api.patch_params(self.read_json(),store.settings(),validate_settings);store.save_settings(s)
                return self.reply(200,{'ok':True})
            if self.path=='/api/settings':
                with self.server.write_lock:
                    s=validate_settings(self.read_json(),store.settings());store.save_settings(s)
                return self.reply(200,{'ok':True})
            if self.path=='/api/backup':
                path=store.backup();return self.reply(200,{'ok':True,'filename':path.name})
            return self.failure(404,'Not found')
        except (ValueError,TypeError,KeyError,AttributeError) as e:return self.failure(400,str(e)[:150])
        except Exception:return self.failure(500,'Server operation failed')
def verify_stopped():
    with socket.socket() as s:
        if os.name!='nt':s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
        try:s.bind(('127.0.0.1',PORT))
        except OSError:raise RuntimeError('Stop TradeDesk Server before restoring') from None
def import_csv(file,tf):
    groups={};count=0
    with open(file,encoding='utf-8-sig',newline='') as f:
        for row in csv.DictReader(f):
            row={k.strip().lower():v for k,v in row.items() if k}
            sym=row['symbol'].strip().upper()
            if not re.fullmatch(r'[A-Z0-9&._-]{1,30}',sym):raise ValueError('Invalid symbol')
            c=Candle(timestamp(row['timestamp']),*[float(row[x]) for x in ('open','high','low','close','volume')])
            if not c.valid() or not 555<=mins(c.ts)<930:raise ValueError('Invalid OHLCV or session timestamp')
            groups.setdefault(sym,[]).append(c);count+=1
    for sym,cs in groups.items():store.put(sym,'import',tf,cs)
    print('Imported',count,'candles. Select Imported CSV in dashboard. No live signals/paper entries from imports.')
def main():
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest='cmd')
    run=sub.add_parser('start');run.add_argument('--offline',action='store_true');run.add_argument('--no-browser',action='store_true')
    b=sub.add_parser('backup');b.add_argument('destination',nargs='?')
    r=sub.add_parser('restore');r.add_argument('file',nargs='?')
    sub.add_parser('stop')
    i=sub.add_parser('import-csv');i.add_argument('file',nargs='?');i.add_argument('--timeframe',type=int,choices=(1,3,5,15),default=5)
    args=parser.parse_args();cmd=args.cmd or 'start'
    if cmd=='restore':
        verify_stopped();file=args.file or input('Full path of backup SQLite file: ').strip().strip(chr(34));store.restore(file);print('Restored database. Original database was backed up if present.');return
    if cmd=='stop':
        try:
            with socket.create_connection(('127.0.0.1',PORT),timeout=2):pass
        except OSError:print('Server is not running.');return
        store.DATA.mkdir(parents=True,exist_ok=True);STOPFILE.touch();print('Stop requested. The server window should close shortly.');return
    store.init()
    if cmd=='backup':print('Backup:',store.backup(args.destination));return
    if cmd=='import-csv':import_csv(args.file or input('Full path of OHLCV CSV: ').strip().strip(chr(34)),args.timeframe);return
    if cmd!='start':parser.error('Invalid command')
    key=password()
    print('\nTradeDesk Server | Read-only Kotak market data | No real orders\n')
    print('Local URL: http://127.0.0.1:'+str(PORT));print('Server dashboard password:',key)
    print('Keep this password private. It is not a broker credential.\n')
    # Bind first so a second launch fails before asking for broker credentials.
    worker=Worker(None)
    http=WebServer(PORT,worker,key)
    STOPFILE.unlink(missing_ok=True)
    if not getattr(args,'offline',False):
        try:
            if input('Connect Kotak Neo now? [y/N]: ').strip().lower()=='y':
                print('Enter credentials on this PC only. No credentials are saved.')
                token=getpass.getpass('Consumer/access token: ');ucc=input('UCC: ').strip();mobile=input('Mobile number: ').strip()
                totp=getpass.getpass('6-digit TOTP: ');mpin=getpass.getpass('6-digit MPIN: ')
                worker=Worker(Kotak.login(token,ucc,mobile,totp,mpin));http.worker=worker
                del token,ucc,mobile,totp,mpin
                print('Kotak authentication accepted; historical feed availability will be checked during scanning.')
        except (BrokerError,EOFError) as e:print('Broker connection not available:',str(e),'— starting offline.')
    worker.launch()
    def check_stop():
        while not worker.stop.wait(1):
            if STOPFILE.exists():
                STOPFILE.unlink(missing_ok=True);http.shutdown();return
    threading.Thread(target=check_stop,daemon=True).start()
    if not getattr(args,'no_browser',False):
        threading.Timer(.7,lambda:webbrowser.open('http://127.0.0.1:'+str(PORT))).start()
    print('Server running. Ctrl+C to stop. For remote access use private Tailscale Serve, never Funnel.')
    try:http.serve_forever(poll_interval=.5)
    except KeyboardInterrupt:print('\nStopping server…')
    finally:worker.close();http.server_close()
if __name__=='__main__':
    try:main()
    except (ValueError,RuntimeError,OSError) as e:print('TradeDesk:',e,file=sys.stderr);sys.exit(1)
