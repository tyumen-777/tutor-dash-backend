#!/usr/bin/env python3
"""
Собирает дашборд Grafana «EduDash — бэкенд» и встраивает его в
docker-compose.yml (Dokploy Raw-compose не умеет монтировать файлы из репо).

    python3 monitoring/build_dashboard.py

Пишет dashboards/edudash-backend.json и заменяет блок между маркерами
DASHBOARD BEGIN / DASHBOARD END в docker-compose.yml.
"""

import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
DS = {"type": "prometheus", "uid": "prometheus"}
RI = "$__rate_interval"

_next_id = 0
_y = 0


def _id():
    global _next_id
    _next_id += 1
    return _next_id


def target(expr, legend="", instant=False, ref="A"):
    t = {
        "datasource": DS,
        "expr": expr,
        "legendFormat": legend or "__auto",
        "refId": ref,
        "range": not instant,
        "instant": instant,
    }
    if instant:
        t["format"] = "table"
    return t


def thresholds(*steps):
    """steps: (value | None, color)"""
    return {
        "mode": "absolute",
        "steps": [{"color": c, "value": v} for v, c in steps],
    }


def stat(title, expr, unit, w, h=4, steps=None, mappings=None, legend="",
         description="", decimals=None, color_mode="background",
         text_mode=None):
    defaults = {
        "unit": unit,
        "thresholds": thresholds(*(steps or [(None, "green")])),
        "color": {"mode": "thresholds"},
        "mappings": mappings or [],
    }
    if decimals is not None:
        defaults["decimals"] = decimals
    return {
        "type": "stat",
        "title": title,
        "description": description,
        "datasource": DS,
        "_w": w,
        "_h": h,
        "targets": [target(expr, legend)],
        "fieldConfig": {"defaults": defaults, "overrides": []},
        "options": {
            "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
            "colorMode": color_mode,
            "graphMode": "area",
            "textMode": text_mode or ("value_and_name" if legend else "value"),
            "justifyMode": "auto",
            "orientation": "auto",
        },
    }


def ts(title, targets, unit, w, h=8, description="", stack=False, bars=False,
       steps=None, min0=True):
    custom = {
        "drawStyle": "bars" if bars else "line",
        "lineWidth": 1,
        "fillOpacity": 60 if bars else 10,
        "showPoints": "never",
        "spanNulls": False,
        "stacking": {"mode": "normal" if stack else "none", "group": "A"},
        "thresholdsStyle": {"mode": "line" if steps else "off"},
    }
    defaults = {
        "unit": unit,
        "custom": custom,
        "color": {"mode": "palette-classic"},
        "thresholds": thresholds(*(steps or [(None, "green")])),
    }
    if min0:
        defaults["min"] = 0
    return {
        "type": "timeseries",
        "title": title,
        "description": description,
        "datasource": DS,
        "_w": w,
        "_h": h,
        "targets": targets,
        "fieldConfig": {"defaults": defaults, "overrides": []},
        "options": {
            "legend": {"displayMode": "table", "placement": "right",
                       "calcs": ["lastNotNull", "max"], "showLegend": True},
            "tooltip": {"mode": "multi", "sort": "desc"},
        },
    }


def table(title, expr, w, h=8, description="", columns=None, unit="short",
          decimals=None):
    return {
        "type": "table",
        "title": title,
        "description": description,
        "datasource": DS,
        "_w": w,
        "_h": h,
        "targets": [target(expr, instant=True)],
        "fieldConfig": {"defaults": {"unit": unit, **({"decimals": decimals} if decimals is not None else {})},
                        "overrides": []},
        "options": {"showHeader": True,
                    "sortBy": [{"displayName": "Value", "desc": True}]},
        "transformations": [
            {"id": "organize", "options": {
                "excludeByName": {"Time": True},
                "renameByName": columns or {},
            }},
        ],
    }


def row(title):
    return {"type": "row", "title": title, "collapsed": False, "panels": [],
            "_w": 24, "_h": 1}


