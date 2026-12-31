import sys,tempfile,unittest,json,sqlite3
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from engine import *
from trading import pnl,ranks,cutoff
from worker import Worker
import native_api,store
from external_feed import parse_sectors
DATE='2026-12-30';BEGIN=session_time(DATE,9,15);TF=300000
def c(i,o=100,h=101,l=99,cl=100,v=100):
    return Candle(BEGIN+i*TF,o,h,l,cl,v)
P={**DEFAULTS,'dema':2,'vwap':3,'atr':2,'vol_period':3}
class EngineTests(unittest.TestCase):
    def test_all_streaks_and_gap_and_flip(self):
        cs=[c(0),c(1),c(2),c(3,104,106,103,105,200),c(4,107,109,106,108,200)]
        with patch('engine.dema',return_value=[100]*5),patch('engine.vwap',return_value=[100]*5):
            a=analyze(cs,P,asof=BEGIN+5*TF)
            self.assertEqual(a['triple_streak_bars'],2);self.assertEqual(a['full_streak_bars'],2)
            self.assertEqual(a['triple_start'],BEGIN+4*TF);self.assertEqual(a['orb_first_time'],BEGIN+4*TF)
            self.assertEqual(a['vwap_duration_min'],10)
        cs[-1]=c(5,107,109,106,108,200)
        with patch('engine.dema',return_value=[100]*5),patch('engine.vwap',return_value=[100]*5):
            a=analyze(cs,P,asof=BEGIN+6*TF)
            self.assertEqual(a['triple_streak_bars'],1);self.assertEqual(a['full_streak_bars'],1)
        cs[-1]=c(4,104,109,99,105,200)
        with patch('engine.dema',return_value=[100]*5),patch('engine.vwap',return_value=[100]*5):
            a=analyze(cs,P,asof=BEGIN+5*TF)
            self.assertEqual(a['triple'],'WAIT');self.assertEqual(a['signal'],'WAIT');self.assertIsNone(a['vwap_start'])
    def test_sector_official_mapping_and_rank(self):
        row=parse_sectors({'timestamp':'30-Dec-2026 12:30:00','data':[{'index':'NIFTY IT','last':'40000','percentChange':'-3.1'},{'index':'NIFTY BANK','last':50000,'percentChange':1.2}]})
        self.assertEqual(row['values']['IT']['pct'],-3.1)
        r=ranks(store.CAT,{'ITC':103,'TCS':101},{'ITC':{'prev_close':100},'TCS':{'prev_close':100}},row['values'])
        self.assertEqual(r['sector'][0],'IT');self.assertEqual(r['stock'][0],'ITC')
    def test_ema_no_retro_and_stock_zero_volume(self):
        cs=[c(i,100+i,101+i,99+i,100+i,0) for i in range(10)]
        self.assertEqual(dema(cs[:4],5),dema(cs,5)[:4])
        self.assertTrue(all(x is None for x in vwap(cs,3)))
        self.assertIsNotNone(vwap(cs,3,True)[-1])
        self.assertEqual(analyze(cs,P,asof=BEGIN+10*TF)['volume_status'],'DATA UNAVAILABLE')
    def test_orb_time_first_and_reentry(self):
        cs=[c(0),c(1),c(2),c(3,104,106,103,105),c(4),c(5,105,107,104,106),c(6,96,97,94,95)]
        a=analyze(cs,P,asof=BEGIN+7*TF)
        self.assertEqual(a['orb_first_time'],BEGIN+4*TF)
        self.assertEqual(a['orb_first_direction'],'UP');self.assertEqual(a['orb_time'],BEGIN+7*TF);self.assertEqual(a['orb_count'],1)
