"""Authorized catalog reads and local CSV import for the UCRM catalogs."""
import csv
import http.cookiejar
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from reader import NoRedirect, ReadError, TablePage

MODULES = {
    "parts": ("id", "innerType", "innerCode", "material", "name"),
    "software": ("ID", "产品型号", "产品编码", "料号", "软件名称"),
}
RESERVED_FILTERS = {"pageno", "pagesize", "orderby", "offset", "limit"}


class CatalogReader:
    """Use a fresh UCRM login and require the normal authorized landing page."""

    def __init__(self):
        self.base = os.environ.get("UCRM_BASE_URL", "").rstrip("/")
        self.origin = urllib.parse.urlsplit(self.base)
        if self.origin.scheme not in ("https", "http") or not self.origin.hostname or self.origin.username \
                or self.origin.query or self.origin.fragment:
            raise ReadError("unconfigured")
        if self.origin.scheme == "http" and os.environ.get("UCRM_PRIVATE_HTTP") != "1":
            raise ReadError("unconfigured")

    def request(self, opener, route, data, as_json=False):
        body = json.dumps(data).encode() if as_json else urllib.parse.urlencode(data).encode()
        headers = {"Content-Type": "application/json" if as_json else "application/x-www-form-urlencoded",
                   "X-Requested-With": "XMLHttpRequest", "Accept-Language": "zh-CN,zh;q=0.9",
                   "Referer": self.base + "/login"}
        request = urllib.request.Request(f"{self.base}/{route}", data=body, method="POST", headers=headers)
        response_limit = 8 * 1024 * 1024
        try:
            with opener.open(request, timeout=20) as response:
                text = response.read(response_limit + 1)
                if len(text) > response_limit:
                    raise ReadError("invalid-page")
                return response.status, "", text.decode("utf-8")
        except urllib.error.HTTPError as error:
            try:
                return error.code, error.headers.get("Location", ""), ""
            finally:
                error.close()
        except OSError:
            raise ReadError("network") from None

    def authorized(self):
        user, password = os.environ.get("UCRM_USER"), os.environ.get("UCRM_PASS")
        if not user or not password:
            raise ReadError("auth-required")
        jar = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect())
        code, location, text = self.request(opener, "login", {
            "userid": user, "password": password, "tenantCode": os.environ.get("UCRM_TENANT") or "100", "isCust": "",
        })
        origin = self.origin
        target = urllib.parse.urlsplit(urllib.parse.urljoin(self.base + "/", location))
        landing = target.path.split(";", 1)[0].rstrip("/")
        bound = (code in (301, 302, 303, 307, 308)
                 and (target.scheme, target.netloc) == (origin.scheme, origin.netloc)
                 and landing == origin.path.rstrip("/") + "/index")
        # An unbound browser answers with HTTP 200 and the account binding page.
        # The JSESSIONID is already authenticated at that point and the APIs work;
        # binding only gates the UI, so this must not be treated as a login failure.
        binding = code == 200 and ("账号绑定" in text or "未绑定" in text)
        if (not bound and not binding) \
                or not any(cookie.name in ("JSESSIONID", "SESSION") and not cookie.is_expired() for cookie in jar):
            raise ReadError("auth-required")
        if not self.probe(opener):
            raise ReadError("auth-required")
        return opener

    def probe(self, opener):
        """Confirm the session with a lightweight authenticated endpoint."""
        request = urllib.request.Request(
            f"{self.base}/utils/getDictList?type=1",
            headers={"X-Requested-With": "XMLHttpRequest", "Accept-Language": "zh-CN"}, method="GET")
        try:
            with opener.open(request, timeout=20) as response:
                return response.status == 200 and b'"data"' in response.read(262144)
        except urllib.error.HTTPError as error:
            return not (300 <= error.code < 400)
        except OSError:
            return True

    def load_page(self, opener, module, number, filters):
        if module == "parts":
            code, _, text = self.request(opener, f"base/part/listData/100/{number}", filters, as_json=True)
            self.check_status(code)
            response = json.loads(text)
            data = response.get("data") if isinstance(response, dict) else None
            if not isinstance(data, dict) or not isinstance(data.get("list"), list):
                raise ReadError("invalid-page")
            count = data.get("count")
            if not re.fullmatch(r"\d+", str(count)):
                raise ReadError("invalid-page")
            rows = data["list"]
            if any(not isinstance(row, dict) for row in rows):
                raise ReadError("invalid-page")
            return int(count), [{"id": str(row.get("id") or ""), "body": row} for row in rows]
        code, _, text = self.request(opener, "product/config/showSoftwareInfo", {
            "pageNo": number, "pageSize": 50, "ids": "", "orderBy": "", **filters,
        })
        self.check_status(code)
        page = TablePage()
        page.feed(text)
        count, rows = page.result()
        required = set(MODULES["software"][1:])
        if not any(required.issubset({value for tag,value in cells if tag=="th"})
                   for table in page.tables for _, cells in table):
            raise ReadError("invalid-page")
        if any(not required.issubset(body) for _, body in rows):
            raise ReadError("invalid-page")
        return count, [{"id": row_id, "body": body} for row_id, body in rows]

    @staticmethod
    def check_status(code):
        if code != 200:
            raise ReadError("auth-required" if code in (401, 403) or 300 <= code < 400 else "invalid-page")

    def snapshot(self, module, exact=None):
        opener = self.authorized()
        filters = {}
        if exact:
            key, value = exact["field"], exact["value"]
            if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,48}", key) or key.lower() in RESERVED_FILTERS \
                    or not isinstance(value, str) or not value.strip() or len(value) > 300:
                raise ReadError("invalid-lookup")
            filters[key] = value
        total = None
        rows = []
        seen_ids = set()
        for number in range(1, (1 if exact else 50) + 1):
            count, items = self.load_page(opener, module, number, filters)
            total = count if total is None else total
            if count != total or len(rows) + len(items) > total:
                raise ReadError("incomplete")
            for item in items:
                if item["id"]:
                    if item["id"] in seen_ids:
                        raise ReadError("incomplete")
                    seen_ids.add(item["id"])
            rows.extend(items)
            if len(rows) == total or exact:
                return {"total": total, "complete": len(rows) == total, "rows": rows}
            if not items:
                raise ReadError("incomplete")
            time.sleep(1.2)
        raise ReadError("incomplete")


def main():
    os.umask(0o077)
    mode, module = sys.argv[1:3]
    if module not in MODULES:
        raise ReadError("invalid-command")
    if mode == "csv":
        with open(sys.argv[3], encoding="utf-8-sig", newline="") as source:
            reader = csv.DictReader(source)
            if not set(MODULES[module]).issubset(reader.fieldnames or []):
                raise ReadError("invalid-csv")
            return {"rows": [{"id": row[MODULES[module][0]], "body": row} for row in reader]}
    if mode not in {"snapshot", "lookup"}:
        raise ReadError("invalid-command")
    return CatalogReader().snapshot(module, json.load(sys.stdin) if mode == "lookup" else None)


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except ReadError as error:
        print(json.dumps({"error": str(error)}))
    except (OSError, ValueError, KeyError, IndexError, TypeError, csv.Error):
        print(json.dumps({"error": "reader-error"}))
