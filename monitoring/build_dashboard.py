#!/usr/bin/env python3
"""
Собирает дашборд Grafana «EduDash — бэкенд» и правила оповещений, встраивает их в
docker-compose.yml (Dokploy Raw-compose не умеет монтировать файлы из репо).

    python3 monitoring/build_dashboard.py

Пишет dashboards/edudash-backend.json и заменяет блок между маркерами
DASHBOARD BEGIN / DASHBOARD END в docker-compose.yml, правила — между
ALERT RULES BEGIN / ALERT RULES END. Обновляет метку
edudash.config-hash: Compose сам не замечает изменений во встроенных configs.
"""

import hashlib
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
DBQ = "db_query_duration_seconds"
ACQ = "db_pool_acquire_duration_seconds"
# Виртуальные диски без разделов и служебных устройств
DISK = 'device!~"loop.*|ram.*|nbd.*|sr.*|dm-.*|md.*"'
DISK_FREE = "node_filesystem_avail_bytes / node_filesystem_size_bytes"
MEM_USED = "1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes"
CPU_USED = f'1 - avg(rate(node_cpu_seconds_total{{mode="idle"}}[{RI}]))'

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

    row("База данных: запросы и пул соединений"),
    stat("Занято соединений",
         'sum(db_pool_connections{state="active"}) / sum(db_pool_max_connections)',
         "percentunit", 4, decimals=0,
         steps=[(None, "green"), (0.7, "orange"), (0.9, "red")],
         description="Доля пула (максимум 10 соединений) в момент замера, раз в 15 секунд."),
    stat("Ждут соединения", "sum(db_pool_waiting_requests)", "short", 4, decimals=0,
         steps=[(None, "green"), (1, "orange"), (5, "red")],
         description="Пул занят целиком, запросы стоят в очереди. Через 5 секунд ожидания запрос падает."),
    stat("Не дождались за час",
         "sum(increase(db_pool_acquire_errors_total[1h]))", "short", 4, decimals=0,
         steps=[(None, "green"), (1, "red")],
         description="Запросы, которые не получили соединение: пул занят или база недоступна."),
    stat("p95 ожидания соединения",
         f"histogram_quantile(0.95, sum by (le) (rate({ACQ}_bucket[{RI}])))",
         "s", 4, steps=[(None, "green"), (0.1, "orange"), (1, "red")],
         description="Включает открытие нового соединения."),
    stat("p95 запроса",
         f"histogram_quantile(0.95, sum by (le) (rate({DBQ}_bucket[{RI}])))",
         "s", 4, steps=[(None, "green"), (0.1, "orange"), (0.5, "red")],
         description="Только выполнение SQL, без ожидания соединения."),
    stat("Ошибки SQL за час",
         "sum(increase(db_query_errors_total[1h])) or vector(0)", "short", 4, decimals=0,
         steps=[(None, "green"), (5, "orange"), (50, "red")]),

    ts("Пул соединений",
       [target("sum by (state) (db_pool_connections)", "{{state}}", ref="A"),
        target("sum(db_pool_waiting_requests)", "ждут", ref="B"),
        target("sum(db_pool_max_connections)", "максимум", ref="C")],
       "short", 12,
       description="active — заняты или открываются, idle — открыты и свободны."),
    ts("Ошибки SQL по коду",
       [target(f"sum by (code) (increase(db_query_errors_total[{RI}]))", "{{code}}")],
       "short", 12, bars=True, stack=True,
       description="23505 — нарушена уникальность, 40P01 — взаимная блокировка, "
                   "57014 — запрос отменён, connection — обрыв связи."),

    ts("p95 запросов по таблицам (топ-10 медленных)",
       [target(f"topk(10, histogram_quantile(0.95, sum by (le, operation, table) "
               f"(rate({DBQ}_bucket[{RI}]))))", "{{operation}} {{table}}")],
       "s", 12, h=9),
    ts("Время в базе по таблицам (топ-10)",
       [target(f"topk(10, sum by (operation, table) (rate({DBQ}_sum[{RI}])))",
               "{{operation}} {{table}}")],
       "s", 12, h=9,
       description="Сколько секунд работы базы в секунду даёт каждый вид запросов: "
                   "видны и редкие медленные, и частые быстрые."),
    table("Медленные запросы за период (p95, с)",
          f"sort_desc(histogram_quantile(0.95, sum by (le, operation, table) "
          f"(increase({DBQ}_bucket[$__range]))) > 0)",
          12, h=10, unit="s",
          columns={"operation": "Операция", "table": "Таблица", "Value": "p95"}),
    table("Частые запросы за период",
          f"sort_desc(round(sum by (operation, table) (increase({DBQ}_count[$__range]))) > 0)",
          12, h=10, decimals=0,
          columns={"operation": "Операция", "table": "Таблица", "Value": "Запросов"}),

    row("Бэкапы базы"),
    stat("Возраст последнего бэкапа",
         "time() - max(s3_last_modified_object_date)", "s", 6,
         steps=[(None, "green"), (26 * 3600, "orange"), (48 * 3600, "red")],
         description="Сколько прошло с появления последнего файла в хранилище. "
                     "Пороги — для ежедневного бэкапа."),
    stat("Размер последнего бэкапа", "max(s3_last_modified_object_size_bytes)", "bytes", 6,
         steps=[(None, "red"), (1024, "green")],
         description="Почти ноль или резкое падение — копия пустая или неполная."),
    stat("Копий в хранилище", "max(s3_objects)", "short", 6, decimals=0,
         steps=[(None, "red"), (2, "orange"), (7, "green")]),
    stat("Доступ к хранилищу", 'min(s3_list_success{job="backup"})', "short", 6,
         mappings=[{"type": "value", "options": {
             "0": {"text": "Нет", "color": "red", "index": 0},
             "1": {"text": "Есть", "color": "green", "index": 1},
         }}],
         steps=[(None, "red"), (1, "green")],
         description="«Нет» — не задан или не подходит ключ, либо хранилище недоступно."),

    row("Сервер"),
    stat("Свободно на диске", f"min({DISK_FREE})", "percentunit", 4, decimals=0,
         steps=[(None, "red"), (0.1, "orange"), (0.2, "green")],
         description="Самый заполненный раздел. Без места Postgres перестаёт принимать записи."),
    stat("Диск заполнится через",
         "min((node_filesystem_avail_bytes / "
         "(-deriv(node_filesystem_avail_bytes[6h]) > 0)) < 31536000 "
         "and count_over_time(node_filesystem_avail_bytes[6h]) > 240)",
         "s", 4, steps=[(None, "red"), (3 * 86400, "orange"), (14 * 86400, "green")],
         description="Прогноз по последним 6 часам. Пусто — место не убывает, его хватит больше чем на год или данных меньше часа."),
    stat("Занято памяти", MEM_USED, "percentunit", 4, decimals=0,
         steps=[(None, "green"), (0.8, "orange"), (0.9, "red")]),
    stat("CPU сервера", CPU_USED, "percentunit", 4, decimals=0,
         steps=[(None, "green"), (0.7, "orange"), (0.9, "red")],
         description="Среднее по всем ядрам."),
    stat("Убито из-за памяти за сутки", "increase(node_vmstat_oom_kill[24h])", "short", 4,
         decimals=0, steps=[(None, "green"), (1, "red")],
         description="Процессы, которые ядро остановило при нехватке памяти (OOM killer)."),
    stat("Аптайм сервера", "node_time_seconds - node_boot_time_seconds", "s", 4,
         steps=[(None, "orange"), (3600, "green")]),

    ts("Занято на диске по разделам",
       [target(f"1 - {DISK_FREE}", "{{mountpoint}}")],
       "percentunit", 12, steps=[(None, "green"), (0.9, "red")]),
    ts("Память сервера",
       [target("node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes", "занято", ref="A"),
        target("node_memory_MemTotal_bytes", "всего", ref="B"),
        target("node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes", "swap занят", ref="C")],
       "bytes", 12),
    ts("CPU по видам работы",
       [target(f'sum by (mode) (rate(node_cpu_seconds_total{{mode!="idle"}}[{RI}])) '
               '/ scalar(count(node_cpu_seconds_total{mode="idle"}))', "{{mode}}")],
       "percentunit", 8, stack=True,
       description="iowait — ожидание диска, steal — время забрал хостинг."),
    ts("Нагрузка (load average)",
       [target("node_load1", "1 мин", ref="A"),
        target("node_load15", "15 мин", ref="B"),
        target('count(node_cpu_seconds_total{mode="idle"})', "ядер", ref="C")],
       "short", 8),
    ts("Занятость дисков",
       [target(f"rate(node_disk_io_time_seconds_total{{{DISK}}}[{RI}])", "{{device}}")],
       "percentunit", 8,
       description="Доля времени, когда диск обрабатывал запросы."),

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
    "description": "API, очереди Telegram/почты, внешние API, база, бэкапы, сервер, процесс Node.js. "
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


