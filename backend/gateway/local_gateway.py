"""
Local API Gateway (port 2002) for local development outside Docker.
Mirrors the backend API routes of backend/gateway/default.conf.template (Nginx):
  - /api/ingestion/{path}  -> http://127.0.0.1:2004/{path}
  - /api/analytics/{path}  -> http://127.0.0.1:2005/{path}
  - /api/clustering/{path} -> http://127.0.0.1:2006/{path}
  - /api/prediction/{path} -> http://127.0.0.1:2007/{path}
"""
from __future__ import annotations

import os
from pathlib import Path
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from starlette.exceptions import HTTPException
import httpx

UPSTREAMS = {
    "ingestion": os.getenv("INGESTION_UPSTREAM", "http://127.0.0.1:2004"),
    "analytics": os.getenv("ANALYTICS_UPSTREAM", "http://127.0.0.1:2005"),
    "clustering": os.getenv("CLUSTERING_UPSTREAM", "http://127.0.0.1:2006"),
    "prediction": os.getenv("PREDICTION_UPSTREAM", "http://127.0.0.1:2007"),
}

app = FastAPI(title="Flight Observatory API Gateway", version="1.0.0", docs_url=None)


def envelope(status, message, data=None):
    return JSONResponse(status_code=status, content={
        "code": status, "message": message, "data": data,
        "errors": None if status < 400 else [{"code": {
            404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED", 500: "INTERNAL_ERROR",
            502: "BAD_GATEWAY", 504: "GATEWAY_TIMEOUT",
        }.get(status, "REQUEST_FAILED"), "field": None, "message": message}],
    })


@app.exception_handler(HTTPException)
async def http_error(request, exc):
    response = envelope(exc.status_code, str(exc.detail))
    response.headers.update(exc.headers or {})
    return response


@app.exception_handler(Exception)
async def unexpected_error(request, exc):
    import logging
    logging.getLogger(__name__).error("Gateway failed", exc_info=(type(exc), exc, exc.__traceback__))
    return envelope(500, "An unexpected error occurred")


@app.get("/docs", include_in_schema=False)
@app.get("/docs/", include_in_schema=False)
async def api_docs():
    return FileResponse(Path(__file__).with_name("docs.html"), media_type="text/html")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)


@app.get("/health")
async def health():
    return envelope(200, "Request completed successfully", {"status": "ok", "service": "gateway", "upstreams": UPSTREAMS})


@app.get("/")
@app.get("/api")
async def root():
    return envelope(200, "Request completed successfully", {
        "service": "gateway",
        "docs_url": "/docs",
        "docs": [
            "/api/ingestion/docs",
            "/api/analytics/docs",
            "/api/clustering/docs",
            "/api/prediction/docs",
        ],
    })


@app.api_route("/api/{service}/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH"])
async def proxy_service(service: str, path: str, request: Request):
    upstream_base = UPSTREAMS.get(service)
    if not upstream_base:
        return envelope(404, "Route not found")

    query_string = request.url.query
    target_url = f"{upstream_base.rstrip('/')}/{path}"
    if query_string:
        target_url = f"{target_url}?{query_string}"

    body = await request.body()
    headers = {
        k: v
        for k, v in request.headers.items()
        if k.lower() not in ("host", "content-length", "connection")
    }

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await client.request(
                method=request.method,
                url=target_url,
                content=body,
                headers=headers,
            )
        if path == "openapi.json" and resp.status_code == 200:
            schema = resp.json()
            # Local services may use ROOT_PATH=''; requests must still go through this gateway.
            schema["servers"] = [{"url": f"/api/{service}"}]
            return JSONResponse(schema)
        return Response(
            content=resp.content,
            status_code=resp.status_code,
            media_type=resp.headers.get("content-type", "application/json"),
        )
    except httpx.TimeoutException:
        return envelope(504, "Upstream service timed out")
    except httpx.RequestError:
        return envelope(502, "Upstream service is unavailable")
