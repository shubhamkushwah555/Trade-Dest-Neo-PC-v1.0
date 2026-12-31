import json,sqlite3,shutil,os,tempfile
from pathlib import Path
from datetime import datetime,timedelta
from contextlib import contextmanager,closing
from engine import Candle,DEFAULTS,IST,day,now_ms,session_time,mins,time_label
from trading import pnl
ROOT=Path(__file__).resolve().parent.parent
DATA=Path(os.environ.get('TRADEDESK_DATA',str(ROOT/'data'))).resolve()
DB=DATA/'tradedesk.sqlite3'
CATALOG=json.loads((Path(__file__).parent/'catalog.json').read_text(encoding='utf-8'))
CAT={i['id']:i for i in CATALOG}
DEFAULT_WATCH=['HDFCBANK','ICICIBANK','KOTAKBANK','AXISBANK','SBIN','TCS','INFY','RELIANCE','ITC','BHARTIARTL','LT','MARUTI','IDX_NIFTY50','IDX_BANKNIFTY','IDX_SENSEX']
DEFAULT_WATCH=[s for s in DEFAULT_WATCH if s in CAT]
@contextmanager
def connection():
    DATA.mkdir(parents=True,exist_ok=True)
    db=sqlite3.connect(DB,timeout=15)
    db.row_factory=sqlite3.Row
    db.execute('PRAGMA busy_timeout=15000')
    try:
        with db:yield db
    finally:db.close()
def init():
    with connection() as db:
        db.execute('PRAGMA journal_mode=WAL')
        db.executescript("""
        CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS candles(symbol TEXT,source TEXT,tf INTEGER,ts INTEGER,day TEXT,o REAL,h REAL,l REAL,c REAL,v REAL,PRIMARY KEY(symbol,source,tf,ts));
        CREATE INDEX IF NOT EXISTS candle_day ON candles(day,source,tf,symbol);
        CREATE TABLE IF NOT EXISTS fetched(symbol TEXT,source TEXT,tf INTEGER,day TEXT,at INTEGER,PRIMARY KEY(symbol,source,tf,day));
        CREATE TABLE IF NOT EXISTS quotes(symbol TEXT,day TEXT,value TEXT NOT NULL,PRIMARY KEY(symbol,day));
        CREATE TABLE IF NOT EXISTS external_data(kind TEXT,day TEXT,value TEXT NOT NULL,PRIMARY KEY(kind,day));
        CREATE TABLE IF NOT EXISTS cpr_reference(day TEXT,tf INTEGER,prior_day TEXT NOT NULL,PRIMARY KEY(day,tf));
        CREATE TABLE IF NOT EXISTS alerts(symbol TEXT,day TEXT,side TEXT,ts INTEGER,observed_at INTEGER,price REAL,PRIMARY KEY(symbol,ts));
        CREATE TABLE IF NOT EXISTS web_preferences(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS papers(id INTEGER PRIMARY KEY,symbol TEXT,day TEXT,side TEXT,entry_ts INTEGER,entry_price REAL,params TEXT,exit_ts INTEGER,exit_price REAL,exit_reason TEXT,UNIQUE(symbol,day,entry_ts));
        CREATE TABLE IF NOT EXISTS match_timers(day TEXT,tf INTEGER,symbol TEXT,kind TEXT,side TEXT,start_ts INTEGER,last_closed INTEGER,observed_at INTEGER,signature TEXT,PRIMARY KEY(day,tf,symbol,kind));
        CREATE TABLE IF NOT EXISTS leader_runs(id INTEGER PRIMARY KEY,day TEXT,kind TEXT,leader TEXT,start_ts INTEGER,end_ts INTEGER,change_pct REAL,updated_at INTEGER);
        CREATE UNIQUE INDEX IF NOT EXISTS leader_open ON leader_runs(day,kind) WHERE end_ts IS NULL;
        CREATE TABLE IF NOT EXISTS leader_events(id INTEGER PRIMARY KEY,day TEXT,kind TEXT,old_leader TEXT,new_leader TEXT,duration_ms INTEGER,ts INTEGER);
        CREATE TABLE IF NOT EXISTS full_alerts(symbol TEXT,day TEXT,side TEXT,ts INTEGER,observed_at INTEGER,price REAL,PRIMARY KEY(symbol,day,side));
        """)
        # Transactional migration: preserve all legacy rows and IDs, without
        # reinterpreting their original entry/exit or deleting duplicates.
        db.execute('BEGIN IMMEDIATE')
        if 'strategy' not in {r[1] for r in db.execute('PRAGMA table_info(papers)')}:
            db.execute('DROP INDEX IF EXISTS only_one_open')
            db.execute('ALTER TABLE papers RENAME TO papers_legacy')
            db.execute("""CREATE TABLE papers(id INTEGER PRIMARY KEY,symbol TEXT,day TEXT,side TEXT,entry_ts INTEGER,entry_price REAL,params TEXT,exit_ts INTEGER,exit_price REAL,exit_reason TEXT,strategy TEXT NOT NULL,signal_close_ts INTEGER,quantity INTEGER NOT NULL DEFAULT 1,gross_pnl REAL,charges REAL,net_pnl REAL,trade_key TEXT UNIQUE)""")
            for row in db.execute('SELECT * FROM papers_legacy').fetchall():
                r=dict(row);p=json.loads(r['params']);g,c,n=pnl(r['side'],r['entry_price'],r['exit_price'])
                db.execute('INSERT INTO papers VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',(*tuple(row),'6/6 FULL',r['entry_ts']+p.get('timeframe',5)*60000,1,g,c,n,None))
            db.execute('DROP TABLE papers_legacy')
        db.execute('CREATE INDEX IF NOT EXISTS paper_lookup ON papers(strategy,symbol,day,side)')
        db.execute('INSERT OR IGNORE INTO settings VALUES(1,?)',(json.dumps(dict(params=DEFAULTS,watch=DEFAULT_WATCH,custom=[])),))