def alert(uid, title, expr, op, threshold, wait, description,
          no_data="KeepLast", error="KeepLast"):
    """
    Срабатывает, если expr op threshold держится wait. Когда API или Prometheus
    недоступны, данных нет сразу у всех правил: об этом сообщает только то
    правило, у которого no_data / error = "Alerting". Остальные сохраняют
    состояние (KeepLast): с "OK" пришло бы ложное «Восстановлено».
    """
    return {
        "uid": uid,
        "title": title,
        "condition": "B",
        "for": wait,
        "noDataState": no_data,
        "execErrState": error,
        "annotations": {"description": description},
        "data": [
            {
                "refId": "A",
                "datasourceUid": DS["uid"],
                "relativeTimeRange": {"from": 600, "to": 0},
                "model": {"refId": "A", "expr": expr, "instant": True},
            },
            {
                "refId": "B",
                "datasourceUid": "__expr__",
                "model": {
                    "refId": "B",
                    "type": "threshold",
                    "expression": "A",
                    "conditions": [{"evaluator": {"type": op, "params": [threshold]}}],
                },
            },
        ],
    }


# В текстах и запросах не использовать «$»: Grafana подставляет вместо него
# переменные окружения
alert_rules = [
    alert("edudash-api-down", "API не отвечает",
          'up{job="backend"}', "lt", 1, "2m",
          "Prometheus не получает метрики бэкенда. Проверьте контейнер в Dokploy.",
          no_data="Alerting", error="Alerting"),
    alert("edudash-outbox-stuck", "Сообщения не уходят",
          "outbox_oldest_pending_age_seconds", "gt", 600, "2m",
          "Очередь {{ .Labels.queue }}: самое старое сообщение ждёт больше 10 минут."),
    alert("edudash-email-failed", "Письмо не доставлено",
          'sum(increase(outbox_send_total{queue="email",result="failed"}[15m]))',
          "gt", 0, "0s",
          "Попытки закончились или адрес отклонён. Причина — в email_messages.lastError."),
    alert("edudash-outbox-worker", "Отправка остановилась",
          "time() - outbox_worker_last_success_timestamp_seconds", "gt", 300, "1m",
          "Очередь {{ .Labels.queue }}: обработчик молчит больше 5 минут."),
    alert("edudash-outbox-disabled", "Отправка выключена",
          "outbox_sender_enabled", "lt", 1, "5m",
          "Очередь {{ .Labels.queue }}: у бэкенда не задан ключ Postbox или токен бота."),
    alert("edudash-backup-old", "Нет свежего бэкапа",
          "time() - max(s3_last_modified_object_date)", "gt", 26 * 3600, "10m",
          "Последней копии базы больше 26 часов. Проверьте бэкапы в Dokploy."),
    # Данных нет, и если backup-exporter не запущен
    alert("edudash-backup-storage", "Не видно хранилища бэкапов",
          'min(s3_list_success{job="backup"})', "lt", 1, "15m",
          "Свежесть копий не проверяется: недоступно хранилище или не подходит ключ.",
          no_data="Alerting"),
]
rule_groups = {
    "apiVersion": 1,
    "groups": [{
        "orgId": 1,
        "name": "edudash",
        "folder": "EduDash",
        "interval": "1m",
        "rules": alert_rules,
    }],
}

