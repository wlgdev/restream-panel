# Restream Panel — MediaMTX Monitor

Лёгкий мониторинг ретрансляции для MediaMTX: живые RTMP/SRT-соединения, здоровье
потоков, ивент-лог и графики битрейта в реалтайме. Без редактирования конфигов.

## Context

Рестрим-сервер — Linux x64 (Ubuntu 22/24) с mediamtx. Энкодер публикует поток в
mediamtx (RTMP/SRT), mediamtx раздаёт/форвардит наружу. Панель только наблюдает:

- `ss -itnop` — TCP-сокеты RTMP (рейты, RTT, ретрансмиты, очереди);
- `GET mediamtx /v3/paths/list` — кодеки/треки (`tracks2`), `readerCount` (фоллбэк на
  deprecated `readers`), `availableTime` (реальный старт стрима), `forwardDestCount`;
- `GET mediamtx /v3/srt/conns/list` и `/v3/rtmp/conns/list` — SRT-метрики и RTMP-паблишеры;
- `GET mediamtx /v3/paths/forward-dests/list?path=` — живые `remoteAddr` активных форвардов;
- `GET mediamtx /metrics?type=srtla_groups` — только при активном SRT-паблишере для детекта SRTLA.

## Структура

- `src/monitor/` — `monitor-manager.ts` (единый тик → `MonitorSnapshot` для SSE);
  `collectors/` (`ss-collector.ts` — TCP, `mediamtx-collector.ts` — `/v3/*` API
  + опционально `srtla_groups` из `/metrics`, `rtmp-target-resolver.ts`); `grouping/` (`rtmp-grouping.ts`,
    `srt-grouping.ts` — группировка в логические стримы, `merge-streams.ts` —
    слияние rtmp+srt по id на сервере); `event-log.ts`, `bandwidth-log.ts`,
    `net-addr.ts`.
- `src/api/` — `Bun.serve({ routes })`, SSE `GET /api/monitor/stream` (первый кадр —
  полный снапшот, дальше каждые ~5с только дельты: свежие точки bandwidth +
  свежие события; клиент мержит в `Monitor` через `web/lib/monitor-merge.ts`),
  `GET /api/system/status` (auth-проба для Login). В скомпилированном бинарнике
  статика берётся из `src/embedded.ts`; режим source/standalone определяется через
  `Bun.file(Bun.main).exists()` (не по расширению `Bun.main` — в бинарнике это
  виртуальный `.ts`-путь).
- `src/web/` — страницы `Monitor` (корень `/`) и `Login`.
- `src/core/` — общие типы (`Track`, `BandwidthPoint`, `StreamEvent`).
- `scripts/build.ts` — сборка фронтенда, генерация `src/embedded.ts` и компиляция
  бинарника (`--aot --trim` для нативной платформы, `--no-aot --trim` для кросс-сборки).

## Правила

- Группировка логических стримов и парсеры — поведение заморожено тестами
  (`tests/monitor/grouping/`, `tests/monitor/monitor-manager.test.ts`).
  Менять только с обновлением тестов.
- Файлы — kebab-case, код — camelCase. Абстракции тонкие и по необходимости (ponytail).
- Моки только через `bun run dev:mock` (`MOCK=1`); боевой запуск всегда идёт
  в реальный mediamtx, на Windows тоже стартует без ошибок. В скомпилированном
  бинарнике моки включаются через `MOCK=1` или `--define process.env.MOCK='"1"'`.
- `public/main.js` и `src/embedded.ts` — генерируемые файлы (игнорируются fmt/lint);
  `src/embedded.ts` пересоздаётся сборкой. Бинарник должен работать без папки
  `public/` рядом с ним.
- Проверки перед коммитом: `bun fmt --check`, `bun check`, `bun lint`, `bun test`,
  для AOT-предупреждений — `bun check --aot --explain src/main.ts`.

## Стэк

Bun 1.5+ (serve/routes/SSE из коробки, в проде — компилированный AOT-бинарник
с `--trim`), React. Без веб-фреймворков на бэке.
