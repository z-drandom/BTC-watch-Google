import os,re,io,news_rules as nr
import json, unittest, tempfile
from pathlib import Path
from unittest.mock import patch
import fetch_news as f
import us_daily as us

X=dict(title="US spot Bitcoin ETF net inflows",excerpt="Funds reported 28 million",source="机构",time=1710000000000,link="https://example.org/a",kind="媒体报道",reliability=90)
R=dict(id=0,keep=True,category="btc",quote="Bitcoin ETF net inflows",title="比特币基金录得净流入",label="基金净流入",summary="现货基金录得净流入",reason="现货需求可能增加",bias=1,impact=55,importance=65)


class Tests(unittest.TestCase):
    def setUp(self):
        for ctx in [patch.dict(os.environ,{'GITHUB_STEP_SUMMARY':''}),
                    patch.dict(f.C,dict(min_score=15,importance_weight=52,component_min=20)),
                    patch.object(f,'DOWN',re.compile('net outflows'))]:
            ctx.start()
            self.addCleanup(ctx.stop)

    def test_policy(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'NEWS_RULES.md'
            src=nr.FILE.read_text()
            for threshold,expected in [(15,1),(80,0)]:
                p.write_text(re.sub(r'(?m)^min_score\s*=\s*\d+',f'min_score = {threshold}',src))
                settings,version=nr.load_rules(p)
                with patch.dict(f.C,dict(min_score=settings['min_score'])),patch.object(f,'ask',return_value=dict(rows=[R])):
                    self.assertEqual(len(f.review([X],[])),expected)
            p.write_text(src.replace('min_score','min_scorre'))
            self.assertRaises(ValueError,nr.load_rules,p)

    def test_wire(self):
        def response(obj):
            return io.BytesIO(json.dumps(dict(choices=[dict(finish_reason='stop',message=dict(content=json.dumps(obj)))])).encode())
        with patch.dict(os.environ,{'DEEPSEEK_API_KEY':'fixture'}),patch.object(f.urllib.request,'urlopen',side_effect=[response(dict(rows=[R])),response(dict(rows=[R])),response(dict(ids=[],view='')),response(dict(rows=[]))]) as wire:
            f.synthesis(f.review([X],[]),[])
            us.render(f.datetime.now(f.CN),[dict(X,body='fixture',date='2026-01-01')],[])
            prompts=nr.load_rules()[0]['prompts']
            for call,key in zip(wire.call_args_list,['initial','review','final','us'],strict=True):
                msgs=json.loads(call.args[0].data)['messages']
                self.assertEqual(msgs[0]['content'],prompts['system'])
                self.assertIn(prompts[key].replace('{limit}',str(f.C['max_publish'])),msgs[1]['content'])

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

    def test_us_to_btc(self):
        end=f.timestamp('2026-12-28T20:00:00Z')
        for name,base in us.SITES.items():
            raw=[(base+'a','Bitcoin bill','2026-12-28T16:00:00Z',''),
                 (base+'b','Bitcoin vote','2026-12-27',''),
                 (base+'c','Local parade','2026-12-28T15:00:00Z',''),
                 (base+'d','Bitcoin future','2026-12-29T15:00:00Z','')]
            with patch.object(us,'fetch',return_value=raw),patch.object(f,'DIRECT',re.compile('Bitcoin')),patch.object(f,'MACRO',re.compile('FOMC')),patch.object(f,'NOISE',re.compile('spam')):
                events,notes=f.official_btc(name,end-48*3600000,end)
                self.assertEqual([e['title'] for e in events],['Bitcoin bill'])
                self.assertEqual([e['title'] for e in notes],['Bitcoin vote'])
                self.assertNotIn('time',notes[0])

    def test_label_length(self):
        self.assertTrue(f.valid(dict(R,label='美国众议院拟表决稳定币法案'),X))
        self.assertFalse(f.valid(dict(R,label='字'*19),X))

    def test_retry_only_view(self):
        with patch.object(f,'ask',side_effect=[{'ids':[0],'view':'编造99%'},{'view':'有买盘，持续性待确认'}]) as m:
            events,view=f.synthesis([(R,X)],[])
            self.assertEqual((events,view,m.call_count),([R],'有买盘，持续性待确认',2))

    def test_rejected_stays_rejected(self):
        with patch.object(f,'ask',return_value={'ids':[]}) as m:
            self.assertEqual(f.synthesis([(R,X)],[])[0],[])
            self.assertEqual(m.call_count,1)

    def test_partial_survives(self):
        with patch.object(f,'ask',side_effect=[{'ids':[1],'view':'编造99%'},RuntimeError()]):
            self.assertEqual(f.synthesis([(dict(R,id=1),X),(R,X)],[])[0],[R])
        with patch.object(f,'ask',side_effect=RuntimeError()):
            self.assertEqual(f.synthesis([(dict(R,score=54),X)],[])[0][0]['score'],54)

    def test_topics(self):
        w=dict(R,category='world',bias=0)
        with patch.object(f,'ask',return_value=dict(rows=[w])):
            self.assertEqual(f.review([X],[])[0][0]['category'],'world')
        with patch.object(f,'ask',side_effect=[dict(rows=[R]),dict(rows=[dict(R,category='world')])]):
            self.assertEqual(f.review([X],[]),[])
        for word in ['Nasdaq','AI chips','Trump','crude oil','war','军事行动']:
            self.assertTrue(f.WORLD.search(word))
        y=dict(X,title='Nvidia AI chips')
        self.assertEqual(f.balanced([X,X,y],2),[X,y])
        self.assertEqual(f.balanced([X,X],2),[X,X])
        self.assertEqual(f.balanced([],3),[])

    def test_quiet(self):
        with patch.object(f,'ask') as m:
            f.synthesis([],[])
            m.assert_not_called()