def settings():
    with connection() as db:s=json.loads(db.execute('SELECT value FROM settings WHERE id=1').fetchone()[0])
    s['params']={**DEFAULTS,**s['params']};return s
def save_settings(s):
    with connection() as db: db.execute('UPDATE settings SET value=? WHERE id=1',(json.dumps(s,allow_nan=False),))

WEB_DEFAULTS=dict(alerts=True,buy=True,sell=True,index=True,banner=True,history=True,paper=True,net_charges=True,leader_overtake=False,demo_alerts=False,full_alerts=True,entry_window=False,nifty_alignment=False)
def web_preferences():
    with connection() as db:
        r=db.execute('SELECT value FROM web_preferences WHERE id=1').fetchone()
        return {**WEB_DEFAULTS,**(json.loads(r[0]) if r else {'paper':settings()['params']['paper']})}
def save_web_preferences(patch):
    if not isinstance(patch,dict) or not patch or not set(patch)<=set(WEB_DEFAULTS) or any(type(v) is not bool for v in patch.values()):
        raise ValueError('Invalid preference')
    p={**web_preferences(),**patch}
    with connection() as db:db.execute('INSERT OR REPLACE INTO web_preferences VALUES(1,?)',(json.dumps(p),))
    return p
def record_alert(symbol,side,ts,observed_at,price):
    with connection() as db:
        db.execute('INSERT OR IGNORE INTO alerts SELECT ?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM alerts WHERE symbol=? AND day=? AND side=?)',(symbol,day(ts),side,ts,observed_at,price,symbol,day(ts),side))
def alerts(date=None):
    with connection() as db:
        return [dict(r) for r in db.execute('SELECT * FROM alerts '+('WHERE day=? ' if date else '')+'ORDER BY observed_at DESC LIMIT 3000',(date,) if date else ())]
def record_full_alert(symbol,side,ts,observed_at,price):
    with connection() as db:db.execute('INSERT OR IGNORE INTO full_alerts VALUES(?,?,?,?,?,?)',(symbol,day(ts),side,ts,observed_at,price))
def combined_alerts(date=None):
    with connection() as db:
        def rows(table,label):
            return [{**dict(r),'strategy':label} for r in db.execute('SELECT * FROM '+table+(' WHERE day=?' if date else '')+' ORDER BY observed_at DESC LIMIT 3000',(date,) if date else ())]
        return sorted(rows('alerts','3/3 CORE')+rows('full_alerts','6/6 FULL'),key=lambda r:r['observed_at'],reverse=True)
def paper_history():
    with connection() as db:return trade_rows(db,'ORDER BY entry_ts DESC LIMIT 3000',())
