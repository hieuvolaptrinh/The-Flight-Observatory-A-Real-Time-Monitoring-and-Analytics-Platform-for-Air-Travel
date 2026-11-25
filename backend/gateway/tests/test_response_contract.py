"""HTTP boundary tests with no service lifespan, database or provider requests."""
from pathlib import Path
import subprocess
import sys
import unittest

BACKEND = Path(__file__).resolve().parents[2]


class ResponseContractTest(unittest.TestCase):
    def test_four_service_contracts(self):
        script = '''
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock
sys.path.insert(0, sys.argv[1])
from fastapi import HTTPException, Response
from fastapi.testclient import TestClient
from app.main import create_app
from app.config import Settings
app = create_app(Settings(scheduler_enabled=False))
app.state.runner = SimpleNamespace(latest=None, run_once=AsyncMock(side_effect=RuntimeError('secret-db-password')))
@app.get('/_contract')
async def value(): return {'ready':False,'items':[],'optional':None}
@app.get('/_list')
async def values(): return [1,2]
@app.get('/_validation')
async def validate(limit:int): return limit
@app.get('/_error')
async def crash(): raise RuntimeError('secret-db-password')
@app.get('/_conflict')
async def conflict(): raise HTTPException(409,'A job is already running.',headers={'Retry-After':'3'})
@app.get('/_empty',status_code=204)
async def empty(): return Response(status_code=204)
@app.head('/_head')
async def head(): return Response(headers={'X-Test':'yes'})
client=TestClient(app,raise_server_exceptions=False)
def check(path,status,method='GET'):
 r=client.request(method,path)
 assert r.status_code==status,(path,r.status_code,r.text)
 b=r.json()
 assert set(b)=={'code','message','data','errors'},b
 assert b['code']==status
 assert int(r.headers['content-length'])==len(r.content)
 assert 'secret-db-password' not in r.text
 if status>=400:
  assert b['data'] is None and isinstance(b['errors'],list) and b['errors']
  for e in b['errors']: assert set(e)=={'code','field','message'}
 else: assert b['errors'] is None
 return b
assert check('/_contract',200)['data']=={'ready':False,'items':[],'optional':None}
assert check('/_list',200)['data']==[1,2]
assert check('/jobs/latest',200)['data'] is None
assert check('/_validation?limit=bad',422)['errors'][0]['field']=='query.limit'
check('/missing',404)
check('/_contract',405,'POST')
check('/_error',500)
check('/run',500,'POST')
check('/_conflict',409)
assert client.get('/_conflict').headers['retry-after']=='3'
assert client.get('/_empty').content==b''
assert client.head('/_head').content==b''
assert client.get('/docs').headers['content-type'].startswith('text/html')
schema=client.get('/openapi.json').json()
assert 'openapi' in schema and 'data' not in schema
assert client.get('/openapi.json').json()==schema
assert schema['paths']['/results']['get']['responses']['200']['content']['application/json']['schema']['properties']['data']['$ref'].endswith('/Results')
for status in ['422','500']:
 assert schema['paths']['/_validation']['get']['responses'][status]['content']['application/json']['schema']['properties']['data']=={'type':'null'}
print(sys.argv[2]+': response contract passed')
'''
        for service in ("ingestion", "analytics", "clustering", "prediction"):
            with self.subTest(service=service):
                result = subprocess.run([sys.executable, "-c", script, str(BACKEND / service), service],
                                        capture_output=True, text=True, encoding="utf-8", timeout=45)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                print(result.stdout.strip())

    def test_service_helpers_stay_identical(self):
        helpers = [(BACKEND / service / "app/api_response.py").read_text(encoding="utf-8")
                   for service in ("ingestion", "analytics", "clustering", "prediction")]
        self.assertTrue(all(helper == helpers[0] for helper in helpers))
