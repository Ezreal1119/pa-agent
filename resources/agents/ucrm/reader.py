"""Read the authorized UCRM product assembly list or import a UTF-8 CSV."""
import contextlib
import csv
import fcntl
import http.cookiejar
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

FIELDS = ("ID", "SKU", "产品编码", "产品状态", "退回原因", "配置特点", "内部型号",
          "基础配置", "配置类型", "是否主推", "定制描述", "适配器", "料号",
          "包规", "配件", "产品等级", "更新时间")
# UCRM filters 适配器规格 by coded value, not by label, so a label sent as-is
# silently matches nothing. Translate the labels users actually say.
ADAPTER_MODELS = {
    "中规": "1", "欧规": "2", "英规": "30", "美规": "40", "-": "50",
    "灵活脚适配器": "60", "客供": "61", "韩规适配器（KC认证）": "70",
    "阿根廷规": "80", "12V 2A": "90", "印度规": "0A", "巴西规": "100", "日规": "110",
}
FILTERS = {"model": "innerType", "productCode": "innerCode", "materialNo": "materielNo",
           "since": "updateDateStart", "feature": "specialConfigName",
           "base": "baseConfigName", "adapter": "adapterModel"}


class ReadError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class AssemblyPage(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tables = []
        self.table = None
        self.row = None
        self.cell = None
        self.output_text = []

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self.table = []
        elif self.table is not None and tag == "tr":
            self.row = ["", []]
        elif self.row is not None and tag in ("th", "td"):
            self.cell = [tag, []]
        if self.row is not None:
            row_id = dict(attrs).get("ids")
            if row_id:
                self.row[0] = row_id

    def handle_data(self, data):
        self.output_text.append(data)
        if self.cell is not None:
            self.cell[1].append(data)

    def handle_endtag(self, tag):
        if tag in ("th", "td") and self.cell is not None:
            self.row[1].append((self.cell[0], " ".join(" ".join(self.cell[1]).split())))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.table.append(self.row)
            self.row = None
        elif tag == "table" and self.table is not None:
            self.tables.append(self.table)
            self.table = None

    def result(self):
        totals = {int(value.replace(",", "")) for value in
                  re.findall(r"共\s*([\d,]+)\s*条", " ".join(self.output_text))}
        if len(totals) != 1:
            raise ReadError("invalid-page")
        for table in self.tables:
            headers = next((cells for _, cells in table if cells and all(tag == "th" for tag, _ in cells)), [])
            names = [value for _, value in headers]
            if not set(FIELDS[1:]).issubset(names) or any(names.count(field) != 1 for field in FIELDS[1:]):
                continue
            result = []
            for row_id, cells in table:
                if not cells or cells[0][0] == "th" or len(cells) == 1 and not row_id:
                    continue
                if not row_id or len(cells) != len(headers):
                    raise ReadError("invalid-page")
                result.append({"ID": row_id, **{field: cells[names.index(field)][1] for field in FIELDS[1:]}})
            return totals.pop(), result
        raise ReadError("invalid-page")


class TablePage(HTMLParser):
    """Collect the header names and rows of the first well-formed table."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tables = []
        self.table = None
        self.row = None
        self.cell = None
        self.text = []

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self.table = []
        elif self.table is not None and tag == "tr":
            self.row = ["", []]
        elif self.row is not None and tag in ("th", "td"):
            self.cell = [tag, []]
        if self.row is not None:
            row_id = dict(attrs).get("ids")
            if row_id:
                self.row[0] = row_id

    def handle_data(self, data):
        self.text.append(data)
        if self.cell is not None:
            self.cell[1].append(data)

    def handle_endtag(self, tag):
        if tag in ("th", "td") and self.cell is not None:
            self.row[1].append((self.cell[0], " ".join(" ".join(self.cell[1]).split())))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.table.append(self.row)
            self.row = None
        elif tag == "table" and self.table is not None:
            self.tables.append(self.table)
            self.table = None

    def result(self):
        totals = {int(value.replace(",", "")) for value in
                  re.findall(r"共\s*([\d,]+)\s*条", " ".join(self.text))}
        if len(totals) != 1:
            raise ReadError("invalid-page")
        for table in self.tables:
            headers = next((cells for _, cells in table if cells and all(tag == "th" for tag, _ in cells)), [])
            names = [value for _, value in headers]
            if len([name for name in names if name]) < 5:
                continue
            rows = []
            for row_id, cells in table:
                if not cells or cells[0][0] == "th" or len(cells) != len(headers):
                    continue
                body = {names[index]: cells[index][1] for index in range(len(cells)) if names[index]}
                rows.append((row_id, body))
            return totals.pop(), rows
        raise ReadError("invalid-page")


class Client:
    def __init__(self, state):
        self.base = os.environ.get("UCRM_BASE_URL", "").rstrip("/")
        url = urllib.parse.urlsplit(self.base)
        if url.scheme not in ("https", "http") or not url.hostname or url.username or url.query or url.fragment:
            raise ReadError("unconfigured")
        if url.scheme == "http" and os.environ.get("UCRM_PRIVATE_HTTP") != "1":
            raise ReadError("unconfigured")
        self.state = Path(state)
        self.state.mkdir(mode=0o700, parents=True, exist_ok=True)

    def request(self, opener, route, data):
        body = urllib.parse.urlencode(data).encode()
        url = f"{self.base}/{route}"
        headers = {"Content-Type": "application/x-www-form-urlencoded", "X-Requested-With": "XMLHttpRequest",
                   "Accept-Language": "zh-CN", "Referer": self.base + "/login"}
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with opener.open(req, timeout=20) as response:
                text = response.read(8 * 1024 * 1024 + 1)
                if len(text) > 8 * 1024 * 1024:
                    raise ReadError("invalid-page")
                return response.status, "", text.decode("utf-8")
        except urllib.error.HTTPError as error:
            return error.code, error.headers.get("Location", ""), ""

    def probe(self, opener):
        """Verify the session with a lightweight authenticated endpoint.

        Shiro redirects to /login when a session is not authenticated; network
        errors are not treated as authentication failures so the following data
        request reports them instead.
        """
        url = f"{self.base}/utils/getDictList?type=1"
        request = urllib.request.Request(
            url, headers={"X-Requested-With": "XMLHttpRequest", "Accept-Language": "zh-CN"}, method="GET")
        try:
            with opener.open(request, timeout=20) as response:
                return response.status == 200 and b'"data"' in response.read(262144)
        except urllib.error.HTTPError as error:
            return not (300 <= error.code < 400)
        except (OSError, urllib.error.URLError):
            return True

    @contextlib.contextmanager
    def session_lock(self):
        with (self.state / "login.lock").open("a", encoding="utf-8") as lock:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            yield

    def session(self, rejected=None):
        with self.session_lock():
            jar = http.cookiejar.MozillaCookieJar(self.state / "session.cookies")
            try:
                jar.load(ignore_discard=True)
            except (FileNotFoundError, http.cookiejar.LoadError):
                pass
            opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect())
            identity = tuple((cookie.name, cookie.value) for cookie in jar if not cookie.is_expired())
            if identity and identity != rejected:
                return opener, identity
            user, password = os.environ.get("UCRM_USER"), os.environ.get("UCRM_PASS")
            if not user or not password:
                raise ReadError("auth-required")
            jar.clear()
            code, location, text = self.request(opener, "login", {
                "userid": user, "password": password, "tenantCode": os.environ.get("UCRM_TENANT") or "100", "isCust": "",
            })
            target = urllib.parse.urlsplit(urllib.parse.urljoin(self.base + "/", location))
            origin = urllib.parse.urlsplit(self.base)
            identity = tuple((cookie.name, cookie.value) for cookie in jar if not cookie.is_expired())
            # Two successful login shapes:
            #   1) A bound browser: 302 to /index.
            #   2) An unbound browser: 200 with the account binding page. The
            #      JSESSIONID is already authenticated and APIs work; binding
            #      only gates the UI, so this is not a login failure.
            bound = (code in (301, 302, 303, 307, 308)
                     and target.netloc == origin.netloc
                     and target.path.rstrip("/").endswith("/index"))
            binding = code == 200 and ("账号绑定" in text or "未绑定" in text)
            if (not bound and not binding) or not identity:
                raise ReadError("auth-required")
            # Trust whether data can actually be read, not where login redirected.
            if not self.probe(opener):
                raise ReadError("auth-required")
            staged = self.state / "session.tmp"
            jar.save(staged, ignore_discard=True)
            staged.chmod(0o600)
            staged.replace(jar.filename)
            return opener, identity

    def post_json(self, opener, route, payload):
        """POST a JSON body, the way the配件列表 page calls its own API."""
        request = urllib.request.Request(
            f"{self.base}/{route}", data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest",
                     "Accept": "application/json", "Referer": self.base + "/login"}, method="POST")
        try:
            with opener.open(request, timeout=60) as response:
                return response.status, response.read(32 * 1024 * 1024).decode("utf-8", "replace")
        except urllib.error.HTTPError as error:
            return error.code, ""

    def page(self, current, filters, number):
        data = {"pageNo": number, "pageSize": 50, "ids": "", "orderBy": "", **filters}
        for attempt in range(3):
            try:
                code, location, text = self.request(current[0], "base/produce/list", data)
                if code in (401, 403) or (300 <= code < 400 and "/login" in location):
                    current = self.session(rejected=current[1])
                    code, _, text = self.request(current[0], "base/produce/list", data)
                if code == 200:
                    html = AssemblyPage()
                    html.feed(text)
                    total, rows = html.result()
                    return current, total, rows
                if code < 500:
                    raise ReadError("auth-required" if code in (401, 403) or 300 <= code < 400 else "invalid-page")
            except (OSError, urllib.error.URLError):
                pass
            if attempt < 2:
                time.sleep(0.5 * (attempt + 1))
        raise ReadError("network")

    def parts(self, max_pages=50):
        """Read the 配件列表 dataset (JSON API, 100 rows per page)."""
        current = self.session()
        rows, seen, total = [], set(), None
        for number in range(1, max_pages + 1):
            route = f"base/part/listData/100/{number}"
            code, text = self.post_json(current[0], route, {})
            if 300 <= code < 400:
                current = self.session(rejected=current[1])
                code, text = self.post_json(current[0], route, {})
            if code != 200:
                raise ReadError("auth-required" if code in (401, 403) else "invalid-page")
            data = (json.loads(text).get("data") or {})
            items = data.get("list") or []
            if total is None:
                total = int(data.get("count") or 0)
            for item in items:
                row_id = str(item.get("id") or "")
                if not row_id or row_id in seen:
                    continue
                seen.add(row_id)
                rows.append({"id": row_id, "body": item})
            if not items or len(rows) >= total:
                break
            time.sleep(1.2)
        if total is None or len(rows) != total:
            raise ReadError("incomplete")
        return {"total": total, "rows": rows}

    def software(self, max_pages=50):
        """Read the 软件列表 dataset (server-rendered HTML, form pagination)."""
        current = self.session()
        rows, seen, total = [], set(), None
        for number in range(1, max_pages + 1):
            data = {"pageNo": number, "pageSize": 50, "ids": "", "orderBy": ""}
            code, _, text = self.request(current[0], "product/config/showSoftwareInfo", data)
            if 300 <= code < 400:
                current = self.session(rejected=current[1])
                code, _, text = self.request(current[0], "product/config/showSoftwareInfo", data)
            if code != 200:
                raise ReadError("invalid-page")
            page = TablePage()
            page.feed(text)
            count, items = page.result()
            if total is None:
                total = count
            for row_id, body in items:
                key = row_id or (body.get("产品编码", "") + "|" + body.get("料号", ""))
                if not key or key in seen:
                    continue
                seen.add(key)
                rows.append({"id": key, "body": body})
            if len(rows) >= total:
                break
            time.sleep(1.2)
        if total is None or len(rows) != total:
            raise ReadError("incomplete")
        return {"total": total, "rows": rows}

    def query(self, args, max_pages):
        filters = {FILTERS[key]: value for key, value in args.items() if key in FILTERS and value}
        adapter = filters.get("adapterModel")
        if isinstance(adapter, str):
            filters["adapterModel"] = ADAPTER_MODELS.get(adapter.strip(), adapter.strip())
        current = self.session()
        expected = None
        records = []
        seen = set()
        for number in range(1, max_pages + 1):
            current, total, rows = self.page(current, filters, number)
            if expected is None:
                expected = total
            if total != expected or any(row["ID"] in seen for row in rows):
                raise ReadError("incomplete")
            for row in rows:
                if row["ID"] in seen:
                    raise ReadError("incomplete")
                seen.add(row["ID"])
            records.extend(rows)
            if len(records) == total:
                return {"total": total, "complete": True, "rows": records}
            if not rows or len(records) > total:
                raise ReadError("incomplete")
            time.sleep(1.5)
        return {"total": expected, "complete": False, "rows": records}


def main():
    os.umask(0o077)
    if sys.argv[1] == "csv":
        with open(sys.argv[2], encoding="utf-8-sig", newline="") as file:
            reader = csv.DictReader(file)
            if not set(FIELDS).issubset(reader.fieldnames or []):
                raise ReadError("invalid-csv")
            return {"rows": list(reader)}
    if sys.argv[1] == "parts":
        return Client(sys.argv[2]).parts()
    if sys.argv[1] == "software":
        return Client(sys.argv[2]).software()
    if sys.argv[1] != "query":
        raise ReadError("invalid-command")
    request = json.load(sys.stdin)
    return Client(sys.argv[2]).query(request["criteria"], request["maxPages"])


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except ReadError as error:
        print(json.dumps({"error": str(error)}))
    except (ValueError, OSError, KeyError, IndexError, csv.Error):
        print(json.dumps({"error": "reader-error"}))