def all_catalog(s):return CAT | {x['id']:x for x in s.get('custom',[])}
def put(symbol,source,tf,cs,fetch_at=None):
    cs=[c for c in cs if c.valid()]
    if not cs:return 0
    with connection() as db:
        db.executemany('INSERT OR REPLACE INTO candles VALUES(?,?,?,?,?,?,?,?,?,?)',[(symbol,source,tf,c.ts,day(c.ts),c.o,c.h,c.l,c.c,c.v) for c in cs])
        for d in {day(c.ts) for c in cs}:
            db.execute('INSERT OR REPLACE INTO fetched VALUES(?,?,?,?,?)',(symbol,source,tf,d,fetch_at or now_ms()))
    return len(cs)
def candles(symbol,source,tf,date):
    with connection() as db:
        return [Candle(r['ts'],r['o'],r['h'],r['l'],r['c'],r['v']) for r in db.execute('SELECT ts,o,h,l,c,v FROM candles WHERE symbol=? AND source=? AND tf=? AND day=? ORDER BY ts',(symbol,source,tf,date))]
def day_options(source,tf):
    with connection() as db:return [r[0] for r in db.execute('SELECT DISTINCT day FROM candles WHERE source=? AND tf=? ORDER BY day DESC',(source,tf))]
def snapshot(source,tf,date):
    """Single read transaction for coherent candles and fetch timestamps."""
    all_rows={};fetched={}
    with connection() as db:
        db.execute('BEGIN')
        for r in db.execute('SELECT symbol,ts,o,h,l,c,v FROM candles WHERE source=? AND tf=? AND day=? ORDER BY symbol,ts',(source,tf,date)):
            all_rows.setdefault(r['symbol'],[]).append(Candle(r['ts'],r['o'],r['h'],r['l'],r['c'],r['v']))
        for r in db.execute('SELECT symbol,at FROM fetched WHERE source=? AND tf=? AND day=?',(source,tf,date)):fetched[r['symbol']]=r['at']
    return all_rows,fetched
def put_quotes(date,quotes):
    with connection() as db:
        db.execute('BEGIN IMMEDIATE')
        for sym,q in quotes.items():
            old=db.execute('SELECT value FROM quotes WHERE symbol=? AND day=?',(sym,date)).fetchone()
            before=json.loads(old[0]) if old else {}
            if before.get('ts') and (not q.get('ts') or before['ts']>q['ts']):continue
            db.execute('INSERT OR REPLACE INTO quotes VALUES(?,?,?)',(sym,date,json.dumps({**before,**{k:v for k,v in q.items() if v is not None}},allow_nan=False)))
def quote_snapshot(date):
    with connection() as db:return {r[0]:json.loads(r[1]) for r in db.execute("SELECT symbol,value FROM quotes WHERE day=?",(date,))}
def put_external(kind,record):
    date=record['date']
    with connection() as db:
        old=db.execute('SELECT value FROM external_data WHERE kind=? AND day=?',(kind,date)).fetchone()
        before=json.loads(old[0]) if old else {}
        if kind=='vix' and before.get('ts',0)>record.get('ts',0):return
        db.execute('INSERT OR REPLACE INTO external_data VALUES(?,?,?)',(kind,date,json.dumps({**before,**record},allow_nan=False)))
def external(kind,date,earlier=False):
    with connection() as db:
        r=db.execute('SELECT value FROM external_data WHERE kind=? AND day'+('<=?' if earlier else '=?')+' ORDER BY day DESC LIMIT 1',(kind,date)).fetchone()
        return json.loads(r[0]) if r else None
def set_cpr_reference(date,tf,prior):
    with connection() as db:db.execute('INSERT OR REPLACE INTO cpr_reference VALUES(?,?,?)',(date,tf,prior))
def cpr_reference(date,tf):
    with connection() as db:
        r=db.execute('SELECT prior_day FROM cpr_reference WHERE day=? AND tf=?',(date,tf)).fetchone()
        return r[0] if r else None
def active():
    with connection() as db:return [dict(r) for r in db.execute('SELECT * FROM papers WHERE exit_reason IS NULL')]
def trade_rows(db,query,args):
    result=[]
    for row in db.execute('SELECT * FROM papers '+query,args):
        d=dict(row);d.pop('params');d.pop('trade_key')
        result.append(d)
    return result
