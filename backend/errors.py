"""统一的业务异常。"""

from __future__ import annotations


class PDFStudioError(Exception):
    """可直接返回给前端的中文业务错误。"""

    def __init__(
        self,
        message: str,
        *,
        code: str = "conversion_failed",
        status_code: int = 400,
        extra: dict | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status_code = status_code
        self.extra = extra or {}


class NotFoundError(PDFStudioError):
    def __init__(self, message: str = "未找到请求的资源", *, code: str = "not_found") -> None:
        super().__init__(message, code=code, status_code=404)