dashboard_json = json.dumps(dashboard, ensure_ascii=False, indent=2)
(HERE / "dashboards").mkdir(exist_ok=True)
(HERE / "dashboards" / "edudash-backend.json").write_text(dashboard_json + "\n")

def embed(compose, marker, key, data):
    """Заменяет config между маркерами. Одной строкой, чтобы файл оставался
    читаемым; «$» compose интерполирует — экранируем как «$$»."""
    compact = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    pattern = re.compile(
        rf"(  # {marker} BEGIN.*?\n  {key}:\n    content: \|\n).*?(\n  # {marker} END)",
        re.S,
    )
    if not pattern.search(compose):
        raise SystemExit(f"{marker} BEGIN/END markers not found in docker-compose.yml")
    embedded = "      " + compact.replace("$", "$$")
    return pattern.sub(lambda m: m.group(1) + embedded + m.group(2), compose)


compose_path = HERE / "docker-compose.yml"
compose = compose_path.read_text()
compose = embed(compose, "DASHBOARD", "dashboard_backend", dashboard)
compose = embed(compose, "ALERT RULES", "grafana_alert_rules", rule_groups)

# Хэш всего раздела configs: меняется конфиг — меняется метка сервиса,
# и Compose пересоздаёт Prometheus и Grafana
configs = compose.split("\nconfigs:\n", 1)[1]
config_hash = hashlib.sha256(configs.encode()).hexdigest()[:12]
compose, labels = re.subn(
    r"(edudash\.config-hash: )'[^']*'", rf"\g<1>'{config_hash}'", compose
)
if labels != 2:
    raise SystemExit("edudash.config-hash labels not found in docker-compose.yml")
compose_path.write_text(compose)
print(f"panels: {len(dashboard['panels'])}, alerts: {len(alert_rules)}, json: {len(dashboard_json)} bytes")