class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();d=Path(self.tmp.name)
        self.patch=patch.multiple(store,DATA=d,DB=d/'test.sqlite3');self.patch.start();store.init()
    def tearDown(self):
        self.patch.stop();self.tmp.cleanup()
    def test_timer_seed_resume_reset(self):
        ts=BEGIN+6*TF
        a={'closed_at':ts,'triple':'UP','signal':'BUY','triple_start':ts-TF,'full_start':ts,'triple_streak_bars':2,'full_streak_bars':1}
        store.observe_timers('ITC',a,P,ts+1000)
        m=store.timer_rows(DATE,5)
        self.assertEqual(m['ITC','core']['start_ts'],ts-TF);self.assertEqual(m['ITC','full']['start_ts'],ts+1000)
        store.observe_timers('ITC',a,P,ts+5000)
        self.assertEqual(store.timer_rows(DATE,5)['ITC','full']['start_ts'],ts+1000)
        a.update(closed_at=ts+TF,triple='DOWN',signal='WAIT',triple_start=ts+TF,triple_streak_bars=1)
        store.observe_timers('ITC',a,P,ts+TF+2000)
        m=store.timer_rows(DATE,5)
        self.assertEqual(m['ITC','core']['start_ts'],ts+TF+2000);self.assertNotIn(('ITC','full'),m)
        a.update(closed_at=ts+2*TF,triple='WAIT');store.observe_timers('ITC',a,P,ts+2*TF+100)
        self.assertEqual(store.timer_rows(DATE,5),{})
    def test_leader_overtake_freeze(self):
        t=BEGIN
        store.observe_leaders(DATE,{'stock':('ITC',1),'sector':('Banking',2)},t,True)
        store.observe_leaders(DATE,{'stock':('SBIN',3)},t+30000,True)
        store.observe_leaders(DATE,{'stock':('TCS',4)},t+90000,True)
        cur,hist,events=store.leader_snapshot(DATE,t+90000)
        self.assertEqual(cur['stock']['leader'],'TCS');self.assertEqual(len(events),1);self.assertEqual(events[0]['duration_ms'],60000)
        end=session_time(DATE,15,15)
        store.freeze_leaders(end+5000);store.observe_leaders(DATE,{'stock':('ITC',5)},end+5000,True)
        cur,hist,_=store.leader_snapshot(DATE,end+5000)
        self.assertEqual(cur['stock']['end_ts'],end);self.assertEqual(cur['sector']['end_ts'],end)
    def test_independent_trade_immutable_pnl(self):
        ts=BEGIN+5*TF
        for strategy in ('3/3 CORE','6/6 FULL'):
            store.enter('ITC',DATE,'BUY',ts,100,P,strategy,ts)
            store.enter('ITC',DATE,'BUY',ts+TF,120,P,strategy,ts+TF)
        self.assertEqual(len(store.active()),2)
        for t in store.active():
            store.close_trade(t['id'],ts+TF,110,'SL')
            store.close_trade(t['id'],ts+2*TF,80,'wrong')
        for t in store.trades(DATE):
            self.assertEqual(t['gross_pnl'],10);self.assertEqual(t['exit_price'],110)
            self.assertEqual(t['exit_ts'],ts+TF);self.assertLess(t['net_pnl'],10)
        store.enter('ITC',DATE,'BUY',ts+2*TF,110,P,'3/3 CORE',ts+2*TF)
        self.assertEqual(store.active(),[])
    def test_legacy_database_migration(self):
        with store.connection() as db:
            db.execute('DROP TABLE papers')
            db.execute('CREATE TABLE papers(id INTEGER PRIMARY KEY,symbol TEXT,day TEXT,side TEXT,entry_ts INTEGER,entry_price REAL,params TEXT,exit_ts INTEGER,exit_price REAL,exit_reason TEXT,UNIQUE(symbol,day,entry_ts))')
            db.execute('CREATE UNIQUE INDEX only_one_open ON papers(symbol) WHERE exit_reason IS NULL')
            db.execute('INSERT INTO papers VALUES(?,?,?,?,?,?,?,?,?,?)',(42,'ITC',DATE,'BUY',BEGIN,100,json.dumps(P),BEGIN+TF*3,110,'SL'))
        store.init();store.init()
        t=store.trades(DATE)[0]
        self.assertEqual(t['id'],42);self.assertEqual(t['strategy'],'6/6 FULL');self.assertEqual(t['exit_price'],110)
    def test_demo_isolated_cap(self):
        store.save_web_preferences({'demo_alerts':True})
        d=native_api.demo_snapshot(Worker(None))
        for side in ('BUY','SELL'):
            self.assertLessEqual(len([t for t in d['papers'] if t['strategy']=='3/3 CORE' and t['side']==side]),5)
        self.assertEqual(store.active(),[]);self.assertEqual(store.combined_alerts(),[])
    def test_real_quote_square_off_without_candle_wait(self):
        p=store.settings()['params'];ts=session_time(DATE,14,55);end=cutoff(DATE,p)
        store.enter('ITC',DATE,'BUY',ts+1000,100,p,'3/3 CORE',ts)
        store.enter('ITC',DATE,'SELL',ts+1000,100,p,'6/6 FULL',ts)
        class Fake:
            def quotes(self,keys):return {'nse_cm|itc':{'price':102,'ts':end+1000,'prev_close':98}}
        w=Worker(Fake());w.tokens={'ITC':'nse_cm|itc'}
        def once(*a):w.stop.set()
        with patch('worker.now_ms',return_value=end+2000),patch.object(w.stop,'wait',side_effect=once):
            w.paper_exit_loop()
        ts=store.trades(DATE);self.assertEqual(len(ts),2)
        self.assertTrue(all(t['exit_price']==102 and t['exit_ts']==end+1000 and t['exit_reason'].startswith('AUTO 14:59') for t in ts))
        self.assertEqual({t['gross_pnl'] for t in ts},{2,-2})
    def test_paper_cutoff_no_new_entries(self):
        w=Worker(None);ts=session_time(DATE,14,55);p={**store.settings()['params'],'square_off':899}
        a={'closed_at':ts,'triple':'UP','signal':'BUY','close':100}
        w.observe('ITC',store.CAT['ITC'],a,p,ts+1000)
        a['closed_at']=session_time(DATE,15,0)
        w.observe('ITC',store.CAT['ITC'],a,p,a['closed_at']+1000)
        self.assertEqual(store.active(),[])
if __name__=='__main__':unittest.main()
