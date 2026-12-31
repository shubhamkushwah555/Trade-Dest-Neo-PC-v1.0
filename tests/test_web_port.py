import sys,unittest,tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from engine import *
import store,native_api
from worker import Worker
class WebPortTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();d=Path(self.tmp.name)
        self.patch=patch.multiple(store,DATA=d,DB=d/'test.sqlite3');self.patch.start();store.init()
    def tearDown(self):
        self.patch.stop();self.tmp.cleanup()
    def test_all_catalog_independent_favorites(self):
        s=store.settings();s['watch']=[];store.save_settings(s)
        d=native_api.snapshot(Worker(None))
        self.assertEqual(len(d['rows']),204)
        self.assertEqual(d['watch'],[])
        self.assertEqual(d['fresh_count'],0)
    def test_demo_isolated(self):
        d=native_api.demo_snapshot(Worker(None))
        self.assertEqual(len(d['rows']),204)
        self.assertEqual(d['status']['mode'],'DEMO')
        self.assertTrue(all(r['candles'] and not r['fresh'] for r in d['rows']))
        self.assertEqual(store.day_options('kotak',5),[])
        self.assertEqual(store.alerts(),[])
    def test_baseline_no_retro_and_dedupe(self):
        w=Worker(None);dt='2026-12-30';ts=session_time(dt,10,0)
        s=store.settings();p=s['params'];r={'closed_at':ts,'ts':ts-300000,'triple':'UP','signal':'BUY','close':200}
        item=store.CAT['ITC'];store.save_web_preferences({'paper':True})
        w.observe('ITC',item,r,p,ts+1000)
        self.assertEqual(store.alerts(),[]);self.assertEqual(store.active(),[])
        r['closed_at']+=300000;r['ts']+=300000
        w.observe('ITC',item,r,p,ts+301000)
        self.assertEqual(len(store.alerts()),1);self.assertEqual(len(store.active()),2)
        r['closed_at']+=300000;r['ts']+=300000
        w.observe('ITC',item,r,p,ts+601000)
        self.assertEqual(len(store.alerts()),1)
    def test_stale_candle_no_signal(self):
        w=Worker(None);dt='2026-12-30';ts=session_time(dt,10,0);p=store.settings()['params']
        r={'closed_at':ts,'ts':ts-300000,'triple':'UP','signal':'BUY','close':200}
        item=store.CAT['ITC'];w.observe('ITC',item,r,p,ts+1000)
        r['closed_at']+=300000;r['ts']+=300000
        w.observe('ITC',item,r,p,ts+900000)
        self.assertEqual(store.alerts(),[])
if __name__=='__main__':unittest.main()
