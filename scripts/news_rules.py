"""Runtime configuration shared by both collectors (Python 3.11+)."""
from pathlib import Path
import json, hashlib, os, re, tomllib
from urllib.parse import urlsplit

FILE=Path(__file__).resolve().parents[1]/'NEWS_RULES.md'
LIMITS=dict(window_hours=(1,168),max_candidates=(1,100),batch=(1,10),min_feeds=(1,100),
            importance_weight=(0,100),aggregator_cap=(0,100),component_min=(0,100),
            min_score=(0,100),max_delta=(0,100),max_publish=(1,20),us_hours=(1,72),min_us=(1,5))
DOMAINS={'白宫':'www.whitehouse.gov','众院议长':'www.speaker.gov','众院民主党领导层':'democraticleader.house.gov','国会':'www.congress.gov','CBO':'www.cbo.gov'}

def require(ok,key):
    if not ok:
        raise ValueError('NEWS_RULES.md 请检查 '+str(key))

def secure(u):
    x=urlsplit(u)
    return x.scheme=='https' and x.hostname and not x.username and not x.password and not re.search(r'\s',u)

def load_rules(path=FILE):
    blocks=re.findall(r'^~~~toml\n(.*?)^~~~[ \t]*$'.replace('~~~',chr(96)*3),path.read_text(encoding='utf8'),re.M|re.S)
    require(len(blocks)==1,'toml')
    c=tomllib.loads(blocks[0])
    expected=set(LIMITS)|set('verify_tag feeds required_tiers us_sources filters prompts'.split())
    require(set(c)==expected,expected^set(c))
    require(re.fullmatch('[A-Za-z0-9_-]{1,32}',c['verify_tag']),'verify_tag')
    for k,(lo,hi) in LIMITS.items():
        require(type(c[k])==int and lo<=c[k]<=hi,k)
    for section,keys in [('filters','direct macro world noise up down'),('prompts','system initial review final us')]:
        require(set(c[section])==set(keys.split()),section)
        for k,v in c[section].items():
            require(isinstance(v,str) and v.strip(),k)
            if section=='filters':
                require(not re.compile(v,re.I).search(''),k)
    require('{limit}' in c['prompts']['final'],'final {limit}')
    feeds=c['feeds']
    require(isinstance(feeds,list) and c['min_feeds']<=len(feeds)<=100,'min_feeds')
    for f in feeds:
        require(set(f)=={'name','tier','rel','url'} and secure(f['url']) and f['name'].strip() and f['tier'].strip() and type(f['rel'])==int and 0<=f['rel']<=100,'feeds')
    for k in ('name','url'):
        require(len({f[k] for f in feeds})==len(feeds),k)
    require(isinstance(c['required_tiers'],list) and set(c['required_tiers'])<={f['tier'] for f in feeds},'required_tiers')
    require(len(c['us_sources'])>=c['min_us'],'min_us')
    for n,u in c['us_sources'].items():
        require(secure(u) and n in DOMAINS and urlsplit(u).hostname==DOMAINS[n],n)
        if n=='国会':
            require(u=='https://www.congress.gov/',n)
    return c,hashlib.sha256(json.dumps(c,sort_keys=True).encode()).hexdigest()[:12]

C,VERSION=load_rules()

def report(line):
    print(line)
    if os.getenv('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'],'a') as fp:
            print(line+'\n',file=fp)

if __name__=='__main__':
    import sys
    report(f"规则版本 {VERSION} · 双类新闻 {len(C['feeds'])+len(C['us_sources'])} 源 / {C['window_hours']} 小时 · 美国 {len(C['us_sources'])} 源 / {C['us_hours']} 小时")
    report(f"最低分 {C['min_score']} · 规模权重 {C['importance_weight']}% · 单项底线 {C['component_min']} · 允许分差 {C['max_delta']} · 每批 {C['batch']} · 每类最多发布 {C['max_publish']}")
    if '--live' in sys.argv:
        from fetch_news import ask, RUBRIC, collect, now
        collect(now())
        tag=C['verify_tag']
        result=ask('只做离线样例核验，按附带初评规则判断纯行情标题。只返回 JSON 对象，tag 原样返回输入的 tag，keep 为布尔值。\n'+RUBRIC.split('逐条返回')[0],dict(tag=tag,title='BTC price rises 2%'))
        require(result.get('tag')==tag and result.get('keep') is False,'DeepSeek 样例应排除纯行情或核对验证标记')
        from fetch_news import rows
        probe=rows(RUBRIC,[dict(id=0,source='模拟测试',title='Senate committee proposes stablecoin licensing bill',excerpt='The Senate committee proposed a stablecoin licensing bill. No vote has taken place.',date='2026-12-28')],recent=[])[0]
        label=probe.get('label','')
        if probe['keep']:
            require(0<len(label)<=18 and re.search('[一-龥]',label) and not re.search(r'[<>#\\[\\]\\n]',label),'label')
            report('DeepSeek 虚构测试标题（不发布） · '+label)
        else:
            report('模型拒绝模拟提案，未生成标题')
        report('DeepSeek 回传 '+tag+' · 已拒绝纯行情样例 · 未发布')
