import os,sys,tempfile,unittest,json,threading,urllib.request,urllib.error
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from engine import *
from broker import *
import store
from worker import Worker
from server import WebServer,validate_settings
DATE='2026-12-29'
BEGIN=session_time(DATE,9,15)
TF=300000
def bar(i,o,h,l,c,v=100):return Candle(BEGIN+i*TF,o,h,l,c,v)
def base():
    return [bar(0,100,101,99,100),bar(1,100,101,99,100),bar(2,100,101,99,100)]
class ScannerTests(unittest.TestCase):
    def setUp(self):
        self.p={**DEFAULTS,'vwap':3,'dema':2,'atr':2,'vol_period':3}
    def test_full_body_and_strict_lines_buy(self):
        cs=base()+[bar(3,104,105,103.9,104.5,150),bar(4,112,114,111.9,113,150)]
        r=analyze(cs,self.p,asof=BEGIN+5*TF)
        self.assertEqual(r['orb'],'UP');self.assertEqual(r['orb_high'],101)
        self.assertTrue(r['bull_checks'][0]);self.assertTrue(r['bull_checks'][1])
        self.assertTrue(r['volume_pass']);self.assertEqual(r['vwap_side'],'UP')
    def test_body_cross_only_not_confirmed_and_missing_orb(self):
        cs=base()+[bar(3,100,105,99.8,104,200)]
        r=analyze(cs,self.p,asof=BEGIN+4*TF)
        self.assertFalse(r['bull_checks'][0]);self.assertEqual(r['orb'],'WAIT')
        r=analyze(cs[1:],self.p,asof=BEGIN+4*TF);self.assertFalse(r['orb_locked'])
    def test_closed_only(self):
        cs=base()+[bar(3,104,105,103.9,104.5,150)]
        r=analyze(cs,self.p,asof=BEGIN+3*TF+200)
        self.assertEqual(r['ts'],cs[2].ts);self.assertNotEqual(r['signal'],'BUY')
    def test_volume_excludes_current_and_index(self):
        cs=base()+[bar(3,104,105,103,104.5,200)]
        r=analyze(cs,self.p,asof=BEGIN+4*TF);self.assertEqual(r['volume_ratio'],2)
        cs[-1]=bar(3,104,105,103,104.5,0)
        self.assertFalse(analyze(cs,self.p,asof=BEGIN+4*TF)['volume_pass'])
        self.assertTrue(analyze(cs,self.p,True,BEGIN+4*TF)['volume_pass'])
    def test_red_down_same_candle_volume(self):
        cs=base()+[bar(3,96,96.1,94,95,100)]
        r=analyze(cs,self.p,asof=BEGIN+4*TF);self.assertTrue(r['bear_checks'][0]);self.assertTrue(r['bear_checks'][1]);self.assertEqual(r['orb'],'DOWN')
    def test_atr_zones_and_touch(self):
        self.assertEqual([zone(x) for x in [1.49,1.5,2.49,2.5,4,4.01]],['LOW','MEDIUM','MEDIUM','EXCELLENT','EXCELLENT','HIGH'])
        c=bar(3,104,106,103,105);self.assertEqual(side(103,c),'WAIT');self.assertEqual(side(106,c),'WAIT')
    def test_sl_both_directions_and_gap(self):
        cs=base()+[bar(3,110,111,99,105),bar(4,105,106,94,98)]
        # Both touch 100; second has 2/7 body below -> 28.57%, so not SL at 30%.
        with patch('engine.dema',return_value=[100]*len(cs)):
            self.assertIsNone(stop_loss(cs,cs[2].ts,True,self.p,BEGIN+5*TF))
        cs[-1]=bar(4,105,106,92,95)
        with patch('engine.dema',return_value=[100]*len(cs)):
            self.assertEqual(stop_loss(cs,cs[2].ts,True,self.p,BEGIN+5*TF)['price'],95)
            self.assertIsNone(stop_loss(cs,cs[2].ts,True,self.p,BEGIN+4*TF+1))
        rev=base()+[bar(3,95,101,94,97),bar(4,95,106,94,105)]
        with patch('engine.dema',return_value=[100]*len(rev)):
            self.assertEqual(stop_loss(rev,rev[2].ts,False,self.p,BEGIN+5*TF)['price'],105)
        gap=cs[:4]+[bar(5,105,106,92,95)]
        with patch('engine.dema',return_value=[100]*len(gap)):
            self.assertIsNone(stop_loss(gap,gap[2].ts,True,self.p,BEGIN+6*TF))
    def test_broker_parser_and_allowlist(self):
        d={'data':{'candles':[[BEGIN,100,101,99,100,150],[BEGIN+TF,100,101,99,100,150]]}}
        self.assertEqual(len(parse_candles(d,DATE)),2)
        self.assertFalse(valid_url('https://kotaksecurities.com.evil.test'))
        self.assertFalse(valid_url('http://mis.kotaksecurities.com'))
        self.assertTrue(valid_url('https://mis.kotaksecurities.com'))
class StorageHTTPTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();d=Path(self.tmp.name)
        self.patch=patch.multiple(store,DATA=d,DB=d/'test.sqlite3');self.patch.start()
        store.init();self.worker=Worker(None)
        self.server=WebServer(0,self.worker,'test-password-for-the-suite')
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()
        self.url='http://127.0.0.1:'+str(self.server.server_port);self.cookie=None
    def tearDown(self):
        self.server.shutdown();self.server.server_close();self.thread.join(2);self.patch.stop();self.tmp.cleanup()
    def req(self,path,body=None,origin=None):
        h={}
        if self.cookie:h['Cookie']=self.cookie
        if body is not None:h.update({'Content-Type':'application/json','Origin':origin or self.url})
        req=urllib.request.Request(self.url+path,None if body is None else json.dumps(body).encode(),h)
        try:
            with urllib.request.urlopen(req,timeout=3) as r:
                if r.headers.get('Set-Cookie'):self.cookie=r.headers['Set-Cookie'].split(';')[0]
                return r.status,json.loads(r.read())
        except urllib.error.HTTPError as e:return e.code,json.loads(e.read())
    def login(self):self.assertEqual(self.req('/api/login',{'password':'test-password-for-the-suite'})[0],200)
    def test_auth_and_shared_params(self):
        self.assertEqual(self.req('/api/settings')[0],401)
        self.assertEqual(self.req('/api/login',{'password':'wrong'})[0],401)
        self.login()
        _,s=self.req('/api/settings')
        b={k:s[k] for k in ('params','watch','custom')};b['params']['min_atr']=.22
        self.assertEqual(self.req('/api/settings',b,origin='https://evil.example')[0],403)
        self.assertEqual(self.req('/api/settings',b)[0],200)
        self.assertEqual(self.req('/api/settings')[1]['params']['min_atr'],.22)
        b['params']['timeframe']=3;b['params']['orb']=10
        self.assertEqual(self.req('/api/settings',b)[0],400)
        self.assertEqual(self.req('/api/logout',{})[0],200);self.assertEqual(self.req('/api/settings')[0],401)
    def test_candles_and_backup_migration(self):
        store.put('ITC','import',5,base());store.put('ITC','import',5,base())
        self.assertEqual(len(store.candles('ITC','import',5,DATE)),3)
        self.login()
        status,body=self.req('/api/scan?source=import&date='+DATE)
        self.assertEqual(status,200);self.assertEqual(len(body['results']),1);self.assertFalse(body['results'][0]['fresh'])
        self.assertEqual(self.req('/api/candles?source=import&symbol=ITC&date='+DATE)[1]['candles'][0]['o'],100)
        backup=store.backup(Path(self.tmp.name)/'test-backup.sqlite3')
        settings=store.settings();settings['watch']=[];store.save_settings(settings)
        store.restore(backup);self.assertTrue(store.settings()['watch'])
        self.assertEqual(len(store.candles('ITC','import',5,DATE)),3)
    def test_native_snapshot_auth_two_devices_and_shared_params(self):
        self.assertEqual(self.req('/api/native/snapshot')[0],401)
        self.login()
        today=day(now_ms())
        date=today if mins(now_ms())>=575 else DATE
        ts=session_time(date,9,15)
        store.put('ITC','kotak',5,[Candle(ts+i*TF,100,101,99,100,100) for i in range(3)])
        store.put_quotes(date,{'ITC':{'prev_close':98.0,'price':100,'ts':ts}})
        self.assertEqual(self.req('/api/native/params',{'min_atr':.25})[0],200)
        a=self.req('/api/native/snapshot')[1]
        self.cookie=None
        self.login()
        b=self.req('/api/native/snapshot')[1]
        self.assertEqual(a['version'],1)
        self.assertEqual(a['params'],b['params'])
        self.assertEqual(a['rows'],b['rows'])
        self.assertEqual(a['params']['min_atr'],.25)
        self.assertEqual(a['fresh_count'],0)
        self.assertEqual(self.req('/api/native/watch',{'symbol':'HAL','action':'add'})[0],200)
        self.assertIn('HAL',self.req('/api/native/snapshot')[1]['watch'])
        self.assertEqual(self.req('/api/native/watch',{'symbol':'HAL','action':'remove'})[0],200)
        self.assertNotIn('HAL',self.req('/api/native/snapshot')[1]['watch'])
        self.assertEqual(self.req('/api/native/params',{'paper':True})[0],400)
        self.assertEqual(self.req('/api/native/params',{'min_atr':.4},origin='https://evil.example')[0],403)
        self.assertEqual(self.req('/api/native/params',{'timeframe':3,'orb':10})[0],400)
    def test_native_candle_contract(self):
        self.login()
        with patch('native_api.now_ms',return_value=BEGIN+4*TF):
            store.put('ITC','kotak',5,base()+[bar(3,104,105,103,104.5,200),bar(4,106,107,105,106.5,200)])
            store.put_quotes(DATE,{'ITC':{'prev_close':98.0}})
            status,d=self.req('/api/native/snapshot')
            self.assertEqual(status,200)
            row=next(r for r in d['rows'] if r['instrument']['id']=='ITC')
            self.assertEqual(len(row['candles']),4)
            self.assertEqual(row['prev_close'],98.0)
            self.assertEqual(row['analysis']['orb'],'UP')
            self.assertFalse(row['fresh'])
            self.assertEqual(len(row['analysis']['bull_checks']),6)
            self.assertEqual(d['date'],DATE)
    def test_paper_no_duplicate(self):
        s=store.settings()
        store.enter('ITC',DATE,'BUY',BEGIN,100,s['params']);store.enter('ITC',DATE,'BUY',BEGIN+TF,101,s['params'])
        self.assertEqual(len(store.active()),1)
        t=store.active()[0];store.close_trade(t['id'],BEGIN+2*TF,99,'DEMA SL')
        self.assertEqual(len(store.active()),0)
        self.assertEqual(store.trades(DATE)[0]['exit_reason'],'DEMA SL')
if __name__=='__main__':unittest.main()