def trades(date):
    with connection() as db:return trade_rows(db,'WHERE day=? OR exit_reason IS NULL ORDER BY entry_ts DESC',(date,))
def enter(symbol,date,side,ts,price,params,strategy='6/6 FULL',signal_close_ts=None):
    if strategy not in ('3/3 CORE','6/6 FULL'):raise ValueError('Invalid strategy')
    key='|'.join((strategy,symbol,date,side))
    with connection() as db:
        db.execute('BEGIN IMMEDIATE')
        if db.execute('SELECT 1 FROM papers WHERE strategy=? AND symbol=? AND ((day=? AND side=?) OR exit_reason IS NULL)',(strategy,symbol,date,side)).fetchone():return
        db.execute('INSERT OR IGNORE INTO papers(symbol,day,side,entry_ts,entry_price,params,strategy,signal_close_ts,quantity,trade_key) VALUES(?,?,?,?,?,?,?,?,?,?)',(symbol,date,side,ts,price,json.dumps(params),strategy,signal_close_ts if signal_close_ts is not None else ts+params['timeframe']*60000,params.get('quantity',1),key))
def close_trade(i,ts,price,reason):
    with connection() as db:
        db.execute('BEGIN IMMEDIATE')
        t=db.execute('SELECT * FROM papers WHERE id=? AND exit_reason IS NULL',(i,)).fetchone()
        if t:
            g,c,n=pnl(t['side'],t['entry_price'],price,t['quantity'])
            db.execute('UPDATE papers SET exit_ts=?,exit_price=?,exit_reason=?,gross_pnl=?,charges=?,net_pnl=? WHERE id=? AND exit_reason IS NULL',(ts,price,reason,g,c,n,i))
def param_signature(p):
    return json.dumps({k:p[k] for k in ('orb','vwap','dema','atr','min_atr','vol_period','vol_ratio')},sort_keys=True)
def observe_timers(symbol,a,p,n):
    closed=a.get('closed_at',0);tf=p['timeframe']
    if not closed or day(closed)!=day(n) or n-closed>tf*60000+120000 or not 555<=mins(n)<930:return
    sig=param_signature(p)
    with connection() as db:
        db.execute('BEGIN IMMEDIATE')
        for kind,side,key in [('core',a.get('triple','WAIT'),'triple'),('full',a.get('signal','WAIT'),'full')]:
            ids=(day(n),tf,symbol,kind);old=db.execute('SELECT * FROM match_timers WHERE day=? AND tf=? AND symbol=? AND kind=?',ids).fetchone()
            if old and old['signature']==sig and old['last_closed']>closed:continue
            if side not in ('UP','DOWN','BUY','SELL'):
                db.execute('DELETE FROM match_timers WHERE day=? AND tf=? AND symbol=? AND kind=?',ids);continue
            first=a.get(key+'_start') or closed;bars=a.get(key+'_streak_bars',1)
            if old and old['signature']==sig and old['side']==side and (old['last_closed']==closed or first<=old['last_closed']+tf*60000):
                # A new matching single bar after a nonmatching intervening bar must reset.
                start=old['start_ts'] if old['last_closed']==closed or first<=old['last_closed'] else n
            else:start=n if old and old['side']!=side else first if bars>1 else n
            db.execute('INSERT OR REPLACE INTO match_timers VALUES(?,?,?,?,?,?,?,?,?)',(*ids,side,start,closed,n,sig))
def timer_rows(date,tf):
    with connection() as db:return {(r['symbol'],r['kind']):dict(r) for r in db.execute('SELECT * FROM match_timers WHERE day=? AND tf=?',(date,tf))}
def freeze_leaders(n):
    with connection() as db:
        for r in db.execute('SELECT * FROM leader_runs WHERE end_ts IS NULL').fetchall():
            end=session_time(r['day'],15,15)
            if n>=end:db.execute('UPDATE leader_runs SET end_ts=? WHERE id=? AND end_ts IS NULL',(end,r['id']))
