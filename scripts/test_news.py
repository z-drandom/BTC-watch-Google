import json, unittest, tempfile
from pathlib import Path
from unittest.mock import patch
import fetch_news as f
import us_daily as us

X=dict(title="US spot Bitcoin ETF net inflows",excerpt="Funds reported 28 million",source="机构",time=1710000000000,link="https://example.org/a",kind="媒体报道",reliability=90)
R=dict(id=0,keep=True,quote="Bitcoin ETF net inflows",title="比特币基金录得净流入",label="基金净流入",summary="现货基金录得净流入",reason="现货需求可能增加",bias=1,impact=55,importance=65)


class Tests(unittest.TestCase):
    def test_disagree(self):
        with patch.object(f,'ask',side_effect=[dict(rows=[R]),dict(rows=[dict(R,bias=-1)])]):
            self.assertEqual(f.review([X],[]),[])

    def test_stamp(self):
        with patch.object(f,'ask',return_value=dict(rows=[R])):
            e=f.review([X],[])[0][0]
            self.assertGreater(e['stamp'],e['time'])
            self.assertEqual(e['score'],54)

    def test_no_fabrication(self):
        for k,v in [('quote','fake quote'),('impact',110),('bias',True),('title','资金增加80%'),('label','untranslated')]:
            self.assertFalse(f.valid(dict(R,**{k:v}),X))

    def test_retry(self):
        with patch.object(f,'ask',side_effect=[dict(rows=[R]),dict(rows=[dict(id=3,keep=False)])]) as mock:
            result=f.rows('',[dict(id=0),dict(id=3)])
            self.assertEqual(mock.call_args.args[1]['items'],[dict(id=3)])
            self.assertFalse(result[3]['keep'])

    def test_missing(self):
        with patch.object(f,'ask',return_value={'rows':[]}):
            with self.assertRaises(ValueError):
                f.rows('',[{'id':0}])

    def test_failure(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'news.json'
            src='{"events":[],"updatedAt":"2025-01-01T00:00:00Z","macro":{}}'
            p.write_text(src)
            with patch.object(f,'NEWS_JSON',p),patch.object(f,'collect',return_value=([X],[])),patch.object(f,'ask',side_effect=RuntimeError):
                self.assertRaises(RuntimeError,f.run)
                self.assertEqual(p.read_text(),src)

    def test_dedup(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'news.json'
            p.write_text('{"events":[],"updatedAt":"2025-01-01T00:00:00Z","macro":{}}')
            with patch.object(f,'NEWS_JSON',p),patch.object(f,'collect',return_value=([X,X],[])),patch.object(f,'macro_update',return_value={}),patch.object(f,'ask',side_effect=[dict(rows=[R]),dict(rows=[R]),dict(ids=[0],view='基金买盘回升，持续性待确认')]):
                f.run()
                f.run()
                self.assertEqual(len(json.loads(p.read_text())['events']),1)

    def test_timezone(self):
        self.assertRaises(ValueError,f.timestamp,'2026-01-01')
        self.assertEqual(f.timestamp('2026-01-01T08:00:00+08:00'),f.timestamp('2026-01-01T00:00:00Z'))

    def test_url(self):
        self.assertEqual(f.url('https://a.com/b?utm_source=a&k=4'),'https://a.com/b?k=4')
        self.assertFalse(f.url('https://bad@host.com/'))

    def test_funds(self):
        cells=['24 Dec 2026','(21)']+['0']*9+['-21']
        raw='<tr>'+''.join('<td>'+v+'</td>' for v in cells)+'</tr>'
        d=f.datetime(2026,12,26).date()
        self.assertEqual(list(f.funds(raw,d)),[['2026-12-24',-21]])
        self.assertFalse(list(f.funds(raw.replace('(21)','-'),d)))

    def test_partial(self):
        self.assertIn('核查不完整',us.render(f.datetime.now(f.CN),[],['国会']))

    def test_politics(self):
        item=dict(title='A bill proposed',source='国会',body='House bill',date='2026-01-01',link='https://www.congress.gov/')
        with patch.object(us,'ask',return_value=dict(lead='议案待审',risk='关注表决',rows=[dict(id=0,quote='bill proposed',fact='议员提出法案。')])):
            self.assertIn('议员提出法案。',us.render(f.datetime.now(f.CN),[item],[]))