def layout(items):
    """Раскладывает панели слева направо, переносом по ширине 24."""
    panels, x, y, row_h = [], 0, 0, 0
    for p in items:
        w, h = p.pop("_w"), p.pop("_h")
        if p["type"] == "row" or x + w > 24:
            y += row_h
            x, row_h = 0, 0
        p["id"] = _id()
        p["gridPos"] = {"x": x, "y": y, "w": w, "h": h}
        panels.append(p)
        x += w
        row_h = max(row_h, h)
        if p["type"] == "row":
            y += h
            x, row_h = 0, 0
    return panels


ON_OFF = [{"type": "value", "options": {
    "0": {"text": "Выкл", "color": "red", "index": 0},
    "1": {"text": "Вкл", "color": "green", "index": 1},
}}]

HTTP = "http_requests_total"
LAT = "http_request_duration_seconds_bucket"

items = [
    row("API"),
    stat("Запросов в секунду", f"sum(rate({HTTP}[{RI}]))", "reqps", 4,
         description="Все HTTP-запросы к API, включая отклонённые guard'ами."),
    stat("Доля 5xx",
         f'(sum(rate({HTTP}{{status_code=~"5.."}}[{RI}])) or vector(0))'
         f" / sum(rate({HTTP}[{RI}]))",
         "percentunit", 4, decimals=2,
         steps=[(None, "green"), (0.01, "orange"), (0.02, "red")],
         description="Ошибки сервера среди всех запросов. Алерт-порог — 2%."),
    stat("p95 времени ответа",
         f"histogram_quantile(0.95, sum by (le) (rate({LAT}[{RI}])))",
         "s", 4, steps=[(None, "green"), (0.5, "orange"), (1, "red")]),
    stat("p99 времени ответа",
         f"histogram_quantile(0.99, sum by (le) (rate({LAT}[{RI}])))",
         "s", 4, steps=[(None, "green"), (1, "orange"), (2.5, "red")]),
    stat("429 за час (троттлинг)",
         f'sum(increase({HTTP}{{status_code="429"}}[1h])) or vector(0)',
         "short", 4, decimals=0,
         steps=[(None, "green"), (10, "orange"), (100, "red")]),
    stat("401 за час",
         f'sum(increase({HTTP}{{status_code="401"}}[1h])) or vector(0)',
         "short", 4, decimals=0,
         steps=[(None, "green"), (200, "orange"), (1000, "red")],
         description="Всплеск — возможный перебор паролей или истёкшие сессии."),

    ts("Запросы по коду ответа",
       [target(f"sum by (status_code) (rate({HTTP}[{RI}]))", "{{status_code}}")],
       "reqps", 12, stack=True),
    ts("Время ответа: p50 / p95 / p99",
       [target(f"histogram_quantile(0.5, sum by (le) (rate({LAT}[{RI}])))", "p50", ref="A"),
        target(f"histogram_quantile(0.95, sum by (le) (rate({LAT}[{RI}])))", "p95", ref="B"),
        target(f"histogram_quantile(0.99, sum by (le) (rate({LAT}[{RI}])))", "p99", ref="C")],
       "s", 12),

    ts("p95 по маршрутам (топ-10 медленных)",
       [target(f"topk(10, histogram_quantile(0.95, sum by (le, method, route) "
               f"(rate({LAT}[{RI}]))))", "{{method}} {{route}}")],
       "s", 12, h=9),
    ts("Ошибки 4xx/5xx по маршрутам",
       [target(f'sum by (method, route, status_code) (rate({HTTP}{{status_code=~"[45].."}}[{RI}])) > 0',
               "{{status_code}} {{method}} {{route}}")],
       "reqps", 12, h=9),

    table("Маршруты за выбранный период",
          f"sort_desc(round(sum by (method, route) (increase({HTTP}[$__range]))) > 0)",
          12, h=10, decimals=0, columns={"method": "Метод", "route": "Маршрут", "Value": "Запросов"}),
    table("Медленные маршруты за период (p95, с)",
          f"sort_desc(histogram_quantile(0.95, sum by (le, method, route) "
          f"(increase({LAT}[$__range]))) > 0)",
          12, h=10, unit="s",
          columns={"method": "Метод", "route": "Маршрут", "Value": "p95"}),

    row("Очереди: Telegram и почта"),
    stat("Отправка включена", "outbox_sender_enabled", "short", 6,
         mappings=ON_OFF, legend="{{queue}}",
         steps=[(None, "red"), (1, "green")],
         description="0 — нет токена бота или ключа Postbox: сообщения копятся в очереди."),
    stat("Ждут отправки", "outbox_pending_messages", "short", 6,
         legend="{{queue}}", decimals=0,
         steps=[(None, "green"), (20, "orange"), (100, "red")]),
    stat("Самое старое ждёт", "outbox_oldest_pending_age_seconds", "s", 6,
         legend="{{queue}}",
         steps=[(None, "green"), (300, "orange"), (900, "red")],
         description="Больше 15 минут — письма или сообщения застряли."),
    stat("Воркер: с последнего прохода",
         "time() - outbox_worker_last_success_timestamp_seconds", "s", 6,
         legend="{{queue}}",
         steps=[(None, "green"), (30, "orange"), (60, "red")],
         description="Воркер проходит очередь каждые 5 секунд. Пусто — отправка выключена."),

    ts("Отправки по результату",
       [target(f"sum by (queue, result) (increase(outbox_send_total[{RI}]))",
               "{{queue}} · {{result}}")],
       "short", 12, bars=True, stack=True,
       description="sent — отправлено, retry — будет повтор, failed — сдались, canceled — письмо больше не нужно."),
    ts("Размер очереди и возраст",
       [target("outbox_pending_messages", "{{queue}} · ждут", ref="A")],
       "short", 6),
    ts("Возраст самого старого",
       [target("outbox_oldest_pending_age_seconds", "{{queue}}")],
       "s", 6, steps=[(None, "green"), (900, "red")]),

    ts("Отправки по типу сообщения",
       [target(f'sum by (queue, type) (increase(outbox_send_total{{result="sent"}}[{RI}]))',
               "{{queue}} · {{type}}")],
       "short", 12, bars=True, stack=True),
    ts("Ошибки проходов воркера",
       [target(f"sum by (queue) (increase(outbox_worker_errors_total[{RI}]))", "{{queue}}")],
       "short", 12, bars=True,
       description="Проход целиком упал: например, база недоступна."),

    row("Внешние API: Telegram (через tg-proxy) и Postbox"),
    stat("Telegram: доля ошибок за час",
         '(sum(increase(external_api_requests_total{service="telegram",result!="ok"}[1h])) or vector(0))'
         ' / sum(increase(external_api_requests_total{service="telegram"}[1h]))',
         "percentunit", 6, decimals=1,
         steps=[(None, "green"), (0.05, "orange"), (0.2, "red")]),
    stat("Postbox: доля ошибок за час",
         '(sum(increase(external_api_requests_total{service="postbox",result!="ok"}[1h])) or vector(0))'
         ' / sum(increase(external_api_requests_total{service="postbox"}[1h]))',
         "percentunit", 6, decimals=1,
         steps=[(None, "green"), (0.05, "orange"), (0.2, "red")],
         description="Пусто — за час писем не было."),
    stat("Telegram: p95 запроса",
         'histogram_quantile(0.95, sum by (le) (rate(external_api_request_duration_seconds_bucket{service="telegram"}[1h])))',
         "s", 6, steps=[(None, "green"), (2, "orange"), (5, "red")]),
    stat("Postbox: p95 запроса",
         'histogram_quantile(0.95, sum by (le) (rate(external_api_request_duration_seconds_bucket{service="postbox"}[1h])))',
         "s", 6, steps=[(None, "green"), (2, "orange"), (5, "red")]),

    ts("Запросы к внешним API по результату",
       [target(f"sum by (service, method, result) (increase(external_api_requests_total[{RI}]))",
               "{{service}} {{method}} · {{result}}")],
       "short", 12, bars=True, stack=True,
       description="timeout/network — нет связи (tg-proxy, Postbox); http_XXX — ответил прокси, а не Telegram; "
                   "403 у Postbox — ключ; 429 — лимиты."),
    ts("Только ошибки",
       [target(f'sum by (service, method, result) (increase(external_api_requests_total{{result!="ok"}}[{RI}])) > 0',
               "{{service}} {{method}} · {{result}}")],
       "short", 12, bars=True),

    row("Node.js процесс"),
    stat("Аптайм", 'time() - process_start_time_seconds{job="backend"}', "s", 4,
         steps=[(None, "orange"), (600, "green")],
         description="Маленькое значение — недавний рестарт или деплой."),
    stat("Задержка event loop p99", 'nodejs_eventloop_lag_p99_seconds{job="backend"}', "s", 4,
         steps=[(None, "green"), (0.1, "orange"), (0.5, "red")]),
    stat("Память (RSS)", 'process_resident_memory_bytes{job="backend"}', "bytes", 4,
         steps=[(None, "green"), (512 * 1024 * 1024, "orange"), (1024 * 1024 * 1024, "red")]),
    stat("CPU", f'rate(process_cpu_seconds_total{{job="backend"}}[{RI}])', "percentunit", 4,
         steps=[(None, "green"), (0.7, "orange"), (0.9, "red")],
         description="Доля одного ядра."),
    stat("Активные handles", 'nodejs_active_handles_total{job="backend"}', "short", 4, decimals=0),
    stat("Версия Node.js", "nodejs_version_info", "short", 4,
         legend="{{version}}", color_mode="none", text_mode="name"),

    ts("Память",
       [target('process_resident_memory_bytes{job="backend"}', "RSS", ref="A"),
        target("nodejs_heap_size_used_bytes", "heap used", ref="B"),
        target("nodejs_heap_size_total_bytes", "heap total", ref="C"),
        target("nodejs_external_memory_bytes", "external", ref="D")],
       "bytes", 8),
    ts("Event loop",
       [target("nodejs_eventloop_lag_p50_seconds", "p50", ref="A"),
        target("nodejs_eventloop_lag_p99_seconds", "p99", ref="B"),
        target("nodejs_eventloop_lag_max_seconds", "max", ref="C")],
       "s", 8),
    ts("CPU и сборка мусора",
       [target(f'rate(process_cpu_seconds_total{{job="backend"}}[{RI}])', "CPU", ref="A"),
        target(f"sum by (kind) (rate(nodejs_gc_duration_seconds_sum[{RI}]))", "GC {{kind}}", ref="B")],
       "percentunit", 8),
]

