"""Daily market overlays. No model calls or access to API credentials."""
import urllib.parse
import csv, html, json, math, os, re, urllib.request
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

NY=ZoneInfo('America/New_York')
TODAY=datetime.now(NY).date()
OUT=Path(__file__).resolve().parents[1]/'markets.json'
HYG='https://www.ishares.com/us/products/239565/ishares-iboxx-high-yield-corporate-bond-etf'
SOURCES={'ixic':'https://finance.yahoo.com/quote/%5EIXIC/history/',
         'oil':'https://fred.stlouisfed.org/series/DCOILWTICO',
         'copper':'https://finance.yahoo.com/quote/HG%3DF/history/',
         'bei5':'https://fred.stlouisfed.org/series/T5YIE','hy':HYG}

def get(u):
    req=urllib.request.Request(u,headers={'User-Agent':'Mozilla/5.0 (compatible; BTCWatch/1.0; +https://github.com/z-drandom/BTC-watch-Google)','Accept-Language':'en-US,en;q=0.9'})
    with urllib.request.urlopen(req,timeout=18) as r:
        if not r.url.startswith('https://'): raise ValueError('redirect')
        return r.read(8000000).decode('utf-8-sig','replace')

def fred(code):
    for url in ['https://fred.stlouisfed.org/graph/fredgraph.csv?id='+code,'https://fred.stlouisfed.org/data/'+code+'.txt','https://fred.stlouisfed.org/data/'+code]:
        try:
            s=html.unescape(re.sub('<[^>]*>',' ',get(url)))
            data=re.findall(r'(\d{4}-\d\d-\d\d)[,\s]+(-?\d+(?:\.\d+)?)(?=\s|$)',s)
            if len(data)>10:return data
        except Exception as e: print(code,type(e).__name__)
    raise ValueError(code)

def yahoo_daily(symbol):
    code=urllib.parse.quote(symbol,safe='')
    for host in ('query1','query2'):
        try:
            data=json.loads(get('https://'+host+'.finance.yahoo.com/v8/finance/chart/'+code+'?interval=1d&range=10y'))['chart']['result'][0]
            if data['meta']['symbol']!=symbol or data['meta']['currency']!='USD':continue
            rows=[(datetime.fromtimestamp(t,NY).date().isoformat(),round(v,4)) for t,v in zip(data['timestamp'],data['indicators']['quote'][0]['close']) if v and t<datetime.now(NY).timestamp()]
            if rows:return rows
        except Exception as e: print(host,type(e).__name__)
    raise ValueError(symbol)

def parse_hyg(raw):
    txt=' '.join(html.unescape(re.sub('<[^>]+>',' ',raw)).split())
    match=re.search(r'Option[- ]Adjusted Spread.{0,110}?([\d,.]+)\s*bps\s*as of\s*([A-Za-z]{3} \d{1,2}, \d{4})',txt,re.I)
    if not match:raise ValueError('OAS')
    return [(datetime.strptime(match[2],'%b %d, %Y').date().isoformat(),float(match[1].replace(',','')))]

def hyg():
    for url in (HYG,HYG+'-fund','https://www.blackrock.com/us/individual/products/239565/ishares-iboxx-high-yield-corporate-bond-etf'):
        try:return parse_hyg(get(url))
        except Exception as e:print('HYG',type(e).__name__)
    raise ValueError('HYG')

def merge(series,key,rows):
    low,high={'ixic':(0,1000000),'bei5':(-25,50),'oil':(-200,1000),'hy':(-200,10000),'copper':(0,100)}[key]
    fresh={}
    for d,v in rows:
        if not '2017-01-01'<=d<TODAY.isoformat():
            if not (key=='ixic' and d==TODAY.isoformat() and datetime.now(NY).hour>=17):continue
        date.fromisoformat(d)
        if low<float(v)<high:fresh[d]=float(v)
    if not fresh:raise ValueError('no observation')
    series[key]=sorted({**dict(series.get(key,[])),**fresh}.items())

def main():
    data=json.loads(OUT.read_text())['series'] if OUT.exists() else {}
    # Dated observations from iShares HYG product factsheets (US and NL).
    if not data.get('hy'):
        data['hy']=[['2026-12-17',318.20],['2026-12-24',293.15]]
    for key,read in [('oil',lambda:fred('DCOILWTICO')),('bei5',lambda:fred('T5YIE')),('copper',lambda:yahoo_daily('HG=F')),('ixic',lambda:yahoo_daily('^IXIC')),('hy',hyg)]:
        try:
            merge(data,key,read())
        except Exception as e:
            print('::warning::Retained previous observations',key,type(e).__name__)
        rows=data.get(key,[])
        print('Overlay',key,len(rows),rows[-1:] or 'missing')
    if any(data.values()):
        OUT.write_text(json.dumps(dict(series=data,sources=SOURCES),allow_nan=False,separators=(',',':'))+'\n')
    if not all(data.get(k) for k in SOURCES):raise RuntimeError('Incomplete overlay coverage')

if __name__=='__main__':main()
