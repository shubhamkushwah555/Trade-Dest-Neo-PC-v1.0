import sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from engine import Candle,session_time,complete_session
from worker import Worker
from external_feed import parse_cash,parse_vix
import native_api,store

def bars(date,tf=5):
    return [Candle(session_time(date,9,15)+i*tf*60000,100,110,90,105,10) for i in range(375//tf)]

class V11Tests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();d=Path(self.tmp.name)
        self.patch=patch.multiple(store,DATA=d,DB=d/'test.sqlite3');self.patch.start();store.init()
    def tearDown(self):
        self.patch.stop();self.tmp.cleanup()
    def test_cash_parse_dated_signed_values(self):
        rows=parse_cash([{'category':'FII/FPI','date':'29-Dec-2026','netValue':'-1,234.50'},
            {'category':'DII','date':'29-Dec-2026','netValue':'0'},
            {'category':'DII','date':'30-Dec-2026','netValue':'NA'}])
        self.assertEqual(len(rows),1);self.assertEqual(rows[0]['fii'],-1234.5);self.assertEqual(rows[0]['dii'],0)
        store.put_external('cash',rows[0])
        self.assertIsNone(store.external('cash','2026-12-28',earlier=True))
        self.assertEqual(store.external('cash','2026-12-30',earlier=True)['date'],'2026-12-29')
    def test_vix_quote_without_fabricated_candles(self):
        v=parse_vix({'timestamp':'30-Dec-2026 15:30:00','data':[{'index':'INDIA VIX','last':'13.28','previousClose':'13.00'}]})
        self.assertEqual(v['price'],13.28);store.put_external('vix',v)
        d=native_api.snapshot(Worker(None),'2026-12-30')
        r=next(x for x in d['rows'] if x['instrument']['id']=='IDX_INDIAVIX')
        self.assertEqual(r['quote_price'],13.28);self.assertEqual(r['quote_source'],'NSE snapshot')
        self.assertEqual(r['candles'],[]);self.assertEqual(r['analysis']['signal'],'NO DATA');self.assertFalse(r['fresh'])
        self.assertIsNone(parse_vix({'data':[{'index':'INDIA VIX','last':99}]}))
    def test_backfill_uses_previous_actual_session_and_does_not_alert(self):
        class Fake:
            def candles(self,key,date,tf):
                # Monday is a holiday in this test; Friday was the last session.
                return bars(date,tf) if date=='2026-12-25' else []
        w=Worker(Fake())
        w.tokens={'IDX_NIFTY50':'nse_cm|Nifty 50','ITC':'nse_cm|1'}
        with patch.object(w.stop,'wait',return_value=False):
            w.backfill_cpr('2026-12-29',store.settings()['params'],[store.CAT['IDX_NIFTY50'],store.CAT['ITC']],10)
        self.assertEqual(store.cpr_reference('2026-12-29',5),'2026-12-25')
        self.assertEqual(len(store.candles('ITC','kotak',5,'2026-12-25')),75)
        self.assertEqual(store.alerts(),[]);self.assertEqual(store.active(),[])
        d=native_api.snapshot(w,'2026-12-29')
        r=next(x for x in d['rows'] if x['instrument']['id']=='ITC')
        self.assertAlmostEqual(r['cpr']['pivot'],(110+90+105)/3)
        self.assertEqual(r['cpr']['date'],'2026-12-25')
    def test_incomplete_cpr_stays_unavailable(self):
        prior='2026-12-29';date='2026-12-30'
        store.set_cpr_reference(date,5,prior);store.put('ITC','kotak',5,bars(prior)[:-1])
        d=native_api.snapshot(Worker(None),date)
        self.assertIsNone(next(x['cpr'] for x in d['rows'] if x['instrument']['id']=='ITC'))
        self.assertEqual(complete_session(bars(prior)[:-1],prior,5),[])
    def test_no_wrong_older_cpr_reference(self):
        store.put('ITC','kotak',5,bars('2026-12-28'))
        d=native_api.snapshot(Worker(None),'2026-12-30')
        self.assertIsNone(next(x['cpr'] for x in d['rows'] if x['instrument']['id']=='ITC'))

if __name__=='__main__':unittest.main()