dashboard = {
    "uid": "edudash-backend",
    "title": "EduDash — бэкенд",
    "description": "API, очереди Telegram/почты, внешние API, процесс Node.js. "
                   "Генерируется monitoring/build_dashboard.py — правки в UI не сохраняются.",
    "tags": ["edudash"],
    "timezone": "browser",
    "editable": False,
    "graphTooltip": 1,
    "refresh": "30s",
    "time": {"from": "now-6h", "to": "now"},
    "schemaVersion": 39,
    "version": 1,
    "templating": {"list": []},
    "annotations": {"list": []},
    "panels": layout(items),
}

dashboard_json = json.dumps(dashboard, ensure_ascii=False, indent=2)
(HERE / "dashboards").mkdir(exist_ok=True)
(HERE / "dashboards" / "edudash-backend.json").write_text(dashboard_json + "\n")

# В compose — одной строкой, чтобы файл оставался читаемым.
# «$» compose интерполирует — экранируем как «$$»
compact = json.dumps(dashboard, ensure_ascii=False, separators=(",", ":"))
embedded = "      " + compact.replace("$", "$$")
compose_path = HERE / "docker-compose.yml"
compose = compose_path.read_text()
pattern = re.compile(
    r"(  # DASHBOARD BEGIN.*?\n  dashboard_backend:\n    content: \|\n).*?(\n  # DASHBOARD END)",
    re.S,
)
if not pattern.search(compose):
    raise SystemExit("DASHBOARD BEGIN/END markers not found in docker-compose.yml")
compose = pattern.sub(lambda m: m.group(1) + embedded + m.group(2), compose)
compose_path.write_text(compose)
print(f"panels: {len(dashboard['panels'])}, json: {len(dashboard_json)} bytes")
