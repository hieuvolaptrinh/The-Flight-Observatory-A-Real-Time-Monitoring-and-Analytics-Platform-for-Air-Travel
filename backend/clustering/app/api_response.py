"""HTTP contract. Kept identical in each independently built service's app package."""
from http import HTTPStatus
import json
import logging

from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from starlette.exceptions import HTTPException

logger = logging.getLogger(__name__)
SUCCESS_MESSAGE = "Request completed successfully"
ERROR_CODES = {422: "VALIDATION_ERROR", 500: "INTERNAL_ERROR"}


def failure(status, message=None, errors=None, headers=None):
    title = HTTPStatus(status).phrase if status in HTTPStatus._value2member_map_ else "Request failed"
    message = message or ("An unexpected error occurred" if status == 500 else title)
    code = ERROR_CODES.get(status, title.upper().replace(" ", "_"))
    return JSONResponse(status_code=status, headers=headers, content={
        "code": status, "message": message, "data": None,
        "errors": errors or [{"code": code, "field": None, "message": message}],
    })


class EnvelopeRoute(APIRoute):
    def get_route_handler(self):
        original = super().get_route_handler()

        async def handler(request):
            try:
                response = await original(request)
            except HTTPException:
                raise
            except RequestValidationError:
                raise
            except Exception:
                logger.exception("Unhandled API error: %s %s", request.method, request.url.path)
                return failure(500)
            if request.method == "HEAD" or response.status_code in (204, 304):
                return response
            if response.headers.get("content-type", "").split(";")[0] == "application/json":
                payload = json.loads(response.body)
                if response.status_code >= 400:
                    return failure(response.status_code)
                response.body = JSONResponse({
                    "code": response.status_code, "message": SUCCESS_MESSAGE,
                    "data": payload, "errors": None,
                }).body
                response.headers["content-length"] = str(len(response.body))
            return response
        return handler


def configure_api(app):
    """Call before registering API routes. Swagger/HTML routes remain untouched."""
    app.router.route_class = EnvelopeRoute

    @app.exception_handler(HTTPException)
    async def http_error(request, exc):
        # Server failures and object-valued details must never expose internal Job/exception data.
        message = exc.detail if exc.status_code < 500 and isinstance(exc.detail, str) else None
        return failure(exc.status_code, message, headers=exc.headers)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, exc):
        errors = [{"code": "INVALID_VALUE", "field": ".".join(map(str, item["loc"])),
                   "message": item["msg"]} for item in exc.errors()]
        return failure(422, "Validation failed", errors)

    @app.exception_handler(Exception)
    async def unexpected_error(request, exc):
        logger.error("Unhandled API error", exc_info=(type(exc), exc, exc.__traceback__))
        return failure(500)

    original_openapi = app.openapi
    documented = False

    def openapi():
        nonlocal documented
        schema = original_openapi()
        if documented:
            return schema
        error_item = {"type": "object", "required": ["code", "field", "message"], "properties": {
            "code": {"type": "string"}, "field": {"anyOf": [{"type": "string"}, {"type": "null"}]},
            "message": {"type": "string"},
        }}
        schemas = schema.setdefault("components", {}).setdefault("schemas", {})
        schemas["ApiErrorItem"] = error_item
        for path in schema["paths"].values():
            for method, operation in path.items():
                if method not in {"get", "post", "put", "patch", "delete", "head", "options"}:
                    continue
                responses = operation["responses"]
                for status in (404, 405, 409, 422, 500, 501, 502, 503, 504):
                    responses.setdefault(str(status), {"description": HTTPStatus(status).phrase,
                                                      "content": {"application/json": {"schema": {}}}})
                for status, response in responses.items():
                    media = response.get("content", {}).get("application/json")
                    if media is None or status in {"204", "304"}:
                        continue
                    is_error = status.isdigit() and int(status) >= 400
                    payload = {"type": "null"} if is_error else media.get("schema", {})
                    media["schema"] = {"type": "object", "required": ["code", "message", "data", "errors"],
                        "properties": {
                            "code": {"type": "integer", **({"const": int(status)} if status.isdigit() else {})},
                            "message": {"type": "string"}, "data": payload,
                            "errors": {"type": "array", "items": {"$ref": "#/components/schemas/ApiErrorItem"}}
                                      if is_error else {"type": "null"},
                        }}
        documented = True
        return schema

    app.openapi = openapi