def observe_leaders(date,ranks,n,notify=False):
    if day(n)!=date or not 555<=mins(n)<915 or datetime.fromtimestamp(n/1000,IST).weekday()>=5:return
    with connection() as db:
        db.execute('BEGIN IMMEDIATE')
        for kind,(name,pct) in ranks.items():
            old=db.execute('SELECT * FROM leader_runs WHERE day=? AND kind=? AND end_ts IS NULL',(date,kind)).fetchone()
            if old and n<old['updated_at']:continue
            if old and old['leader']==name:
                db.execute('UPDATE leader_runs SET updated_at=?,change_pct=? WHERE id=?',(n,pct,old['id']));continue
            if old:
                db.execute('UPDATE leader_runs SET end_ts=? WHERE id=?',(n,old['id']))
                duration=n-old['start_ts']
                if notify and duration>=60000:
                    db.execute('INSERT INTO leader_events(day,kind,old_leader,new_leader,duration_ms,ts) VALUES(?,?,?,?,?,?)',(date,kind,old['leader'],name,duration,n))
            db.execute('INSERT INTO leader_runs(day,kind,leader,start_ts,change_pct,updated_at) VALUES(?,?,?,?,?,?)',(date,kind,name,n,pct,n))
def leader_snapshot(date,n):
    freeze_leaders(n)
    with connection() as db:
        hist=[dict(r) for r in db.execute('SELECT * FROM leader_runs WHERE day=? ORDER BY start_ts DESC,id DESC',(date,))]
        current={}
        for r in hist:current.setdefault(r['kind'],r)
        events=[dict(r) for r in db.execute('SELECT * FROM leader_events WHERE day=? ORDER BY ts DESC LIMIT 200',(date,))]
        return current,hist,events
def prune():
    cutoff=(datetime.now(IST).date()-timedelta(days=29)).isoformat()
    with connection() as db:
        db.execute('DELETE FROM candles WHERE day<?',(cutoff,))
        db.execute('DELETE FROM fetched WHERE day<?',(cutoff,))
        db.execute('DELETE FROM quotes WHERE day<?',(cutoff,))
        db.execute('DELETE FROM external_data WHERE day<?',(cutoff,))
        db.execute('DELETE FROM cpr_reference WHERE day<? OR prior_day<?',(cutoff,cutoff))
        db.execute('DELETE FROM alerts WHERE day<?',(cutoff,))
        db.execute('DELETE FROM papers WHERE day<? AND exit_reason IS NOT NULL',(cutoff,))
        for table in ('match_timers','leader_runs','leader_events','full_alerts'):db.execute('DELETE FROM '+table+' WHERE day<?',(cutoff,))
def backup(destination=None):
    DATA.mkdir(parents=True,exist_ok=True)
    dest=Path(destination).resolve() if destination else DATA/'backups'/('TradeDesk-'+datetime.now(IST).strftime('%Y%m%d-%H%M%S-%f')+'.sqlite3')
    if dest==DB:raise ValueError('Backup destination is the active database')
    if dest.exists():raise FileExistsError('Backup already exists: '+str(dest))
    dest.parent.mkdir(parents=True,exist_ok=True)
    temp=dest.with_suffix(dest.suffix+'.tmp')
    try:
        with connection() as source,closing(sqlite3.connect(temp)) as target:
            source.backup(target)
            target.execute('PRAGMA journal_mode=DELETE')
            if target.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise ValueError('Backup integrity failed')
        os.replace(temp,dest)
    finally:
        for suffix in ('','-wal','-shm','-journal'):Path(str(temp)+suffix).unlink(missing_ok=True)
    return dest
def restore(path):
    path=Path(path).resolve()
    if not path.is_file() or path==DB:raise ValueError('Select a different existing SQLite backup')
    # Never run restoration on a live server (launcher checks port).
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)) as db:
        if db.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise ValueError('Backup corrupt')
        names={x[0] for x in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {'settings','candles','papers','fetched'}<=names:raise ValueError('Not a TradeDesk server backup')
    if DB.exists():backup()
    DATA.mkdir(parents=True,exist_ok=True)
    temp=DB.with_suffix('.restore.tmp')
    try:
        with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)) as src,closing(sqlite3.connect(temp)) as dest:
            src.backup(dest);dest.execute('PRAGMA journal_mode=DELETE')
        for postfix in ('-wal','-shm'):Path(str(DB)+postfix).unlink(missing_ok=True)
        os.replace(temp,DB)
    finally:
        for suffix in ('','-wal','-shm','-journal'):Path(str(temp)+suffix).unlink(missing_ok=True)
