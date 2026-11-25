"""Run with python -m unittest discover -s backend/gateway/tests -v. No live DB/provider calls."""
import importlib.util
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient

BACKEND = Path(__file__).resolve().parents[2]
SERVICES = ("ingestion", "analytics", "clustering", "prediction")
spec = importlib.util.spec_from_file_location("local_gateway", BACKEND / "gateway/local_gateway.py")
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)


class ApiDocsTest(unittest.TestCase):
    def test_service_schemas_document_every_operation_and_proxy_prefix(self):
        # Containers each own an 'app' package: isolate imports in separate processes.
        script = '''
import sys
sys.path.insert(0, sys.argv[1])
from fastapi.testclient import TestClient
from app.config import Settings
from app.main import create_app
prefix = '/api/' + sys.argv[2]
app = create_app(Settings(root_path=prefix, scheduler_enabled=False))
# No lifespan: requesting schemas must not connect to DB or run schedulers.
client = TestClient(app)
response = client.get('/openapi.json')
assert response.status_code == 200, response.text
schema = response.json()
assert {'url': prefix} in schema['servers'], schema.get('servers')
count = 0
ids = set()
for path, methods in schema['paths'].items():
    for method, operation in methods.items():
        if method not in {'get', 'post', 'delete', 'put', 'patch'}:
            continue
        assert operation.get('summary'), (path, method)
        assert len(operation.get('description', '')) >= 40, (path, method)
        assert operation['operationId'] not in ids
        ids.add(operation['operationId'])
        count += 1
assert count >= 5
assert client.get('/docs').status_code == 200
if sys.argv[2] == 'ingestion':
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from app.jobs import JobAlreadyRunning
    app.state.runner = SimpleNamespace(run_once=AsyncMock(side_effect=JobAlreadyRunning('busy')))
    assert client.post('/run').status_code == 409
print(sys.argv[2] + ': ' + str(count) + ' documented operations')
'''
        for service in SERVICES:
            with self.subTest(service=service):
                result = subprocess.run(
                    [sys.executable, "-c", script, str(BACKEND / service), service],
                    cwd=BACKEND.parent, capture_output=True, text=True, encoding="utf-8",
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                print(result.stdout.strip())

    def test_local_docs_and_try_it_out_use_gateway_paths(self):
        client = TestClient(gateway.app)
        for path in ("/docs", "/docs/"):
            page = client.get(path)
            self.assertEqual(page.status_code, 200)
            self.assertIn("text/html", page.headers["content-type"])
            self.assertIn("StandaloneLayout", page.text)
            self.assertIn("validatorUrl: null", page.text)
            for service in SERVICES:
                self.assertIn(f"/api/{service}/openapi.json", page.text)
        # ROOT_PATH can be empty on local services: normalize the schema server URL.
        upstream = AsyncMock()
        upstream.request.return_value = httpx.Response(200, json={
            "openapi": "3.1.0", "servers": [{"url": "/"}], "paths": {},
        })
        with patch.object(gateway.httpx, "AsyncClient") as factory:
            factory.return_value.__aenter__.return_value = upstream
            for service in SERVICES:
                response = client.get(f"/api/{service}/openapi.json")
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["servers"], [{"url": f"/api/{service}"}])
            # Execute keeps the method, query and body and returns upstream errors as-is.
            error = {"code": 409, "message": "Conflict", "data": None,
                     "errors": [{"code": "CONFLICT", "field": None, "message": "busy"}]}
            upstream.request.return_value = httpx.Response(409, json=error)
            response = client.post("/api/analytics/run?test=1", json={"date_from": "2026-01-01"})
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json(), error)
            arguments = upstream.request.call_args.kwargs
            self.assertEqual(arguments["method"], "POST")
            self.assertTrue(arguments["url"].endswith("/run?test=1"))
            self.assertIn(b"date_from", arguments["content"])
            for exception, status in ((httpx.ConnectError("unavailable"), 502),
                                      (httpx.ReadTimeout("timeout"), 504)):
                upstream.request.side_effect = exception
                response = client.get("/api/analytics/health")
                self.assertEqual(response.status_code, status)
                self.assertEqual(response.json()["code"], status)
                self.assertIsNone(response.json()["data"])
        self.assertEqual(client.get("/api/unknown/openapi.json").status_code, 404)


if __name__ == "__main__":
    unittest.main()
